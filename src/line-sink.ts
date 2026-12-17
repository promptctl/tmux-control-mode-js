// src/line-sink.ts
// Line-shaped consumer behavior for pane output.
//
// `attachLineSink(client, onLine, options?)` is the default text path —
// most consumers (matchers, loggers, search, AI capture, assertions) want
// lines, not bytes. Under the hood this is a `BytesSink` registered with
// `client.attachBytesSink(...)`; the scope passed by the caller is the
// same scope the byte sink uses, so admission is decided by `SinkRegistry`
// — there is no second admission table here.
//
// [LAW:types-are-the-program] The byte path and the line path are different
//   behaviors with different shapes (`BytesSink` write vs. `(event) => void`).
//   Each has one attach function; the four scope kinds are values that
//   parameterize either behavior, not new methods.
// [LAW:single-enforcer] Per-pane streaming UTF-8 decode lives in exactly one
//   place — `PerPaneLineState`. N readers of the same scope and pane
//   share one `TextDecoder` and one partial-line buffer; the chunk is decoded
//   exactly once per arrival regardless of consumer count. Message-object
//   identity is the "already decoded this chunk" token, so no auxiliary
//   sequence counter is required.
// [LAW:dataflow-not-control-flow] Pipeline lifecycle is data-driven: the per-
//   pane state is created lazily on the first chunk for that pane, and the
//   admitting-consumer set grows by membership-on-arrival. When the last
//   admitting consumer for a pane detaches, the buffer is flushed through
//   that consumer and the per-pane state is dropped.
// [LAW:types-are-the-program] Line consumers receive `{ line: string; paneId }`
//   only. The shared `TextDecoder` instance is unreachable from the value the
//   consumer holds, so a downstream cannot misdecode by reaching through.

import { decoderSink } from "./sinks/decoder.js";
import {
  serverScope,
  type AttachOptions,
  type BytesSink,
  type ChunkPayload,
  type PaneScope,
} from "./pane-output.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One decoded UTF-8 line from a tmux pane.
 *
 * - `line` does NOT include the trailing newline. A trailing `\r` (from CRLF
 *   sequences common in TTY output) is stripped — `attachLineSink` consumers
 *   receive bare text, never line terminators.
 * - `paneId` is the pane the line originated from. With broader scopes
 *   (server / session / window) consumers must carry this to disambiguate.
 */
export interface LineEvent {
  readonly line: string;
  readonly paneId: number;
}

/** Callback signature for `attachLineSink`. */
export type LineHandler = (event: LineEvent) => void;

// ---------------------------------------------------------------------------
// TmuxConnection slice — the only client capability this module needs
// ---------------------------------------------------------------------------

interface AttachBytes {
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void;
}

// ---------------------------------------------------------------------------
// Per-client line registry
// ---------------------------------------------------------------------------

interface PerPaneLineState {
  // [LAW:single-enforcer] One streaming decoder per scope and pane, shared across every
  //   line consumer in this scope admitting that pane.
  readonly decoder: TextDecoder;
  // Partial trailing line carried between chunks.
  buffer: string;
  // Identity check: the `ChunkPayload` object dispatched by `SinkRegistry`
  // is the same reference for every byte sink that admits the chunk. When two
  // byte sinks fire for the same chunk, the second sees `lastMsg === msg` and
  // re-uses `lines` without invoking the decoder a second time.
  lastMsg: ChunkPayload | null;
  // Complete lines produced from the most recent chunk. Snapshot per chunk so
  // the second consumer iterates the same array the first produced.
  lines: readonly string[];
  // Consumers whose scope admits this pane. Membership is recorded
  // on-arrival: when a byte sink fires for `paneId`, the consumer owning
  // that byte sink is added to the set.
  readonly admittingConsumers: Set<LineConsumerRecord>;
}

interface LineConsumerRecord {
  readonly handler: LineHandler;
}

function newPerPaneLineState(): PerPaneLineState {
  return {
    decoder: new TextDecoder("utf-8", { fatal: false }),
    buffer: "",
    lastMsg: null,
    lines: [],
    admittingConsumers: new Set(),
  };
}

// [LAW:one-source-of-truth] A server reader gets a chunk live, while
// a session reader may get its copy later, after topology places the pane.
// Only readers of the same scope share a delivery history.
function scopeKey(scope: PaneScope): string {
  switch (scope.kind) {
    case "server":
      return "server";
    case "pane":
      return `pane:${scope.paneId}`;
    case "session":
      return `session:${scope.sessionId}`;
    case "window":
      return `window:${scope.windowId}`;
  }
}

type LineRegistry = Map<string, Map<number, PerPaneLineState>>;

// [LAW:no-shared-mutable-globals] Each client's state dies with that client.
const registries = new WeakMap<object, LineRegistry>();

function getOrCreateRegistry(client: object): LineRegistry {
  let registry = registries.get(client);
  if (registry === undefined) {
    registry = new Map();
    registries.set(client, registry);
  }
  return registry;
}

// ---------------------------------------------------------------------------
// Line splitting — split on LF, strip trailing CR
// ---------------------------------------------------------------------------

// Strips one trailing '\r' if present. tmux panes are TTYs, so output uses
// CRLF; consumers want bare text, not the terminal-layer carriage return.
function stripTrailingCR(s: string): string {
  return s.length > 0 && s.charCodeAt(s.length - 1) === 0x0d
    ? s.slice(0, -1)
    : s;
}

// ---------------------------------------------------------------------------
// attachLineSink — public entry
// ---------------------------------------------------------------------------

export interface LineSinkOptions extends AttachOptions {
  /** Mark this pane's record incomplete, or all of this reader's panes for undefined. */
  readonly onGap?: (paneId: number | undefined) => void;
  /** Require a preceding LF and a terminating LF observed by this reader without a gap. */
  readonly completeOnly?: boolean;
}

/**
 * Attach a UTF-8 line consumer to pane output matching the given scope.
 *
 * `onLine` is called once per completed line. `line` excludes the trailing
 * `\n` (and any preceding `\r`); `paneId` identifies the originating pane.
 *
 * `options.scope` defaults to `serverScope` (all pane output reaching
 * this client). Pass `paneScope(id)`, `windowScope(id)`, or
 * `sessionScope(id)` to narrow the subscription. Topology is dynamic — a
 * `sessionScope` consumer sees panes added to that session after attach.
 *
 * A gap discards partial lines and unfinished UTF-8 characters for the affected panes.
 * Returns an idempotent disposer. On dispose, any partial line still in the
 * per-pane buffer is flushed through `onLine` exactly when this is the last
 * line consumer in this scope admitting that pane.
 *
 * Internally registers one `BytesSink` per call with `client.attachBytesSink`,
 * delegating per-pane streaming decode to a shared `LineRegistry`. N
 * consumers of the same scope and pane share one decoder — one decode per chunk.
 *
 * @see BytesSink for the lower-level byte contract.
 * @see PaneScope for the scope union.
 */
export function attachLineSink(
  client: AttachBytes,
  onLine: LineHandler,
  options?: LineSinkOptions,
): () => void {
  const sink = lineDecoder(onLine, options, getOrCreateRegistry(client));
  return client.attachBytesSink(sink, options);
}

/** A reader with a private delivery history unless its scope shares one. */
export function lineDecoder(
  onLine: LineHandler,
  options?: LineSinkOptions,
  registry: LineRegistry = new Map(),
): Required<BytesSink> {
  const key = scopeKey(options?.scope ?? serverScope);
  // [LAW:one-source-of-truth] A shared decoder knows the text, only this
  // reader knows which pane boundaries it has observed.
  const known = options?.completeOnly ? new Set<number>() : undefined;
  const consumer: LineConsumerRecord = { handler: onLine };

  const byteSink = decoderSink({
    write(msg: ChunkPayload): void {
      let panes = registry.get(key);
      if (panes === undefined) {
        panes = new Map();
        registry.set(key, panes);
      }
      let state = panes.get(msg.paneId);
      if (state === undefined) {
        state = newPerPaneLineState();
        panes.set(msg.paneId, state);
      }

      // [LAW:single-enforcer] Decode-and-split runs at most once per chunk.
      //   `SinkRegistry` dispatches the same `ChunkPayload` reference to
      //   every admitting byte sink; the identity check makes the second-and-
      //   subsequent calls no-ops for decode.
      if (state.lastMsg !== msg) {
        state.lastMsg = msg;
        const text = state.decoder.decode(msg.data, { stream: true });
        const combined = state.buffer + text;
        const parts = combined.split("\n");
        // `pop()` from a non-empty split always yields a string; the trailing
        // partial (possibly empty) becomes the new buffer.
        state.buffer = parts.pop() as string;
        state.lines = parts.map(stripTrailingCR);
      }

      // Each consumer shares this prefix until its own gap or disposal.
      state.admittingConsumers.add(consumer);

      for (const line of state.lines) {
        if (known && !known.has(msg.paneId)) {
          known.add(msg.paneId);
          continue;
        }
        onLine({ line, paneId: msg.paneId });
      }
    },

    gap(paneId): void {
      if (paneId === undefined) known?.clear();
      else known?.delete(paneId);
      // [LAW:one-source-of-truth] A scope can miss one pane's output
      // while its other panes remain continuous.
      if (paneId === undefined) registry.delete(key);
      else {
        // A departing reader can reach its gap before its peers replay
        // the intervening bytes. Keep their shared prefix until they do.
        const panes = registry.get(key);
        const state = panes?.get(paneId);
        if (
          state?.admittingConsumers.delete(consumer) &&
          state.admittingConsumers.size === 0
        )
          panes?.delete(paneId);
      }
    },

    end(): void {
      // [LAW:dataflow-not-control-flow] Lifecycle decision is data-driven:
      //   the admitting-consumer set decides whether the per-pane state stays
      //   alive (size > 0) or is flushed and dropped (size === 0).
      const panes = registry.get(key);
      if (panes === undefined) return;
      for (const [paneId, state] of panes) {
        const removed = state.admittingConsumers.delete(consumer);
        if (!removed) continue;
        if (state.admittingConsumers.size > 0) continue;

        // Last admitting consumer for this pane: flush decoder tail + buffer
        // through THIS consumer, then drop the state.
        const tail = state.decoder.decode();
        const final = stripTrailingCR(state.buffer + tail);
        panes.delete(paneId);
        if (!known && final.length > 0) {
          onLine({ line: final, paneId });
        }
      }
      if (panes.size === 0) registry.delete(key);
    },
  });

  // [LAW:effects-at-boundaries] A cancelled reader still owes the decoder
  // its reset before flush. Only decorate the public delivery.
  const onGap = options?.onGap;
  if (onGap) {
    const reset = byteSink.gap;
    byteSink.gap = (paneId) => {
      reset(paneId);
      onGap(paneId);
    };
  }
  return byteSink;
}

// Re-export `serverScope` so a caller that only imports from this module has
// a default-scope value at hand without needing a second import. The default
// is applied by `attachBytesSink` when `options?.scope` is absent.
export { serverScope };

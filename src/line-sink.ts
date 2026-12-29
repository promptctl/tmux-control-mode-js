// Line-shaped consumer behavior for pane output.
//
// [LAW:types-are-the-program] A scope is a value passed to the byte router.
//   Line readers keep only their own delivery history, with one streaming
//   UTF-8 decoder per pane.

import { invoke } from "./deliver.js";
import {
  activePaneIds,
  decoderSink,
  finishPane,
  stopDecoding,
} from "./sinks/decoder.js";
import {
  serverScope,
  type AttachOptions,
  type BytesSink,
} from "./pane-output.js";

/**
 * One decoded UTF-8 line from a tmux pane.
 *
 * - `line` excludes the LF and its preceding CR, if present.
 * - `paneId` identifies the pane the line originated from.
 */
export interface LineEvent {
  readonly line: string;
  readonly paneId: number;
}

/** Callback signature for `attachLineSink`. */
export type LineHandler = (event: LineEvent) => void;

interface AttachBytes {
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void;
}

interface PaneLineState {
  readonly decoder: TextDecoder;
  buffer: string;
}

// A pane line consumes one CR at its LF boundary.
function stripLineCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export interface LineSinkOptions extends AttachOptions {
  /** Mark this pane's record incomplete, or all of this reader's panes for undefined. */
  readonly onGap?: (paneId: number | undefined) => void;
}

/**
 * Attach a UTF-8 line consumer to pane output matching the given scope.
 *
 * `options.scope` defaults to `serverScope` (all pane output reaching this
 * client). A scope follows topology changes for the lifetime of the reader.
 *
 * A gap discards partial lines and unfinished UTF-8 characters for the
 * affected panes. A pane's normal end flushes this reader's partial line for
 * that pane. Connection end and explicit disposal flush the reader's remaining
 * partial lines. The first line after attachment or a gap can begin mid-line.
 *
 * @returns An idempotent disposer.
 * @see BytesSink for the lower-level byte contract.
 */
export function attachLineSink(
  client: AttachBytes,
  onLine: LineHandler,
  options?: LineSinkOptions,
): () => void {
  return attachLineReader(client, onLine, options).stop;
}

/** Attach a reader whose caller can also report a local break in coverage. */
export function attachLineReader(
  client: AttachBytes,
  onLine: LineHandler,
  options?: LineSinkOptions,
) {
  const panes = new Map<number, PaneLineState>();
  const onGap = options?.onGap;
  let delivering: number | undefined;
  let stopped = false;
  let ended = false;

  function stop(): void {
    stopped = true;
    // A line callback can dispose the reader. The unread remainder of its
    // chunk has no recipient, but other panes' earlier tails still do.
    if (delivering !== undefined) panes.delete(delivering);
  }

  function finish(paneId: number): void {
    const state = panes.get(paneId);
    if (state === undefined) return;
    panes.delete(paneId);
    const line = state.buffer + state.decoder.decode();
    if (line.length > 0) invoke(onLine, { line, paneId });
  }

  // [LAW:effects-at-boundaries] The router can discard a deferred interrupted
  // tail before end even if the reader no longer wants its onGap callback.
  const sink = decoderSink({
    [activePaneIds]: () => panes.keys(),
    [finishPane]: finish,
    [stopDecoding]: stop,

    write({ paneId, data }): void {
      if (stopped) return;
      let state = panes.get(paneId);
      if (state === undefined) {
        state = { decoder: new TextDecoder(), buffer: "" };
        panes.set(paneId, state);
      }

      const text = state.buffer + state.decoder.decode(data, { stream: true });
      const lines = text.split("\n");
      const last = lines.length - 1;
      state.buffer = lines[last];
      if (last === 0) return;

      delivering = paneId;
      try {
        for (let index = 0; index < last; index++) {
          invoke(onLine, { line: stripLineCR(lines[index]), paneId });
          if (stopped) return;
        }
      } finally {
        delivering = undefined;
      }
    },

    gap(paneId): void {
      if (paneId === undefined) panes.clear();
      else panes.delete(paneId);
    },

    end(): void {
      if (ended) return;
      ended = true;
      stop();
      for (const paneId of panes.keys()) finish(paneId);
    },
  });

  if (onGap) {
    const discard = sink.gap;
    sink.gap = (paneId) => {
      discard(paneId);
      invoke(onGap, paneId);
    };
  }
  const detach = client.attachBytesSink(sink, options);
  return {
    gap: sink.gap,
    stop() {
      // [LAW:no-ambient-temporal-coupling] Stop the current chunk even
      // when the connection posts end behind the callback disposing it.
      stop();
      detach();
    },
  };
}

export { serverScope };

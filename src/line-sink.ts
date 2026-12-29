// Line-shaped consumer behavior for pane output.
//
// [LAW:types-are-the-program] A scope is a value passed to the byte router.
//   Line readers keep only their own delivery history, with one streaming
//   UTF-8 decoder per pane.

import {
  activePaneIds,
  decoderSink,
  finishPane,
  stopDecoding,
  type Decoder,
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
  sawBoundary: boolean;
}

// A pane line consumes one CR at its LF boundary.
function stripLineCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export interface LineSinkOptions extends AttachOptions {
  /** Mark this pane's record incomplete, or all of this reader's panes for undefined. */
  readonly onGap?: (paneId: number | undefined) => void;
  /** Require a preceding LF and a terminating LF observed by this reader without a gap. */
  readonly completeOnly?: boolean;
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
 * partial lines. With `completeOnly`, only lines with both observed LF
 * boundaries are delivered.
 *
 * @returns An idempotent disposer.
 * @see BytesSink for the lower-level byte contract.
 */
export function attachLineSink(
  client: AttachBytes,
  onLine: LineHandler,
  options?: LineSinkOptions,
): () => void {
  return client.attachBytesSink(lineDecoder(onLine, options), options);
}

/** Create a decoder for one reader's pane output history. */
export function lineDecoder(
  onLine: LineHandler,
  options?: LineSinkOptions,
): Required<BytesSink> & Decoder {
  const panes = new Map<number, PaneLineState>();
  const completeOnly = options?.completeOnly;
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
    if (completeOnly) return;
    const line = state.buffer + state.decoder.decode();
    if (line.length > 0) onLine({ line, paneId });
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
        state = { decoder: new TextDecoder(), buffer: "", sawBoundary: false };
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
          if (completeOnly && !state.sawBoundary) {
            state.sawBoundary = true;
            continue;
          }
          onLine({ line: stripLineCR(lines[index]), paneId });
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
      onGap(paneId);
    };
  }
  return sink;
}

export { serverScope };

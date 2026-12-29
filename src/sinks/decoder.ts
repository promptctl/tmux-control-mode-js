import type { BytesSink } from "../pane-output.js";

// [LAW:effects-at-boundaries] An explicit stop cancels gap callbacks but the
// decoder must still discard an interrupted tail before end. Keep the reset
// on the sink so that wrappers can preserve it alongside the other hooks.
const reset = Symbol("reset before flush");
export const finishPane = Symbol("finish pane");
export const activePaneIds = Symbol("active pane IDs");
export const stopDecoding = Symbol("stop decoding");
export const writeFinal = Symbol("write before final flush");

export type Decoder = BytesSink & {
  [reset]?: BytesSink["gap"];
  [finishPane]?: (paneId: number) => void;
  [activePaneIds]?: () => IterableIterator<number>;
  [stopDecoding]?: () => void;
  [writeFinal]?: BytesSink["write"];
};

export function decoderSink(
  sink: Required<BytesSink> & Decoder,
): Required<BytesSink> & Decoder {
  return { ...sink, [reset]: sink.gap };
}

export function resetBeforeFlush(sink: Decoder): BytesSink["gap"] {
  return sink[reset];
}

import type { BytesSink } from "../pane-output.js";

// [LAW:effects-at-boundaries] An explicit stop cancels user callbacks but
// the decoder must still discard an interrupted tail before end. Keep the
// reset on the sink itself so decorating gap or end leaves cleanup intact.
const reset = Symbol("reset before flush");
type Decoder = BytesSink & { [reset]?: BytesSink["gap"] };

export function decoderSink(
  sink: Required<BytesSink>,
): Required<BytesSink> & Decoder {
  return { ...sink, [reset]: sink.gap };
}

export function resetBeforeFlush(sink: Decoder): BytesSink["gap"] {
  return sink[reset];
}

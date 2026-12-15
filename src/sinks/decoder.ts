import type { BytesSink } from "../pane-output.js";

// [LAW:effects-at-boundaries] Cancellation stops user callbacks. A decoder
// still needs its private reset before end flushes the tail. Keep it with
// the finalizer so a forwarding sink can copy or decorate the public gap.
const reset = Symbol("reset before flush");
type Finalizer = BytesSink["end"] & { [reset]?: BytesSink["gap"] };

export function decoderSink(sink: Required<BytesSink>): BytesSink {
  Object.assign(sink.end, { [reset]: sink.gap });
  return sink;
}

export function resetBeforeFlush(end: Finalizer): BytesSink["gap"] {
  return end[reset];
}

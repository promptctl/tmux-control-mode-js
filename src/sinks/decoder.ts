// src/sinks/decoder.ts
import type { BytesSink } from "../pane-output.js";

// [LAW:effects-at-boundaries] A decoder's gap resets only private state.
// When another callback disposes a reader during a delivery, queued user
// callbacks must stop, but its end still needs that reset before flushing.
export class DecoderSink implements BytesSink {
  readonly write: BytesSink["write"];
  readonly gap: Required<BytesSink>["gap"];
  readonly end: BytesSink["end"];

  constructor({ write, gap, end }: Required<BytesSink>) {
    this.write = write;
    this.gap = gap;
    this.end = end;
  }
}

const detached: BytesSink = { write: () => undefined, end: () => undefined };

export function afterDetach(sink: BytesSink): BytesSink {
  return sink instanceof DecoderSink
    ? { ...detached, gap: sink.gap }
    : detached;
}

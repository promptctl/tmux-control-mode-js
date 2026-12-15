// watchPane supplies the snapshot and ordered bytes. The demo's
// AttributionEngine interprets them as the cells WebGL paints.
// [LAW:effects-at-boundaries] The sink needs neither a clock nor GL.

import type { PaneSink } from "@promptctl/tmux-control-mode-js/pane-stream";
import {
  AttributionEngine,
  type GridSize,
  type SourceChunk,
} from "./byte-attribution-engine.ts";
import type { RenderGrid } from "./webgl-atlas-engine.ts";

export class WebGLGridSink implements PaneSink {
  private size: GridSize;
  private engine: AttributionEngine;

  private nextChunkId = 0;
  private streamBytes = 0;

  // Cache the snapshot; recompute only when new bytes have arrived.
  private cached: RenderGrid | null = null;
  private dirty = true;
  private disposed = false;

  constructor(initial: GridSize) {
    this.size = {
      cols: Math.max(1, initial.cols),
      rows: Math.max(1, initial.rows),
    };
    this.engine = new AttributionEngine(this.size);
  }

  // --- PaneSink ---------------------------------------------------------

  seed(captured: Uint8Array, trailing: readonly Uint8Array[]): void {
    // [LAW:one-source-of-truth] Each resize comes with a replacement
    // snapshot, so no replay of the previous screen is necessary.
    this.engine = new AttributionEngine(this.size);
    this.dirty = true;
    this.ingest(captured);
    for (const chunk of trailing) this.ingest(chunk);
  }

  write(data: Uint8Array): void {
    this.ingest(data);
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
  }

  dispose(): void {
    this.disposed = true;
    this.cached = null;
  }

  // --- Render-facing read ---------------------------------------------------

  /** The current screen as a `RenderGrid` (an `AttributionGrid` is structurally
   *  one). Recomputed only when bytes have arrived since the last read. */
  get grid(): RenderGrid {
    if (this.cached === null || this.dirty) {
      this.cached = this.engine.snapshot();
      this.dirty = false;
    }
    return this.cached;
  }

  // --- internals ------------------------------------------------------------

  private ingest(bytes: Uint8Array): void {
    if (this.disposed || bytes.length === 0) return;
    const chunk: SourceChunk = {
      chunkId: this.nextChunkId++,
      tMs: 0, // provenance unused by this renderer; see header.
      baseOffset: this.streamBytes,
      bytes,
    };
    this.streamBytes += bytes.length;
    this.engine.pushBytes(chunk);
    this.dirty = true;
  }
}

import { XtermSink, type XtermSinkOptions } from "./xterm-sink.js";
import { cellFontOf } from "./xterm-options.js";
import { createCellMeasure } from "../sizing/cell-metrics.js";
import { parseSizing, type ResolvedSizing } from "../options.js";
import { solve } from "../sizing/solve.js";
import { cleanup, rollback } from "../cleanup.js";

const DEFAULT_FONT_MAX = 14;

// [LAW:one-source-of-truth] Fit the font to tmux's grid with the same
// cell measurements and solver as a window, without claiming client size.
function fit(max: number) {
  return parseSizing({
    window: "tmux",
    font: { min: Math.min(6, max), max },
    fit: "both",
  });
}

export class FittedXtermSink extends XtermSink {
  private readonly box: HTMLElement;
  private readonly measure: ReturnType<typeof createCellMeasure>;
  private readonly releaseFit: readonly (() => void)[];
  private fitDisposed = false;
  private sizing: ResolvedSizing;
  private grid: { cols: number; rows: number } | null = null;

  constructor(
    opts: XtermSinkOptions,
    private readonly onError: (error: unknown) => void = (error) => {
      throw error;
    },
  ) {
    const sizing = fit(opts.fontSize ?? DEFAULT_FONT_MAX);
    const win = opts.container.ownerDocument.defaultView;
    if (win === null) throw new RangeError("container must be in a window");
    super(opts);
    this.box = opts.container;
    this.sizing = sizing;
    const release = [() => super.dispose()];
    try {
      const measure = (this.measure = createCellMeasure(win));
      release.unshift(() => measure.dispose());
      release.unshift(
        measure.onChange(() => {
          if (this.fitDisposed) return;
          this.remeasure();
          this.refit();
        }),
      );
      release.unshift(this.onRendererChange(() => this.refit()));
      const observer = new ResizeObserver(() => this.refit());
      release.unshift(() => observer.disconnect());
      observer.observe(opts.container);
      this.releaseFit = release;
    } catch (error) {
      this.fitDisposed = true;
      rollback(error, ...release);
    }
  }

  override resize(cols: number, rows: number): void {
    if (this.fitDisposed) return;
    super.resize(cols, rows);
    this.grid = { cols, rows };
    this.refit();
  }

  override setFont(px: number): void {
    if (this.fitDisposed) return;
    this.sizing = fit(px);
    this.refit();
  }

  override dispose(): void {
    if (this.fitDisposed) return;
    this.fitDisposed = true;
    cleanup(...this.releaseFit);
  }

  private refit(): void {
    if (this.fitDisposed || this.grid === null) return;
    // [LAW:no-silent-failure] A failed fit must not interrupt seeding
    // or stop output. Keep xterm's current font until metrics change.
    try {
      const solution = solve(
        this.sizing,
        { width: this.box.clientWidth, height: this.box.clientHeight },
        this.measure.cellAt(cellFontOf(this.terminal.options), this.renderer),
        this.grid,
      );
      super.setFont(solution.font);
    } catch (error) {
      this.onError(error);
    }
  }
}

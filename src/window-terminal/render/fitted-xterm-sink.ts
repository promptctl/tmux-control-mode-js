import { XtermSink, type XtermSinkOptions } from "./xterm-sink.js";
import { cellFontOf } from "./xterm-options.js";
import { createCellMeasure } from "../sizing/cell-metrics.js";
import { parseSizing, type ResolvedSizing } from "../options.js";
import { solve } from "../sizing/solve.js";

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
  private readonly observer: ResizeObserver;
  private readonly offMetrics: () => void;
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
    this.measure = createCellMeasure(win);
    this.offMetrics = this.measure.onChange(() => {
      this.remeasure();
      this.refit();
    });
    this.onRendererChange(() => this.refit());
    this.observer = new ResizeObserver(() => this.refit());
    this.observer.observe(opts.container);
  }

  override resize(cols: number, rows: number): void {
    super.resize(cols, rows);
    this.grid = { cols, rows };
    this.refit();
  }

  override setFont(px: number): void {
    this.sizing = fit(px);
    this.refit();
  }

  override dispose(): void {
    this.observer.disconnect();
    this.offMetrics();
    this.measure.dispose();
    super.dispose();
  }

  private refit(): void {
    if (this.grid === null) return;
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

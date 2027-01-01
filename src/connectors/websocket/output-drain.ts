const DRAIN_CHECK_MS = 50;

type DrainState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "outstanding";
      timer: ReturnType<typeof setTimeout> | undefined;
    }
  | { readonly kind: "stopped" };

interface OutputDrainHandlers {
  readBufferedAmount(): number;
  onDrain(): void;
  onError(cause: unknown): void;
}

// [LAW:decomposition] A WebSocket does not signal when its send buffer drains.
// Sample after sends, and keep one timer only while accounted output still
// waits for the buffer to reach the low watermark.
export class OutputDrain {
  private state: DrainState = { kind: "idle" };

  constructor(
    private readonly lowWatermark: number,
    private readonly handlers: OutputDrainHandlers,
  ) {}

  account(): void {
    if (this.state.kind === "idle") {
      this.state = { kind: "outstanding", timer: undefined };
    }
  }

  sample(): void {
    const state = this.state;
    if (state.kind !== "outstanding") return;
    let buffered: number;
    try {
      buffered = this.handlers.readBufferedAmount();
    } catch (cause) {
      if (this.state !== state) return;
      this.stop();
      this.handlers.onError(cause);
      return;
    }
    if (this.state !== state) return;
    if (buffered > this.lowWatermark) {
      if (state.timer !== undefined) return;
      state.timer = setTimeout(() => {
        if (this.state !== state) return;
        state.timer = undefined;
        this.sample();
      }, DRAIN_CHECK_MS);
      state.timer.unref?.();
      return;
    }

    // [LAW:no-ambient-temporal-coupling] Retire this batch before releasing
    // its accounting. A new batch can begin during the release callback.
    this.state = { kind: "idle" };
    if (state.timer !== undefined) clearTimeout(state.timer);
    try {
      this.handlers.onDrain();
    } catch (cause) {
      this.handlers.onError(cause);
    }
  }

  stop(): void {
    const state = this.state;
    this.state = { kind: "stopped" };
    if (state.kind === "outstanding" && state.timer !== undefined) {
      clearTimeout(state.timer);
    }
  }
}

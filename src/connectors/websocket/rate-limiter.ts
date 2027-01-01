// src/connectors/websocket/rate-limiter.ts
// [LAW:decomposition] Sliding-window call-rate enforcer extracted from
// Connection. Owns `window`; Connection holds no rate state.
import { invalidArg, parsePositiveInt, type PositiveInt } from "./limits.js";

/** A consumer's `RateLimitConfig` as `parseRateLimit` parsed it.
 *  [LAW:types-are-the-program] The stamps are why `check()` checks nothing: a
 *  negative or NaN window, or a cap of 0, cannot reach it. `windowMs` is a
 *  `PositiveInt`, not a `DurationMs`: it is subtracted from a clock reading and
 *  never handed to a timer, so the timer range does not bound it. */
export interface RateLimit {
  readonly maxCalls: PositiveInt;
  readonly windowMs: PositiveInt;
}

/** Throws `BRIDGE_INVALID_ARG` naming the option or its invalid field.
 *  `undefined` is unlimited. */
export function parseRateLimit(cfg: unknown): RateLimit | undefined {
  if (cfg === undefined) return undefined;
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw invalidArg(`rateLimit (${String(cfg)}) must be an object`);
  }
  return {
    maxCalls: parsePositiveInt(
      "rateLimit.maxCalls",
      "maxCalls" in cfg ? cfg.maxCalls : undefined,
    ),
    windowMs: parsePositiveInt(
      "rateLimit.windowMs",
      "windowMs" in cfg ? cfg.windowMs : undefined,
    ),
  };
}

export class RateLimiter {
  private readonly window: number[] = [];

  /** `undefined` is unlimited. */
  constructor(private readonly cfg: RateLimit | undefined) {}

  // Returns true and records the call if within limits; false if exceeded.
  // The monotonic clock, so a wall-clock step back cannot hold entries "in
  // the future" and refuse a peer until the clock catches up.
  check(): boolean {
    if (this.cfg === undefined) return true;
    const now = performance.now();
    const cutoff = now - this.cfg.windowMs;
    while (this.window.length > 0 && (this.window[0] as number) < cutoff) {
      this.window.shift();
    }
    if (this.window.length >= this.cfg.maxCalls) return false;
    this.window.push(now);
    return true;
  }

  // Produces the detail suffix for rate-limit error messages.
  describe(): string {
    if (this.cfg === undefined) return "";
    return ` (${this.cfg.maxCalls}/${this.cfg.windowMs}ms)`;
  }
}

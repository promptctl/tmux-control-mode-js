// examples/web-multiplexer/shared/clock.ts
// The time and timers the demo's lifecycles run on, server and page alike.
//
// [LAW:no-ambient-temporal-coupling] The respawn window, LLM deadline and
//   firehose backoff read time through this port so tests can advance it.

import type { Clock } from "@promptctl/tmux-control-mode-js/chaos";

// [LAW:one-source-of-truth] The library declares the shape; its `ManualClock`
//   is the one a test passes.
export type { Clock };

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

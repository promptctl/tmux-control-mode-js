// examples/web-multiplexer/shared/clock.ts
// The time and timers the demo's lifecycles run on, server and page alike.
//
// [LAW:no-ambient-temporal-coupling] A respawn window, a startup deadline, an
//   LLM deadline and the page's firehose backoff each read time through this
//   port, so a test moves time itself instead of waiting for it.

export interface Clock {
  now(): number;
  /** Run `fn` once `ms` have passed; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

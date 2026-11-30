// tests/helpers/manual-clock.ts
//
// A demo-server `Clock` whose time moves only when a test moves it, so a
// deadline or a respawn window is crossed by `advance`, never by waiting.

import type { Clock } from "../../examples/web-multiplexer/shared/clock.js";

interface Timer {
  readonly at: number;
  readonly fn: () => void;
}

export class ManualClock implements Clock {
  private time = 0;
  private timers: Timer[] = [];

  now(): number {
    return this.time;
  }

  after(ms: number, fn: () => void): () => void {
    const timer: Timer = { at: this.time + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  }

  /** Move time forward by `ms`, running each timer that falls due, in order. */
  advance(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((t) => t.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.time = due.at;
      due.fn();
    }
    this.time = until;
  }

  /** How many timers are waiting: a cancelled one is not. */
  get pending(): number {
    return this.timers.length;
  }
}

// src/connectors/websocket/call-pump.ts
// [LAW:decomposition] Per-call in-flight tracking + timeout race extracted
// from Connection. Owns `inflight`; Connection holds no call-timing state.

import type { DurationMs, PositiveInt } from "./limits.js";

export interface CallPumpHandlers {
  /** Fired when a call's timeout expires before `complete()` is called.
   *  `startedAt` is the ms-since-epoch timestamp when the call was tracked. */
  onTimeout(id: string, startedAt: number): void;
}

export class CallPump {
  private readonly inflight = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      startedAt: number;
      expire: () => void;
    }
  >();

  // [LAW:parse-dont-validate] Both bounds arrive stamped by limits.ts: a cap
  // every call fits under at least once, and a deadline a reply can meet.
  constructor(
    private readonly maxInflight: PositiveInt,
    private readonly requestTimeoutMs: DurationMs,
    private readonly handlers: CallPumpHandlers,
  ) {}

  isFull(): boolean {
    return this.inflight.size >= this.maxInflight;
  }

  // [LAW:no-ambient-temporal-coupling] Expiration frees any call waiting
  // on this one's authorization even if the host hook never returns.
  track(id: string): Promise<undefined> {
    let expire!: () => void;
    const expired = new Promise<undefined>((resolve) => {
      expire = () => resolve(undefined);
    });
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      if (this.inflight.get(id) !== entry) return;
      expire();
      this.inflight.delete(id);
      this.handlers.onTimeout(id, startedAt);
    }, this.requestTimeoutMs);
    timer.unref?.();
    const entry = { timer, startedAt, expire };
    this.inflight.set(id, entry);
    return expired;
  }

  // Acknowledge completion. Returns `{startedAt}` if the call was still
  // in-flight; `undefined` if the timeout already fired and replied.
  // [LAW:no-ambient-temporal-coupling] The inflight map is the single owner
  // of "this call still needs a reply" — the race between dispatch and
  // timeout resolves here, not at the call site.
  complete(id: string): { startedAt: number } | undefined {
    const entry = this.inflight.get(id);
    if (entry === undefined) return undefined;
    this.inflight.delete(id);
    clearTimeout(entry.timer);
    return { startedAt: entry.startedAt };
  }

  // Cancel all in-flight calls; calls `onReject` for each id.
  drain(onReject: (id: string) => void): void {
    for (const [id, pending] of this.inflight) {
      clearTimeout(pending.timer);
      pending.expire();
      onReject(id);
    }
    this.inflight.clear();
  }
}

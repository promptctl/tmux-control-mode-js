// src/delivery-queue.ts
// When a connector's consumer code runs: between run-to-completion steps.
//
// A connector's entry points — a transport callback, a timer, a public
// method, a promise's continuation — each run as one step: the step commits
// its whole transition, and only then do the listeners, error handlers and
// sinks it notified hear of it. A callback that calls back into the
// connector (close(), connect()) therefore never lands mid-transition.
//
// [LAW:single-enforcer] The one owner of when consumer code runs, for every
//   connector. A post outside any step is a bug, so it throws rather than
//   delivering on some second schedule.
// [LAW:no-ambient-temporal-coupling] The drain is FIFO with one drainer: a
//   step entered from inside a delivery commits its own transition and queues
//   its notifications behind the ones still waiting, so every listener hears
//   transitions in the order they were committed.
//
// A batch is what a consumer may treat as one moment: a connector's read of
// its peer's output, which runs many steps, or a drain entered on its own.
// Every batch runs inside the wrappers consumers registered, so all a read
// delivers is heard inside one call of each.

import { throwAll } from "./errors.js";

/** How an awaited promise ended. */
export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/** Encloses one batch: calls `run` exactly once, around whatever it needs. */
export type BatchWrapper = (run: () => void) => void;

/** Where a throwing delivery's error goes. An error the reporter itself
 *  throws is raised to the draining step's caller once the drain has
 *  delivered everything the step committed. */
export type ReportError = (error: unknown) => void;

// The host's uncaught-error channel, as DOM event dispatch reports a
// listener's exception: the error surfaces on its own turn (Node's
// 'uncaughtException', a browser's 'error' event) and never reaches the entry
// point that drained, whose own caller it has nothing to do with.
const reportToHost: ReportError = (error) => {
  queueMicrotask(() => {
    throw error;
  });
};

/** Runs connector transitions as run-to-completion steps and delivers what
 *  they post to consumer code once the outermost step has committed. */
export class DeliveryQueue {
  // Pairs laid flat — [deliver, arg, deliver, arg, …] — so posting a pane
  // chunk to a sink allocates nothing per chunk once the array has grown.
  private readonly queued: unknown[] = [];
  private head = 0;
  private tail = 0;
  private depth = 0;
  private draining = false;
  // Replaced, never edited, so a batch walks the wrappers it began with.
  private wrappers: readonly BatchWrapper[] = [];
  // A batch is open: one entered inside it runs in it.
  private batching = false;

  // [LAW:no-silent-failure] A delivery that throws is reported, and costs
  //   the deliveries after it nothing.
  constructor(private readonly reportError: ReportError = reportToHost) {}

  /** Run one entry point's transition, `transition(arg)`. Nested steps
   *  commit inside the outermost one, which drains the queue before it
   *  returns. The argument form lets a hot path step a function bound once
   *  without a closure per call. A transition that throws is a connector
   *  fault: what it committed is still delivered, then its error
   *  propagates. */
  step<T>(transition: () => T): T;
  step<A, T>(transition: (arg: A) => T, arg: A): T;
  step<A, T>(transition: (arg?: A) => T, arg?: A): T {
    this.depth += 1;
    try {
      return transition(arg);
    } finally {
      this.depth -= 1;
      this.drainOuter();
    }
  }

  /** Run `settler` as one step once the promise `start` returns settles — or
   *  once `start` throws. Code resuming after an await is an entry point like
   *  any other, so it commits before anyone hears of it. */
  async settle<T, R>(
    start: () => Promise<T>,
    settler: (outcome: Outcome<T>) => R,
  ): Promise<R> {
    let outcome: Outcome<T>;
    try {
      outcome = { ok: true, value: await start() };
    } catch (error) {
      outcome = { ok: false, error };
    }
    return this.step(settler, outcome);
  }

  /** Run every batch inside `wrapper`, until the returned function is called.
   *  A wrapper registered earlier encloses those registered after it. */
  wrap(wrapper: BatchWrapper): () => void {
    // Its own entry, so removing it leaves any other registration of
    // `wrapper` where it is.
    const entry: BatchWrapper = (run) => wrapper(run);
    this.wrappers = [...this.wrappers, entry];
    return () => {
      this.wrappers = this.wrappers.filter((w) => w !== entry);
    };
  }

  /** Run `run`, one batch, exactly once, inside every wrapper. A batch
   *  entered while one is open runs in it. */
  batch(run: () => void): void {
    if (this.batching) {
      run();
      return;
    }
    this.batching = true;
    try {
      this.enclose(run);
    } finally {
      this.batching = false;
    }
  }

  // [LAW:no-silent-failure] A wrapper is consumer code, as a delivery is: a
  //   wrapper that throws before it runs the batch, returns without running
  //   it, or runs it again is reported, and the batch runs exactly once,
  //   without it if need be. What the batch itself throws is its caller's.
  private enclose(run: () => void): void {
    let ran = false;
    const once = (): void => {
      if (ran) {
        this.report(
          new Error("a batch wrapper ran its batch again, or after returning"),
        );
        return;
      }
      ran = true;
      run();
    };
    // The first registered outermost.
    const wrapped = this.wrappers.reduceRight<() => void>(
      (inner, wrapper) => () => wrapper(inner),
      once,
    );
    let thrown: { readonly error: unknown } | undefined;
    try {
      wrapped();
    } catch (error) {
      if (ran) throw error;
      thrown = { error };
    }
    if (ran) return;
    once();
    this.report(
      thrown === undefined
        ? new Error("a batch wrapper returned without running its batch")
        : thrown.error,
    );
  }

  /** Report `error`, a fault of outside code met outside any delivery, as a
   *  throwing delivery's is. */
  report(error: unknown): void {
    this.reportError(error);
  }

  /** Queue `deliver(arg)`, a call into consumer code, for delivery after the
   *  current step. */
  post<A>(deliver: (arg: A) => void, arg: A): void {
    if (this.depth === 0) {
      throw new Error("DeliveryQueue.post outside a step");
    }
    this.queued[this.tail] = deliver;
    this.queued[this.tail + 1] = arg;
    this.tail += 2;
  }

  private drainOuter(): void {
    // A nested step leaves its posts to the outermost; a step entered from a
    // delivery leaves them to the drain already running; a step that posted
    // nothing has nothing to deliver.
    if (this.depth > 0 || this.draining || this.head === this.tail) return;
    this.batch(() => this.drain());
  }

  private drain(): void {
    this.draining = true;
    // A reporter that throws is itself a fault, raised once every delivery
    // the step committed has run.
    const reporterFaults: unknown[] = [];
    while (this.head < this.tail) {
      const deliver = this.queued[this.head] as (arg: unknown) => void;
      const arg = this.queued[this.head + 1];
      // Delivered slots hold nothing, so a drained queue retains no chunk.
      this.queued[this.head] = undefined;
      this.queued[this.head + 1] = undefined;
      this.head += 2;
      try {
        deliver(arg);
      } catch (error) {
        try {
          this.reportError(error);
        } catch (fault) {
          reporterFaults.push(fault);
        }
      }
      // Caught up: rewind, so a drain kept busy by the steps its deliveries
      // enter reuses its slots rather than growing the array.
      if (this.head === this.tail) {
        this.head = 0;
        this.tail = 0;
      }
    }
    this.draining = false;
    throwAll(reporterFaults, "DeliveryQueue reporter threw");
  }
}

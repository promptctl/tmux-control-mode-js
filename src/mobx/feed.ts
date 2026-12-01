// src/mobx/feed.ts
// A feed: one format subscription that reports one family of facts for the
// ids something observes, and exists on the server only while something does.

import {
  observable,
  onBecomeObserved,
  onBecomeUnobserved,
  type IEqualsComparer,
  type IObservableValue,
} from "mobx";
import type { RequestOutcome } from "../command-line.js";
import { TmuxReplyFormatError } from "../errors.js";
import {
  displayMessageFormat,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  type CommandSequence,
  type TmuxCommand,
} from "../protocol/encoder.js";
import { sameIds } from "../protocol/id-list.js";
import { observedEntry } from "./observed-entry.js";

/**
 * What one feed reads. A feed whose facts are not per id (the server's
 * listing, its clients) has the one id `0`.
 */
export interface FeedSpec<V, Id extends number = number> {
  /** The subscription names' stem: generation `g` is `mobx-<stem>.<g>`. */
  readonly stem: string;
  /** The subscription's format for these ids, ascending. */
  format(ids: readonly Id[]): string;
  /**
   * One reported value as a value per id, or undefined when unreadable. A
   * report holds every id of its generation that tmux still has.
   */
  read(value: string): ReadonlyMap<Id, V> | undefined;
  /** When a new value is the one held, so nothing observing it re-runs. */
  readonly equals?: IEqualsComparer<V | undefined>;
}

/** One subscription a feed opened on the server, and the ids it reads. */
export interface Generation<Id extends number = number> {
  readonly name: string;
  readonly ids: readonly Id[];
  /** The command that opened it, whose format its reports answer. */
  readonly command: TmuxCommand;
}

/**
 * What became of a step's request, but a cut-off: that is the model's close,
 * which its connection reports.
 */
export type StepOutcome<C extends CommandSequence = CommandSequence> = Exclude<
  RequestOutcome<C>,
  { readonly kind: "cut-off" }
>;

/** The commands a reconcile sends for one feed, as one request of its line,
 *  and what to do with what became of them. */
export interface Step<C extends CommandSequence = CommandSequence> {
  readonly commands: C;
  settle(outcome: StepOutcome<C>): void;
}

/** What a feed needs from the model that owns it. */
export interface FeedHub {
  /** Whether the model is live: before, and once closed, nothing is read. */
  readonly live: boolean;
  /** A registry changed: reconcile once the current task's edits are done. */
  schedule(): void;
}

// A line tmux refused, and the ids it was sent for.
interface Refusal<Id extends number> {
  readonly ids: readonly Id[];
  readonly error: Error;
}

// Why the feed's values may not be tmux's, until tmux next reports them: its
// last report could not be read, or a read of it failed.
interface Fault {
  readonly seam: "report" | "read";
  readonly error: Error;
}

// What tmux holds for one feed, as its replies and reports say.
interface Subscription<Id extends number> {
  /** The generation tmux holds. */
  readonly held: Generation<Id> | undefined;
  /** A line sent and not yet answered, and the generation it opens. */
  readonly requested: { readonly next: Generation<Id> | undefined } | undefined;
  /** The last line tmux refused, until it runs one or holds what is observed. */
  readonly refusal: Refusal<Id> | undefined;
  readonly fault: Fault | undefined;
}

// A read of the held generation that a notification asked for: wanted, or
// sent and not yet answered.
type Read = "none" | "wanted" | "sent";

// Every subscription the model opens is named with this, so none is taken
// for a consumer's own.
const PREFIX = "mobx-";

// What tmux holds once a move for `ids`, opening `next`, came to `outcome`.
function settledBy<Id extends number>(
  subscription: Subscription<Id>,
  ids: readonly Id[],
  next: Generation<Id> | undefined,
  outcome: StepOutcome,
): Subscription<Id> {
  switch (outcome.kind) {
    case "answered":
      return {
        held: next,
        requested: undefined,
        refusal: undefined,
        fault: subscription.held === next ? subscription.fault : undefined,
      };
    case "not-run":
      return { ...subscription, requested: undefined };
    default:
      return {
        ...subscription,
        requested: undefined,
        refusal: { ids, error: outcome.error },
      };
  }
}

/**
 * One feed: a value per id, each in a box whose observation is the feed's.
 * A reconcile turns the ids observed into the subscription that reads
 * exactly those ids, and a report of the held subscription writes them.
 */
// [LAW:one-type-per-behavior] Every fact family of the model is this one type
//   with its own spec; none has its own subscription code.
export class Feed<V, Id extends number = number> {
  // [LAW:one-source-of-truth] A value is tmux's: reports, reads and
  //   notifications of the generation tmux holds write it, each where tmux
  //   wrote it, so of two writes the one tmux wrote later is newer. It is
  //   cleared once tmux holds a generation that does not read its id. A box
  //   only keeps it, while its id is observed or a generation tmux holds or
  //   is opening reads it, so a report always finds the box its value goes
  //   in.
  private readonly boxes = new Map<Id, IObservableValue<V | undefined>>();
  private readonly observed = new Set<Id>();
  // [LAW:single-enforcer] What tmux holds is moved by its replies and
  //   reports only, and the generation it holds is the one thing that says
  //   which ids may be written, whose reports are routed here, and what
  //   `held` lists. `step` never moves it: it records the line it sends.
  private readonly subscription = observable.box<Subscription<Id>>(
    {
      held: undefined,
      requested: undefined,
      refusal: undefined,
      fault: undefined,
    },
    { deep: false },
  );
  private generation = 0;
  private read: Read = "none";

  /**
   * @param written Called after each report is written, with the feed.
   */
  constructor(
    readonly spec: FeedSpec<V, Id>,
    private readonly hub: FeedHub,
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- most feeds have nothing to do once a report is written
    private readonly written: (feed: Feed<V, Id>) => void = () => {},
  ) {}

  /** The generation tmux holds for this feed, if any. */
  get held(): Generation<Id> | undefined {
    return this.subscription.get().held;
  }

  /** The feed's failures, each by its key. */
  get failures(): readonly (readonly [string, Error])[] {
    const { refusal, fault } = this.subscription.get();
    return [
      ...(refusal === undefined
        ? []
        : [[this.spec.stem, refusal.error] as const]),
      ...(fault === undefined
        ? []
        : [[`${this.spec.stem} ${fault.seam}`, fault.error] as const]),
    ];
  }

  /** Whether nothing observes the feed and tmux holds nothing for it. */
  get idle(): boolean {
    const { held, requested } = this.subscription.get();
    return (
      this.observed.size === 0 && held === undefined && requested === undefined
    );
  }

  /** `id`'s value, undefined until its first report. Observing it observes the feed. */
  get(id: Id): V | undefined {
    // A read while the model is not live observes its lifecycle, so it reads
    // again, and observes the box, once the model is.
    if (!this.hub.live) return undefined;
    return observedEntry(this.boxes, id, () => this.box(id))?.get();
  }

  /**
   * Write `id`'s value from a notification. It lasts only while `id` is in
   * the held generation, because only then does a report of it follow: a
   * notification for an id the feed does not read changes nothing.
   */
  set(id: Id, value: V): void {
    if (!this.held?.ids.includes(id)) return;
    this.boxes.get(id)?.set(value);
  }

  /**
   * A notification said the values of `ids` changed without saying to what,
   * or named one the feed's value lacks: if the held generation reads any of
   * them, it is read once at the next reconcile. With none held, the first
   * report of the next generation is fresh. A read already sent is enough:
   * tmux wrote this notification before it ran the read.
   */
  want(ids: readonly Id[]): void {
    if (!ids.some((id) => this.held?.ids.includes(id))) return;
    if (this.read !== "none") return;
    this.read = "wanted";
    this.hub.schedule();
  }

  /**
   * The line that moves tmux to the generation the observed ids need, or,
   * once tmux holds it, the read a notification wanted. Undefined when tmux
   * has not answered the last line, or refused a line for these ids, and no
   * read is wanted. A box goes once nothing observes its id and no
   * generation tmux holds or is opening reads it: until then an id observed
   * again reads what tmux last sent. Run in an action.
   */
  step(): Step | undefined {
    const subscription = this.subscription.get();
    const { held, requested, refusal } = subscription;
    const read = new Set([
      ...(held?.ids ?? []),
      ...(requested?.next?.ids ?? []),
    ]);
    for (const id of this.boxes.keys()) {
      if (!this.observed.has(id) && !read.has(id)) this.boxes.delete(id);
    }
    if (requested !== undefined) return undefined;
    const ids = [...this.observed].sort((a, b) => a - b);
    if (sameIds(ids, held?.ids ?? [])) {
      // tmux holds what is observed, so a refusal of other ids no longer
      // keeps anything from being read.
      if (refusal !== undefined) {
        this.subscription.set({ ...subscription, refusal: undefined });
      }
      return this.reading(held);
    }
    // tmux refused a line for these ids, and another would ask it the same.
    if (refusal !== undefined && sameIds(ids, refusal.ids)) {
      return this.reading(held);
    }
    // [LAW:dataflow-not-control-flow] Subscribe, unsubscribe or both: each
    //   half is present or not, and the same request is assembled either
    //   way. Observed ids that are not the held ones need one at least. It
    //   is built before anything moves, so a builder that throws leaves the
    //   feed as it was.
    const name = `${PREFIX}${this.spec.stem}.${this.generation + 1}`;
    const subscribe =
      ids.length === 0
        ? undefined
        : refreshClientSubscribe(name, "", this.spec.format(ids));
    // In one line, every report of the held generation comes before every
    // report of the next: tmux's timer cannot run between them.
    const [first, ...rest] = [
      subscribe,
      held && refreshClientUnsubscribe(held.name),
    ].filter((part) => part !== undefined);
    this.generation += 1;
    const next =
      subscribe === undefined ? undefined : { name, ids, command: subscribe };
    this.subscription.set({ ...subscription, requested: { next } });
    return {
      commands: [first, ...rest],
      settle: (outcome) => this.settle(ids, next, outcome),
    };
  }

  // The read a notification wanted of the generation tmux holds: a request
  // that adds the subscription again, then reads its format once. tmux keeps
  // no copy of the value it last reported for a subscription added again,
  // so it reports the generation whole at its next check, and a value
  // written from this read, or from a notification, is never left standing
  // where tmux would report no change. The add comes first because tmux
  // stops a line at its first failing command: a read refused still added
  // it.
  // [LAW:one-source-of-truth] The read's value is written where tmux wrote
  //   its reply: a notification tmux wrote before it is replaced, and one
  //   written after it edits it. A move the feed sends while the read is out
  //   is answered after it, so the generation it reads is still held.
  private reading(held: Generation<Id> | undefined): Step | undefined {
    if (this.read !== "wanted" || held === undefined) return undefined;
    this.read = "sent";
    const read = displayMessageFormat(this.spec.format(held.ids));
    return {
      commands: [held.command, read],
      settle: (outcome) => {
        this.read = outcome.kind === "not-run" ? "wanted" : "none";
        switch (outcome.kind) {
          case "answered":
            this.write(held, outcome.replies[1].output.join("\n"), {
              seam: "read",
              command: read,
            });
            return;
          case "not-run":
            this.hub.schedule();
            return;
          default:
            // [LAW:no-silent-failure] Listed until tmux next reports the feed.
            this.fault({ seam: "read", error: outcome.error });
        }
      },
    };
  }

  /**
   * Write a report of the generation tmux holds: each id it reads takes its
   * value, undefined for an id the report omits, which tmux no longer has,
   * and for every id of a report the feed cannot read, whose values are then
   * unknown. A report of the generation a line is closing is as fresh as
   * when tmux wrote it, so it is written too.
   *
   * A report of the generation a line opens is tmux's word that it holds
   * it, and that the line has run: tmux runs a line's commands before its
   * timer reports anything. So the generation is held from that report on,
   * where tmux's output puts it, though the line's reply is still to settle.
   *
   * @returns whether `name` is a generation of the feed's that tmux holds.
   */
  report(name: string, value: string): boolean {
    const subscription = this.subscription.get();
    const next = subscription.requested?.next;
    const held = next?.name === name ? next : subscription.held;
    if (held?.name !== name) return false;
    this.write(held, value, { seam: "report", command: held.command });
    // tmux wrote the report after every notification before it, so it
    // answers a read they wanted. A read sent is answered after it.
    if (this.read === "wanted") this.read = "none";
    return true;
  }

  // Write tmux's value of `held`, which it now holds: each id it reads takes
  // its value. A value that cannot be read is the fault of the seam it came
  // by, naming the line whose reply it is.
  private write(
    held: Generation<Id>,
    value: string,
    from: { readonly seam: Fault["seam"]; readonly command: string },
  ): void {
    const subscription = this.subscription.get();
    this.clearUnread(subscription.held, held);
    const values = this.spec.read(value);
    for (const id of held.ids) this.boxes.get(id)?.set(values?.get(id));
    this.subscription.set({
      ...subscription,
      held,
      fault:
        values === undefined
          ? {
              seam: from.seam,
              error: new TmuxReplyFormatError(from.command, [value]),
            }
          : undefined,
    });
    this.written(this);
  }

  private fault(fault: Fault): void {
    this.subscription.set({ ...this.subscription.get(), fault });
  }

  // A move tmux ran holds the generation it opened, which a report of it may
  // already have shown. One it refused ran none of its commands: tmux runs
  // none of a line it cannot parse, and stops at the first command that
  // fails, the subscribe, while `refresh-client -B` refuses a subscribe and
  // an unsubscribe alike (only a client not in control mode). The held
  // generation then still is, and the refusal stands for the ids sent. One
  // tmux did not run, for an earlier request's failure, is sent again.
  private settle(
    ids: readonly Id[],
    next: Generation<Id> | undefined,
    outcome: StepOutcome,
  ): void {
    const subscription = this.subscription.get();
    const settled = settledBy(subscription, ids, next, outcome);
    this.clearUnread(subscription.held, settled.held);
    this.subscription.set(settled);
    // What was observed while the line was out is sent now.
    this.hub.schedule();
  }

  // Clear the value of each id `from` reads and `to` does not: once tmux
  // holds `to`, nothing reports it.
  private clearUnread(
    from: Generation<Id> | undefined,
    to: Generation<Id> | undefined,
  ): void {
    for (const id of from?.ids ?? []) {
      if (!to?.ids.includes(id)) this.boxes.get(id)?.set(undefined);
    }
  }

  private box(id: Id): IObservableValue<V | undefined> {
    const box = observable.box<V | undefined>(undefined, {
      deep: false,
      equals: this.spec.equals,
    });
    onBecomeObserved(box, () => {
      this.observed.add(id);
      this.hub.schedule();
    });
    onBecomeUnobserved(box, () => {
      this.observed.delete(id);
      this.hub.schedule();
    });
    return box;
  }
}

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
import type { LineOutcome } from "../client.js";
import { asError, TmuxReplyFormatError } from "../errors.js";
import {
  displayMessageFormat,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  sequenceOf,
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

/** The line a reconcile sends for one feed, and what to do with its reply. */
export interface Step {
  readonly commands: CommandSequence;
  /**
   * Heard where tmux wrote the reply, after all tmux wrote before it, unless
   * the model's close cut the line off.
   */
  settle(outcome: Exclude<LineOutcome, { readonly kind: "cut-off" }>): void;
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

/**
 * One feed: a value per id, each in a box whose observation is the feed's.
 * A reconcile turns the ids observed into the subscription that reads
 * exactly those ids, and a report of the held subscription writes them.
 */
// [LAW:one-type-per-behavior] Every fact family of the model is this one type
//   with its own spec; none has its own subscription code.
export class Feed<V, Id extends number = number> {
  // [LAW:one-source-of-truth] A value is tmux's: reports, reads and
  //   notifications of the generation tmux holds write it, in the order tmux
  //   wrote them, so the last written is the newest. It is cleared once tmux
  //   holds a generation that does not read its id. A box only keeps it,
  //   while its id is observed or a generation tmux holds or is opening
  //   reads it, so a report always finds the box its value goes in.
  private readonly boxes = new Map<Id, IObservableValue<V | undefined>>();
  private readonly observed = new Set<Id>();
  // [LAW:single-enforcer] What tmux holds is moved by the answers to the
  //   feed's lines only (`settle`), and the generation it holds is the one
  //   thing that says which ids may be written, whose reports are written
  //   here, and what `held` lists. `step` never moves it: it records the
  //   line it sends.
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
   * report of the next generation is fresh. A read already sent is fresh
   * too: tmux wrote the notification before it ran the read, as it writes
   * everything in the order it happens.
   */
  want(ids: readonly Id[]): void {
    if (this.read === "sent") return;
    if (!ids.some((id) => this.held?.ids.includes(id))) return;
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
    // [LAW:dataflow-not-control-flow] The line is the subscribe of the ids
    //   observed, when there are any, then the unsubscribe of the generation
    //   held, when there is one: one of them is, as holding nothing for
    //   nothing observed returned above. The reply settles it the same way
    //   whichever. It is built before anything moves, so a builder that
    //   throws leaves the feed as it was.
    const name = `${PREFIX}${this.spec.stem}.${this.generation + 1}`;
    const next =
      ids.length === 0
        ? undefined
        : {
            name,
            ids,
            command: refreshClientSubscribe(name, "", this.spec.format(ids)),
          };
    // In one line, every report of the held generation comes before every
    // report of the next: tmux's timer cannot run between them.
    const commands = sequenceOf(
      [next?.command, held && refreshClientUnsubscribe(held.name)].filter(
        (command) => command !== undefined,
      ),
    );
    this.generation += 1;
    this.subscription.set({ ...subscription, requested: { next } });
    return {
      commands,
      settle: (outcome) =>
        this.settle(
          ids,
          next,
          outcome.kind === "answered" ? undefined : asError(outcome.error),
        ),
    };
  }

  // The read a notification wanted of the generation tmux holds: a line that
  // adds the subscription again, then reads its format once. tmux keeps no
  // copy of the value it last reported for a subscription added again, so
  // it reports the generation whole at its next check, and a value written
  // from this read, or from a notification, is never left standing where
  // tmux would report no change. The add comes first because tmux stops a
  // line at its first failing command: a read refused still added it.
  // [LAW:one-source-of-truth] The read's value is written where tmux wrote
  //   it: what was written before is older, and what follows replaces it.
  //   tmux holds `held` until the read is answered, as a line that moves it
  //   is sent after the read and answered after it.
  private reading(held: Generation<Id> | undefined): Step | undefined {
    if (this.read !== "wanted" || held === undefined) return undefined;
    const read = displayMessageFormat(this.spec.format(held.ids));
    this.read = "sent";
    return {
      commands: [held.command, read],
      settle: (outcome) => {
        this.read = "none";
        if (outcome.kind === "answered") {
          // Only the read writes output: tmux's subscribe writes none.
          const value = outcome.response.output.join("\n");
          this.write(held, value, { seam: "read", command: read });
        } else {
          // [LAW:no-silent-failure] Listed until tmux next reports the feed.
          this.fault({ seam: "read", error: asError(outcome.error) });
        }
        this.hub.schedule();
      },
    };
  }

  /**
   * Write a report of the generation tmux holds: each id it reads takes its
   * value, undefined for an id the report omits, which tmux no longer has,
   * and for every id of a report the feed cannot read, whose values are then
   * unknown. A report of the generation a line is closing is as fresh as
   * when tmux wrote it, so it is written too. A generation a line opens is
   * held from the line's answer, which tmux writes before its timer reports
   * anything.
   *
   * @returns whether `name` is one of the feed's generations.
   */
  // [LAW:no-silent-failure] tmux reports a generation of the feed's only
  //   while the feed holds it: it writes the answer that opens one before
  //   its first report, and the one that closes it after its last. A report
  //   of one the feed does not hold breaks that order, so it is the feed's
  //   fault, listed until tmux next reports the feed.
  report(name: string, value: string): boolean {
    if (!name.startsWith(`${PREFIX}${this.spec.stem}.`)) return false;
    const held = this.held;
    if (held?.name !== name) {
      this.fault({
        seam: "report",
        error: new Error(`tmux reported ${name}, which the feed does not hold`),
      });
      return true;
    }
    this.write(held, value, { seam: "report", command: held.command });
    // tmux wrote the report after every notification before it, so it
    // answers each read they wanted; a read sent is answered after it.
    if (this.read === "wanted") this.read = "none";
    return true;
  }

  // Write tmux's value of `held`, the generation the feed holds: each id it
  // reads takes its value. A value that cannot be read is the fault of the
  // seam it came by, naming the line whose reply it is.
  private write(
    held: Generation<Id>,
    value: string,
    from: { readonly seam: Fault["seam"]; readonly command: string },
  ): void {
    const values = this.spec.read(value);
    for (const id of held.ids) this.boxes.get(id)?.set(values?.get(id));
    this.subscription.set({
      ...this.subscription.get(),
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

  // A line tmux ran holds the generation it opened, whose reports, all after
  // the line's answer, say whether it can be read. One it refused ran none
  // of its commands: tmux runs none of a line it cannot parse, and stops at
  // the first command that
  // fails, the subscribe, while `refresh-client -B` refuses a subscribe and
  // an unsubscribe alike (only a client not in control mode). The held
  // generation then still is, and the refusal stands for the ids sent.
  private settle(
    ids: readonly Id[],
    next: Generation<Id> | undefined,
    error: Error | undefined,
  ): void {
    const subscription = this.subscription.get();
    const settled: Subscription<Id> =
      error === undefined
        ? {
            held: next,
            requested: undefined,
            refusal: undefined,
            fault: undefined,
          }
        : { ...subscription, requested: undefined, refusal: { ids, error } };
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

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
import { TmuxReplyFormatError } from "../errors.js";
import {
  displayMessageFormat,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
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
  readonly command: string;
}

/** The command a reconcile sends for one feed, and what to do with its reply. */
export interface Step {
  readonly command: string;
  /** tmux ran the line and wrote `reply`, or refused it. */
  settle(reply: readonly string[] | Error): void;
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

// What tmux holds for one feed, as its replies and reports say.
interface Subscription<Id extends number> {
  /** The generation tmux holds. */
  readonly held: Generation<Id> | undefined;
  /** A line sent and not yet answered, and the generation it opens. */
  readonly requested: { readonly next: Generation<Id> | undefined } | undefined;
  /** The last line tmux refused, until it runs one or holds what is observed. */
  readonly refusal: Refusal<Id> | undefined;
  /** Why the last report of `held` was unreadable. */
  readonly misread: Error | undefined;
  /** Why the last one-off read of `held` failed, until a report of it. */
  readonly unread: Error | undefined;
}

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
  // [LAW:one-source-of-truth] A value is tmux's: reports and notifications
  //   of the generation tmux holds write it, and it is cleared once tmux
  //   holds one that does not read its id. A box only keeps it, while its id
  //   is observed or a generation tmux holds or is opening reads it, so a
  //   report always finds the box its value goes in.
  private readonly boxes = new Map<Id, IObservableValue<V | undefined>>();
  private readonly observed = new Set<Id>();
  // [LAW:single-enforcer] What tmux holds is moved by its replies and
  //   reports only, and the generation it holds is the one thing that says
  //   which ids may be written, whose reports are routed here, and what
  //   `held` lists. `step` writes only what it asks of tmux.
  private readonly subscription = observable.box<Subscription<Id>>(
    {
      held: undefined,
      requested: undefined,
      refusal: undefined,
      misread: undefined,
      unread: undefined,
    },
    { deep: false },
  );
  private generation = 0;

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
    const { refusal, misread, unread } = this.subscription.get();
    return [
      ...(refusal === undefined
        ? []
        : [[this.spec.stem, refusal.error] as const]),
      ...(misread === undefined
        ? []
        : [[`${this.spec.stem} report`, misread] as const]),
      ...(unread === undefined
        ? []
        : [[`${this.spec.stem} read`, unread] as const]),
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
    if (this.held?.ids.includes(id)) this.boxes.get(id)?.set(value);
  }

  /**
   * The line that moves tmux to the generation the observed ids need, or
   * undefined when tmux holds it, has not answered the last line, or refused
   * a line for these ids. A box goes once nothing observes its id and no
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
      return undefined;
    }
    // tmux refused a line for these ids, and another would ask it the same.
    if (refusal !== undefined && sameIds(ids, refusal.ids)) return undefined;
    // [LAW:dataflow-not-control-flow] Subscribe, unsubscribe or both: each
    //   half is present or not, and the same line is assembled either way.
    //   It is built before anything moves, so a builder that throws leaves
    //   the feed as it was.
    const name = `${PREFIX}${this.spec.stem}.${this.generation + 1}`;
    const subscribe =
      ids.length === 0
        ? undefined
        : refreshClientSubscribe(name, "", this.spec.format(ids));
    // In one line, every report of the held generation comes before every
    // report of the next: tmux's timer cannot run between them.
    const command = [subscribe, held && refreshClientUnsubscribe(held.name)]
      .filter((part) => part !== undefined)
      .join(" ; ");
    this.generation += 1;
    const next =
      subscribe === undefined ? undefined : { name, ids, command: subscribe };
    this.subscription.set({ ...subscription, requested: { next } });
    return {
      command,
      settle: (reply) =>
        this.settle(ids, next, reply instanceof Error ? reply : undefined),
    };
  }

  /**
   * A one-off read of the generation tmux holds, written as a report of it,
   * for a notification that names an id its last report did not have. tmux
   * runs it after that notification and after every report before it, so
   * it is the newest word on each id. Undefined while tmux holds none.
   */
  reread(): Step | undefined {
    const held = this.held;
    if (held === undefined) return undefined;
    return {
      command: displayMessageFormat(this.spec.format(held.ids)),
      settle: (reply) => {
        if (!(reply instanceof Error)) {
          this.report(held.name, reply.join("\n"));
          return;
        }
        const subscription = this.subscription.get();
        if (subscription.held === held) {
          this.subscription.set({ ...subscription, unread: reply });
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
    this.clearUnread(subscription.held, held);
    const values = this.spec.read(value);
    for (const id of held.ids) this.boxes.get(id)?.set(values?.get(id));
    const misread =
      values === undefined
        ? new TmuxReplyFormatError(held.command, [value])
        : undefined;
    this.subscription.set({
      ...subscription,
      held,
      misread,
      unread: undefined,
    });
    this.written(this);
    return true;
  }

  // A line tmux ran holds the generation it opened, which a report of it may
  // already have shown. One it refused ran none of its commands: tmux runs
  // none of a line it cannot parse, and stops at the first command that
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
            misread:
              subscription.held === next ? subscription.misread : undefined,
            unread:
              subscription.held === next ? subscription.unread : undefined,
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

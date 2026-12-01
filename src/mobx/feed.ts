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
import type { Outcome } from "../delivery-queue.js";
import { asError, TmuxReplyFormatError } from "../errors.js";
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
  /** tmux ran the line and wrote what it wrote, or refused it. */
  settle(reply: Outcome<readonly string[]>): void;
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
  //   notifications of the generation tmux holds write it, and it is cleared once tmux
  //   holds one that does not read its id. A box only keeps it, while its id
  //   is observed or a generation tmux holds or is opening reads it, so a
  //   report always finds the box its value goes in.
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
  // A notification said values the feed reads changed without saying to
  // what, and no report or line has answered it since.
  private wanted = false;
  // Every write that may be newer than the read of the line out: a
  // notification's, or a report of any generation but the one that line
  // closes, which tmux wrote before it ran the line. A read written after
  // one would put an older word over a newer one.
  private writes = 0;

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
    this.writes += 1;
  }

  /**
   * A notification said the values of `ids` changed without saying to what,
   * or named one the feed's value lacks: if a generation tmux holds or is
   * opening reads any of them, the next line reads them. With none, the
   * first read of the next generation is fresh.
   */
  want(ids: readonly Id[]): void {
    const { held, requested } = this.subscription.get();
    const read = [...(held?.ids ?? []), ...(requested?.next?.ids ?? [])];
    if (!ids.some((id) => read.includes(id))) return;
    this.wanted = true;
    this.hub.schedule();
  }

  /**
   * The line that moves tmux to the generation the observed ids need, and
   * reads it if the feed has something to learn: the values of ids tmux
   * reads in no generation, or what a notification left unsaid. Undefined
   * when tmux has not answered the last line, or holds what is observed, or
   * refused a line for it, and no read is wanted. A box goes once nothing
   * observes its id and no generation tmux holds or is opening reads it:
   * until then an id observed again reads what tmux last sent. Run in an
   * action.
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
    const heldIds = held?.ids ?? [];
    const observed = [...this.observed].sort((a, b) => a - b);
    // tmux holds what is observed, so a refusal of other ids no longer keeps
    // anything from being read.
    const refused = sameIds(observed, heldIds) ? undefined : refusal;
    // While tmux refuses a line for the observed ids, another would ask it
    // the same: the line reads what tmux holds instead.
    const ids =
      refused !== undefined && sameIds(observed, refused.ids)
        ? heldIds
        : observed;
    const format = ids.length === 0 ? undefined : this.spec.format(ids);
    const reads =
      format !== undefined &&
      (this.wanted || ids.some((id) => !heldIds.includes(id)));
    const moves = !sameIds(ids, heldIds);
    if (!moves && !reads) {
      if (refused !== refusal) {
        this.subscription.set({ ...subscription, refusal: refused });
      }
      return undefined;
    }
    // [LAW:dataflow-not-control-flow] Read, subscribe and unsubscribe: each
    //   part is present or not, and the same line is assembled either way.
    //   It is built before anything moves, so a builder that throws leaves
    //   the feed as it was. Every line opens a new generation, which tmux
    //   reports whole at its next check, so a value written from a read or a
    //   notification is never left standing where tmux would report no
    //   change.
    const name = `${PREFIX}${this.spec.stem}.${this.generation + 1}`;
    const next =
      format === undefined
        ? undefined
        : { name, ids, command: refreshClientSubscribe(name, "", format) };
    // The read comes first: tmux stops a line at its first failing command,
    // so a line it refused moved nothing. In one line, every report of the
    // held generation comes before every report of the next: tmux's timer
    // cannot run between them.
    const command = [
      reads ? displayMessageFormat(format) : undefined,
      next?.command,
      held && refreshClientUnsubscribe(held.name),
    ]
      .filter((part) => part !== undefined)
      .join(" ; ");
    this.generation += 1;
    this.wanted = false;
    const writes = this.writes;
    this.subscription.set({
      ...subscription,
      refusal: refused,
      requested: { next },
    });
    return {
      command,
      settle: (reply) => {
        if (!reply.ok) {
          this.refused(moves ? ids : undefined, asError(reply.error));
          return;
        }
        this.ran(next);
        // [LAW:one-source-of-truth] The read is written only if nothing that
        //   may be newer wrote the feed while the line was out: tmux's whole
        //   report of the generation then replaces it.
        if (reads && next !== undefined && this.writes === writes) {
          this.write(next, reply.value.join("\n"), { seam: "read", command });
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
    const { held, requested } = this.subscription.get();
    const next = requested?.next;
    const reported = next?.name === name ? next : held;
    if (reported?.name !== name) return false;
    // A report of the generation the line out closes was written before
    // tmux ran that line, so it is older than the line's read.
    if (requested === undefined || reported !== held) this.writes += 1;
    this.write(reported, value, {
      seam: "report",
      command: reported.command,
    });
    // tmux wrote the report after every notification before it, so it
    // answers each read they wanted.
    this.wanted = false;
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

  // A line tmux ran holds the generation it opened, which a report of it may
  // already have shown.
  private ran(next: Generation<Id> | undefined): void {
    const subscription = this.subscription.get();
    this.clearUnread(subscription.held, next);
    this.subscription.set({
      held: next,
      requested: undefined,
      refusal: undefined,
      fault: subscription.held === next ? subscription.fault : undefined,
    });
    // What was observed while the line was out is sent now.
    this.hub.schedule();
  }

  // A line tmux refused ran none of its commands: tmux runs none of a line
  // it cannot parse, and stops at the first command that fails. The held
  // generation then still is. A line that moved tmux to other ids stands
  // refused for them; one that only read what tmux holds is a failed read.
  // [LAW:no-silent-failure] Each is listed: a refusal until tmux runs a line
  //   or holds what is observed, a failed read until tmux next reports.
  private refused(ids: readonly Id[] | undefined, error: Error): void {
    const subscription = this.subscription.get();
    this.subscription.set({
      ...subscription,
      requested: undefined,
      ...(ids === undefined
        ? { fault: { seam: "read", error } }
        : { refusal: { ids, error } }),
    });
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

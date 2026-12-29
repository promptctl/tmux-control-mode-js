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
import type { FeedRequest, FeedState, ModelTrace } from "./trace.js";
import { memo } from "./memo.js";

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
  /** Can all references introduced by a partial notice be resolved? */
  complete?(value: V): boolean;
  /** When a new value is the one held, so nothing observing it re-runs. */
  readonly equals?: IEqualsComparer<V | undefined>;
  /** Ignore samples still in transit after demand for this ID ends. */
  readonly observedOnly?: boolean;
}

/** A value changed by an accepted sample, after all of its IDs are written. */
export interface SampleChange<V, Id extends number = number> {
  readonly id: Id;
  readonly previous: V | undefined;
  readonly value: V | undefined;
}

/** One subscription a feed opened on the server, and the ids it reads. */
export interface Generation<Id extends number = number> {
  readonly name: string;
  readonly number: number;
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
  describe(): FeedRequest;
  state?(): FeedState;
  settle(outcome: StepOutcome<C>): void;
}

/** What a feed needs from the model that owns it. */
export interface FeedHub {
  readonly trace: ModelTrace;
  /** Whether the model can still receive evidence, including during startup. */
  readonly available: boolean;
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

// A complete report replaces one id. A partial notice only replaces the
// facts it names, so an outstanding read can still fill in unrelated facts.
type Edit<V> = (value: V | undefined) => V | undefined;
type Change<V> =
  | "reported"
  | "missing"
  | { edits: Edit<V>[]; refresh: boolean };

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
        fault:
          next && subscription.held === next ? subscription.fault : undefined,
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
  //   direct notifications write it, each where tmux wrote it. A box keeps
  //   evidence while its id is observed or a generation tmux holds or is
  //   opening reads it, so a report always finds the box its value goes in.
  private readonly boxes = new Map<Id, IObservableValue<V | undefined>>();
  private readonly observed = new Set<Id>();
  // Notifications from a current helper take precedence over primary samples.
  private readonly helperSources = new Map<Id, () => boolean>();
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
  // A notification can ask for a read while a move is in flight.
  // Only a report or a read of the held generation can satisfy it.
  private readWanted = false;
  // [LAW:no-ambient-temporal-coupling] A direct layout notice can overtake
  // a snapshot on another connection. Keep the other IDs in that snapshot.
  private readSent: Map<Id, Change<V>> | undefined;
  private readonly invalidated = observable.box(false);

  /** The cached report is still useful for display, but a notification
   * has contradicted it. A routine refresh alone does not do that. */
  get awaitingReport(): boolean {
    return this.invalidated.get();
  }

  invalidate(id: Id): void {
    if (!this.observed.has(id) && !this.held?.ids.includes(id)) return;
    // An already sent listing can predate the notice that contradicted
    // membership. It cannot retire a just-identified pane.
    this.readSent?.set(id, "missing");
    this.invalidated.set(true);
    this.want([id]);
  }

  /**
   * @param written Called after an accepted sample, with the values it changed.
   */
  constructor(
    readonly spec: FeedSpec<V, Id>,
    private readonly hub: FeedHub,
    private readonly written?: (
      changes: readonly SampleChange<V, Id>[],
    ) => void,
  ) {
    this.label = spec.stem.startsWith("variable-")
      ? hub.trace.variable()
      : spec.stem;
  }

  private readonly label: string;

  private state(): FeedState {
    const { held, refusal, fault } = this.subscription.get();
    return {
      generation: held?.number ?? null,
      wanted: this.readWanted,
      refusal: refusal?.error.name ?? null,
      fault: fault ? { source: fault.seam, error: fault.error.name } : null,
    };
  }

  /** The generation tmux holds for this feed, if any. */
  get held(): Generation<Id> | undefined {
    return this.subscription.get().held;
  }

  /** A refused extension does not interrupt IDs the previous generation still covers. */
  failure(id: Id): Error | undefined {
    const { held, refusal, fault } = this.subscription.get();
    if (held?.ids.includes(id)) return fault?.error;
    return refusal?.ids.includes(id) ? refusal.error : undefined;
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

  /** Previous observation, without allocating a box or asking for new work. */
  known(id: Id): V | undefined {
    return this.boxes.get(id)?.get();
  }

  /** `id`'s value, undefined until its first report. Observing it observes the feed. */
  get(id: Id): V | undefined {
    if (!this.hub.available) return undefined;
    return memo(this.boxes, id, () => this.box(id)).get();
  }

  // [LAW:no-ambient-temporal-coupling] Publish the change now. Apply the
  // same pure edit to an older answer still in flight, never to a later
  // subscription report. An edit that lacks its target needs a fresh read.
  edit(id: Id, apply: Edit<V>): void {
    if (!this.hub.available) return;
    const current = this.boxes.get(id)?.get();
    const value = apply(current);
    // A first read may supply the very identity needed to apply this edit.
    if (this.readSent && (current === undefined || value !== undefined)) {
      const pending = this.readSent.get(id);
      if (!pending) this.readSent.set(id, { edits: [apply], refresh: false });
      else if (typeof pending === "object") pending.edits.push(apply);
    }
    if (value === undefined) {
      if (current !== undefined) this.invalidate(id);
    } else {
      if (value !== current) this.checkComplete(id, value);
      this.notify(id, value);
    }
  }

  // [LAW:single-enforcer] An in-flight read can supply missing membership.
  // Check once after replaying all newer edits before asking again.
  private checkComplete(id: Id, value: V): void {
    if (!this.spec.complete || this.spec.complete(value)) return;
    this.invalidated.set(true);
    if (!this.readSent) this.want([id]);
  }

  /** Publish direct evidence, including for demand created by this notice. */
  publish(id: Id, value: V, helperIsCurrent?: () => boolean): void {
    if (!this.hub.available) return;
    this.readSent?.set(id, "reported");
    if (helperIsCurrent) this.helperSources.set(id, helperIsCurrent);
    else this.helperSources.delete(id);
    // A layout can move an observed pane here. The new window has no demand
    // until reactions run. `step` drops this box if no demand follows.
    this.notify(id, value);
  }

  /** The selected source can no longer supply this value. */
  recover(ids: readonly Id[]): void {
    if (ids.length === 0) return;
    // Outstanding reads still answer unaffected IDs. Only the values
    // contradicted by this notification need new measurements.
    for (const id of ids) {
      const box = this.boxes.get(id);
      if (!box) continue;
      this.readSent?.set(id, "missing");
      box.set(undefined);
      this.helperSources.delete(id);
    }
    this.want(ids);
  }

  private notify(id: Id, value: V): void {
    if (this.hub.trace.enabled)
      this.hub.trace.emit({
        event: "notification",
        feed: this.label,
        id,
        outcome: "written",
      });
    memo(this.boxes, id, () => this.box(id)).set(value);
  }

  /**
   * A notification said the values of `ids` changed without saying to what,
   * or named one the feed's value lacks: if the held generation reads any of
   * them, it is read once at the next reconcile. With none held, the first
   * report of the next generation is fresh. A partial edit or an expired
   * measurement can carry additional demand through an outstanding read.
   */
  want(ids: readonly Id[]): void {
    const held = ids.some((id) => this.held?.ids.includes(id));
    if (this.hub.trace.enabled)
      this.hub.trace.emit({
        event: "want",
        feed: this.label,
        ids: [...ids],
        outcome: !held
          ? "not-held"
          : this.readSent
            ? "in-flight"
            : this.readWanted
              ? "already-wanted"
              : "queued",
      });
    if (this.readSent) {
      for (const id of ids) {
        const pending = this.readSent.get(id);
        if (typeof pending === "object") pending.refresh = true;
      }
    }
    if (!held || this.readWanted) return;
    this.readWanted = true;
    this.hub.schedule();
  }

  /**
   * The line that moves tmux to the generation the observed ids need, or,
   * the first read of new ids, and any read a notification wanted. Empty when tmux
   * has not answered the last line, or refused a line for these ids, and no
   * read is wanted. A box goes once nothing observes its id and no
   * generation tmux holds or is opening reads it: until then an id observed
   * again reads what tmux last sent. Run in an action.
   */
  step(): Step[] {
    const subscription = this.subscription.get();
    const { held, requested, refusal } = subscription;
    const read = new Set([
      ...(held?.ids ?? []),
      ...(requested?.next?.ids ?? []),
    ]);
    for (const id of this.boxes.keys()) {
      if (!this.observed.has(id) && !read.has(id)) {
        this.boxes.delete(id);
        this.helperSources.delete(id);
      }
    }
    if (requested !== undefined || this.readSent) return [];
    const ids = [...this.observed].sort((a, b) => a - b);
    if (sameIds(ids, held?.ids ?? [])) {
      // tmux holds what is observed, so a refusal of other ids no longer
      // keeps anything from being read.
      if (refusal !== undefined) {
        const before = this.hub.trace.enabled && this.state();
        this.subscription.set({ ...subscription, refusal: undefined });
        if (before)
          this.hub.trace.emit({
            event: "refusal-cleared",
            feed: this.label,
            change: { before, after: this.state() },
          });
      }
      return held && this.readWanted ? [this.reading(held, true)] : [];
    }
    // tmux refused a line for these ids, and another would ask it the same.
    if (refusal !== undefined && sameIds(ids, refusal.ids)) {
      return held && this.readWanted ? [this.reading(held, true)] : [];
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
      subscribe === undefined
        ? undefined
        : { name, ids, number: this.generation, command: subscribe };
    this.subscription.set({ ...subscription, requested: { next } });
    const move: Step = {
      commands: [first, ...rest],
      state: () => this.state(),
      describe: () => ({
        operation: "move",
        feed: this.label,
        generation: next?.number ?? null,
        added: ids.filter((id) => !held?.ids.includes(id)),
        dropped: held?.ids.filter((id) => !ids.includes(id)) ?? [],
      }),
      settle: (outcome) => this.settle(ids, next, outcome),
    };
    // [LAW:one-source-of-truth] A move and its first read are separate
    // requests on one line. A failed read cannot undo an accepted move.
    if (
      next &&
      (this.readWanted || ids.some((id) => !held?.ids.includes(id)))
    ) {
      return [move, this.reading(next, false)];
    }
    return [move];
  }

  // Refresh an existing subscription before reading to reset tmux's
  // last reported value. A new subscription already starts fresh.
  private reading(generation: Generation<Id>, refresh: boolean): Step {
    const superseded = new Map<Id, Change<V>>();
    this.readSent = superseded;
    const read = displayMessageFormat(this.spec.format(generation.ids));
    return {
      commands: refresh ? [generation.command, read] : [read],
      state: () => this.state(),
      describe: () => ({
        operation: "read",
        feed: this.label,
        generation: generation.number,
        ids: [...generation.ids],
        reason: refresh
          ? "refresh"
          : this.readWanted
            ? "initial-and-refresh"
            : "initial",
      }),
      settle: (outcome) => {
        this.readSent = undefined;
        this.hub.schedule();
        // [LAW:one-source-of-truth] An answered read proves tmux ran the
        // preceding move, even if its reply terminator was unreadable.
        // A refused move leaves the previous generation's demand intact.
        if (this.held !== generation && outcome.kind !== "answered") return;
        this.readWanted = [...superseded.values()].some(
          (change) =>
            change === "missing" ||
            (typeof change === "object" && change.refresh),
        );
        switch (outcome.kind) {
          case "answered":
            this.write(
              generation,
              outcome.replies[outcome.replies.length - 1].output.join("\n"),
              {
                seam: "read",
                command: read,
                superseded,
              },
            );
            return;
          case "not-run":
            this.readWanted = true;
            return;
          default:
            this.fault({ seam: "read", error: outcome.error });
        }
      },
    };
  }

  /**
   * Write a report of the generation tmux holds: each id it reads takes its
   * value, undefined for an id the report omits, which tmux no longer has,
   * and for every id of a report the feed cannot read, whose values are then
   * unknown. An unreadable command reply interrupts coverage without
   * retracting evidence. A report of a closing generation is written too,
   * since it describes the time when tmux wrote it.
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
    const before = this.hub.trace.enabled && this.state();
    // The report answers earlier demand. Writing it may uncover another
    // ID whose next value we still need, including elsewhere in this feed.
    this.readWanted = false;
    this.write(held, value, { seam: "report", command: held.command });
    // A complete report incorporates the preceding partial notices. Do
    // not replay those edits over a subsequent read of the same connection.
    for (const id of held.ids) {
      if (typeof this.readSent?.get(id) === "object") this.readSent.delete(id);
    }
    if (before) {
      const after = this.state();
      this.hub.trace.emit({
        event: "report",
        feed: this.label,
        generation: held.number,
        outcome: after.fault ? "invalid" : "written",
        answeredWant: before.wanted,
        change: { before, after },
      });
    }
    return true;
  }

  // Write tmux's value of `held`, which it now holds: each id it reads takes
  // its value. A value that cannot be read is the fault of the seam it came
  // by, naming the line whose reply it is.
  private write(
    held: Generation<Id>,
    value: string,
    from: {
      readonly seam: Fault["seam"];
      readonly command: string;
      readonly superseded?: ReadonlyMap<Id, Change<V>>;
    },
  ): void {
    const subscription = this.subscription.get();
    this.clearUnread(subscription.held, held);
    const values = this.spec.read(value);
    const changes: SampleChange<V, Id>[] | undefined = this.written
      ? []
      : undefined;
    let wrote = false;
    for (const id of held.ids) {
      const pending = from.superseded?.get(id);
      if (
        typeof pending === "string" ||
        this.helperSources.get(id)?.() ||
        (this.spec.observedOnly && !this.observed.has(id))
      )
        continue;
      if (values === undefined && from.seam === "read") continue;
      this.helperSources.delete(id);
      if (values !== undefined) {
        this.invalidated.set(false);
        // A fresh report may answer the recovery before a read sent
        // before the contradiction comes back.
        if (from.seam === "report" && this.readSent?.get(id) === "missing")
          this.readSent.set(id, "reported");
      }
      let next = values?.get(id);
      if (pending) {
        // A malformed answer cannot retract a fact just delivered.
        if (next === undefined) continue;
        for (const edit of pending.edits) {
          const updated = edit(next);
          if (updated !== undefined) next = updated;
          else {
            // The old list lacks the target. Keep newer data if available
            // and resolve the missing membership with a fresh listing.
            next = this.boxes.get(id)?.get() ?? next;
            this.invalidate(id);
            break;
          }
        }
        this.checkComplete(id, next);
      }
      const box = this.boxes.get(id);
      const previous = changes && box?.get();
      box?.set(next);
      if (changes && previous !== box?.get())
        changes.push({ id, previous, value: next });
      wrote = true;
    }
    this.subscription.set({
      ...subscription,
      held,
      refusal: held === subscription.held ? subscription.refusal : undefined,
      fault:
        values === undefined
          ? {
              seam: from.seam,
              error: new TmuxReplyFormatError(from.command, [value]),
            }
          : undefined,
    });
    if (wrote && changes) this.written?.(changes);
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
    if (!settled.held && outcome.kind === "answered") this.readWanted = false;
    // What was observed while the line was out is sent now.
    this.hub.schedule();
  }

  // A move ends coverage from the old format. An observed id keeps its last
  // evidence while the subscription catches up with demand.
  private clearUnread(
    from: Generation<Id> | undefined,
    to: Generation<Id> | undefined,
  ): void {
    for (const id of from?.ids ?? []) {
      if (to?.ids.includes(id) || this.observed.has(id)) continue;
      this.helperSources.delete(id);
      this.boxes.get(id)?.set(undefined);
    }
  }

  private box(id: Id): IObservableValue<V | undefined> {
    const box = observable.box<V | undefined>(undefined, {
      deep: false,
      equals: this.spec.equals,
    });
    this.hub.schedule();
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

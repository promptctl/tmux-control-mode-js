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

// A line sent and not yet answered: the generation tmux held as it was
// sent, which the line closes, and what it opens.
interface Line<Id extends number> {
  readonly closes: Generation<Id> | undefined;
  readonly opens: Opening<Id> | undefined;
}

// Whether `line` moves tmux to other ids, or reads again only those it holds.
function moves<Id extends number>(line: Line<Id>): boolean {
  return !sameIds(line.opens?.generation.ids ?? [], line.closes?.ids ?? []);
}

// A generation a line opens, and the read of its ids at the line's head, if
// the line reads.
interface Opening<Id extends number> {
  readonly generation: Generation<Id>;
  readonly read: Read | undefined;
}

// A line's read: whether it answers a notification's want, and what
// overtook it while the line was out, so the read is not the value: a
// write that may be newer, which says less than the read, or tmux's whole
// report of the generation. Only the feed marks it.
interface Read {
  readonly answers: boolean;
  overtaken: "write" | "report" | undefined;
}

// What tmux holds for one feed, as its replies and reports say.
interface Subscription<Id extends number> {
  /** The generation tmux holds. */
  readonly held: Generation<Id> | undefined;
  readonly requested: Line<Id> | undefined;
  /**
   * The last move tmux refused, until a line moves it or it holds what is
   * observed.
   */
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
  //   notifications of a generation tmux holds or is opening write it, and
  //   it is cleared once tmux holds one that does not read its id. A box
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
  // A notification said values the feed reads changed without saying to
  // what, and no line built since or report has answered it.
  private wanted = false;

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
   * Write `id`'s value from a notification. It lasts only while a
   * generation tmux holds or is opening reads `id`, because only then does
   * a report of it follow: a notification for an id the feed does not read
   * changes nothing. It may be newer than the read of the line out, which
   * then is not written over it.
   */
  set(id: Id, value: V): void {
    if (!this.reading().has(id)) return;
    this.boxOf(id).set(value);
    const opens = this.subscription.get().requested?.opens;
    if (opens?.read !== undefined && opens.generation.ids.includes(id)) {
      opens.read.overtaken ??= "write";
    }
  }

  /**
   * A notification said the values of `ids` changed without saying to what,
   * or named one the feed's value lacks: if a generation tmux holds or is
   * opening reads any of them, the next line reads them. With none, the first read of the next generation is
   * fresh.
   */
  want(ids: readonly Id[]): void {
    const reading = this.reading();
    if (!ids.some((id) => reading.has(id))) return;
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
    const reading = this.reading();
    for (const id of this.boxes.keys()) {
      if (!this.observed.has(id) && !reading.has(id)) this.boxes.delete(id);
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
    if (sameIds(ids, heldIds) && !reads) {
      if (refused !== refusal) {
        this.subscription.set({ ...subscription, refusal: refused });
      }
      return undefined;
    }
    // [LAW:dataflow-not-control-flow] A line goes when it moves tmux to
    //   other ids or reads. Its parts, the read, the subscribe and the
    //   unsubscribe, are each present or not, and the same line is assembled
    //   either way. It is built before anything moves, so a builder that
    //   throws leaves the feed as it was. Every line opens a new generation,
    //   which tmux reports whole at its next check, so a value written from
    //   a read or a notification is never left standing where tmux would
    //   report no change.
    const name = `${PREFIX}${this.spec.stem}.${this.generation + 1}`;
    const line: Line<Id> = {
      closes: held,
      opens:
        format === undefined
          ? undefined
          : {
              generation: {
                name,
                ids,
                command: refreshClientSubscribe(name, "", format),
              },
              read: reads
                ? { answers: this.wanted, overtaken: undefined }
                : undefined,
            },
    };
    // The read comes first, and `refresh-client -B` refuses a subscribe and
    // an unsubscribe alike, only for a client not in control mode (3.8
    // cmd-refresh-client.c): tmux stops a line at its first failing command,
    // so a line it refused moved nothing. In one line, every report of the
    // held generation comes before every report of the next: tmux's timer
    // cannot run between them.
    const command = [
      reads ? displayMessageFormat(format) : undefined,
      line.opens?.generation.command,
      held && refreshClientUnsubscribe(held.name),
    ]
      .filter((part) => part !== undefined)
      .join(" ; ");
    this.generation += 1;
    this.wanted = false;
    this.subscription.set({
      ...subscription,
      refusal: refused,
      requested: line,
    });
    return {
      command,
      settle: (reply) =>
        reply.ok
          ? this.ran(line, reply.value.join("\n"), command)
          : this.refused(line, asError(reply.error)),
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
   * @returns whether `name` is a generation of the feed's that tmux holds
   *   or a line out opens.
   */
  report(name: string, value: string): boolean {
    const { held, requested } = this.subscription.get();
    const reported = [requested?.opens?.generation, held].find(
      (generation) => generation?.name === name,
    );
    if (reported === undefined) return false;
    this.write(reported, value, {
      seam: "report",
      command: reported.command,
    });
    // A report of the generation the feed reads once the line out is
    // answered: tmux wrote it after it ran that line, so it is newer than
    // the line's read, and after every notification before it, so it
    // answers each read they wanted. A report of the generation the line
    // closes was written before the line ran, and reads none of the ids it
    // adds.
    if (reported === (requested ? requested.opens?.generation : held)) {
      const read = requested?.opens?.read;
      if (read !== undefined) read.overtaken = "report";
      this.wanted = false;
    }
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
    for (const id of held.ids) this.boxOf(id).set(values?.get(id));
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
  // already have shown. Its read is the value unless something overtook it:
  // after a write, which says less than the read, the next line reads again.
  // A refusal stands until a line moves tmux, and a fault until a value is
  // next written.
  private ran(line: Line<Id>, value: string, command: string): void {
    const subscription = this.subscription.get();
    const opened = line.opens?.generation;
    this.clearUnread(subscription.held, opened);
    this.subscription.set({
      ...subscription,
      held: opened,
      requested: undefined,
      refusal: moves(line) ? undefined : subscription.refusal,
    });
    const { opens } = line;
    if (opens?.read?.overtaken === "write") this.wanted = true;
    if (opens?.read !== undefined && opens.read.overtaken === undefined) {
      this.write(opens.generation, value, { seam: "read", command });
    }
    // What was observed while the line was out is sent now.
    this.hub.schedule();
  }

  // A line tmux refused ran none of its commands (`step`), so the
  // generation it closes is still held, and a value a notification wrote
  // for an id only the refused one reads is cleared. A line that moved tmux
  // to other ids stands refused for them, and a want it answered is read
  // from what tmux still holds. One that read again only what tmux holds is
  // a failed read: asking it again would be refused again.
  // [LAW:no-silent-failure] Each is listed: a refusal until a line moves
  //   tmux or it holds what is observed, a failed read until a value is next
  //   written.
  private refused(line: Line<Id>, error: Error): void {
    const subscription = this.subscription.get();
    const moved = moves(line);
    this.clearUnread(line.opens?.generation, line.closes);
    if (moved && line.opens?.read?.answers) this.wanted = true;
    this.subscription.set({
      ...subscription,
      requested: undefined,
      ...(moved
        ? { refusal: { ids: line.opens?.generation.ids ?? [], error } }
        : { fault: { seam: "read", error } }),
    });
    this.hub.schedule();
  }

  // The ids a generation tmux holds or a line out opens reads.
  private reading(): ReadonlySet<Id> {
    const { held, requested } = this.subscription.get();
    return new Set([
      ...(held?.ids ?? []),
      ...(requested?.opens?.generation.ids ?? []),
    ]);
  }

  // Clear the value of each id `from` reads and `to` does not: once tmux
  // holds `to`, nothing reports it.
  private clearUnread(
    from: Generation<Id> | undefined,
    to: Generation<Id> | undefined,
  ): void {
    for (const id of from?.ids ?? []) {
      if (!to?.ids.includes(id)) this.boxOf(id).set(undefined);
    }
  }

  // The box of an id a generation tmux holds or a line out opens reads,
  // which `step` keeps until none does.
  private boxOf(id: Id): IObservableValue<V | undefined> {
    const box = this.boxes.get(id);
    if (box === undefined) {
      throw new Error(
        `feed ${this.spec.stem} reads id ${id} but keeps no box for it`,
      );
    }
    return box;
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

// src/mobx/feed.ts
// A feed: one format subscription that reports one family of facts for the
// ids something observes, and exists on the server only while something does.

import {
  _isComputingDerivation,
  observable,
  onBecomeObserved,
  onBecomeUnobserved,
  type IEqualsComparer,
  type IObservableValue,
} from "mobx";
import { TmuxReplyFormatError } from "../errors.js";
import { latin1ToText } from "../protocol/byte-codec.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "../protocol/encoder.js";
import {
  escapeFreeTextField,
  unescapeFreeTextField,
} from "../protocol/free-text.js";
import { recordFields, recordFormat } from "../protocol/record.js";
import { parseUint } from "../protocol/uint.js";
import { parseVariableName, type VariableName } from "./variable.js";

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
  /** tmux ran the line, or refused it with `refusal`. */
  settle(refusal: Error | undefined): void;
}

/** What a feed needs from the model that owns it. */
export interface FeedHub {
  /** Whether the model is live: before, and once closed, nothing is read. */
  readonly live: boolean;
  /** A registry changed: reconcile once the current task's edits are done. */
  schedule(): void;
}

// What tmux holds for one feed, as its replies say.
interface Subscription<Id extends number> {
  /** The generation tmux holds: opened by the last line it ran. */
  readonly held: Generation<Id> | undefined;
  /** A line sent and not yet answered, and the generation it opens. */
  readonly requested: { readonly next: Generation<Id> | undefined } | undefined;
  /** Why tmux refused the last line it answered. */
  readonly refusal: Error | undefined;
  /** Why the last report of `held` was unreadable. */
  readonly misread: Error | undefined;
}

// Every subscription the model opens is named with this, so none is taken
// for a consumer's own.
const PREFIX = "mobx-";

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * One feed: a value per id, each in a box whose observation is the feed's.
 * A reconcile turns the ids observed into the subscription that reads
 * exactly those ids, and a report of the held subscription writes them.
 */
// [LAW:one-type-per-behavior] Every fact family of the model is this one type
//   with its own spec; none has its own subscription code.
export class Feed<V, Id extends number = number> {
  private readonly boxes = new Map<Id, IObservableValue<V | undefined>>();
  private readonly observed = new Set<Id>();
  // [LAW:single-enforcer] The subscription is written from tmux's replies and
  //   reports only, and the generation it holds is the one thing that says
  //   which ids may be written, whose reports are routed here, and what
  //   `held` lists.
  private readonly subscription = observable.box<Subscription<Id>>(
    {
      held: undefined,
      requested: undefined,
      refusal: undefined,
      misread: undefined,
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
    const { refusal, misread } = this.subscription.get();
    return [
      ...(refusal === undefined ? [] : [[this.spec.stem, refusal] as const]),
      ...(misread === undefined
        ? []
        : [[`${this.spec.stem} report`, misread] as const]),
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
    // [LAW:no-ambient-temporal-coupling] Only a read inside a derivation can
    //   observe a box, so only such a read makes one: a read outside leaves
    //   nothing behind, and every box is gone once nothing observes it.
    return _isComputingDerivation()
      ? this.boxOf(id).get()
      : this.boxes.get(id)?.get();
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
   * undefined when tmux holds it or has not answered the last line. A box
   * nothing observes goes with its value, so the next observation starts
   * from undefined. Run in an action.
   */
  step(): Step | undefined {
    for (const id of this.boxes.keys()) {
      if (!this.observed.has(id)) this.boxes.delete(id);
    }
    const subscription = this.subscription.get();
    if (subscription.requested !== undefined) return undefined;
    const ids = [...this.observed].sort((a, b) => a - b);
    const held = subscription.held;
    if (sameIds(ids, held?.ids ?? [])) {
      // tmux holds what is observed, so a refusal of another generation no
      // longer keeps anything from being read.
      if (subscription.refusal !== undefined) {
        this.subscription.set({ ...subscription, refusal: undefined });
      }
      return undefined;
    }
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
    return { command, settle: (refusal) => this.settle(next, refusal) };
  }

  /**
   * Write a report of the held generation: each id it reads that something
   * observes takes its value, undefined for an id the report omits, which
   * tmux no longer has. A report of the generation a line is closing is as
   * fresh as when tmux wrote it, so it is written too.
   *
   * @returns whether `name` is the held generation's.
   */
  report(name: string, value: string): boolean {
    const subscription = this.subscription.get();
    const { held } = subscription;
    if (held?.name !== name) return false;
    const values = this.spec.read(value);
    if (values !== undefined) {
      for (const id of held.ids) this.boxes.get(id)?.set(values.get(id));
    }
    const misread =
      values === undefined
        ? new TmuxReplyFormatError(held.command, [value])
        : undefined;
    this.subscription.set({ ...subscription, misread });
    this.written(this);
    return true;
  }

  // A line tmux ran holds the generation it opened. One it refused ran none
  // of its commands: tmux runs none of a line it cannot parse, and stops at
  // the first command that fails, the subscribe. The held generation then
  // still is, and the next reconcile that finds the ids changed sends again.
  private settle(
    next: Generation<Id> | undefined,
    refusal: Error | undefined,
  ): void {
    const subscription = this.subscription.get();
    this.subscription.set(
      refusal === undefined
        ? { held: next, requested: undefined, refusal, misread: undefined }
        : { ...subscription, requested: undefined, refusal },
    );
    // What was observed while the line was out is sent once tmux holds it.
    if (refusal === undefined) this.hub.schedule();
  }

  private boxOf(id: Id): IObservableValue<V | undefined> {
    const held = this.boxes.get(id);
    if (held !== undefined) return held;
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
    this.boxes.set(id, box);
    return box;
  }
}

// ---------------------------------------------------------------------------
// Formats. Subscriptions run no strftime, but no format here holds a literal
// `%` either way: an id is compared without its sigil. A loop body holds no
// top-level comma, which would split it.
// ---------------------------------------------------------------------------

/** The variable names the formats here are built on. */
export const SESSION_ID = parseVariableName("session_id");
export const WINDOW_ID = parseVariableName("window_id");
export const PANE_ID = parseVariableName("pane_id");

/** `#{name}` with its sigil (`$`, `@`, `%`) dropped. */
export function sigilFree(name: VariableName): string {
  return `#{s/^.//:#{${name}}}`;
}

/** `#{name}` written to fit one field: see `escapeFreeTextField`. */
export function freeText(name: VariableName): string {
  return escapeFreeTextField(`#{${name}}`);
}

/** True in a loop for the ids listed: `idFormat` expands to one of them. */
export function oneOf(idFormat: string, ids: readonly number[]): string {
  return `#{m:*|${idFormat}|*,|${ids.join("|")}|}`;
}

/** `body` when `condition` is true, else nothing. */
export function when(condition: string, body: string): string {
  return `#{?${condition},${body},}`;
}

/** Every pane on the server, one record each for the listed ids. */
export function paneRecords(
  ids: readonly number[],
  fields: readonly string[],
): string {
  const id = sigilFree(PANE_ID);
  return `#{S:#{W:#{P:${when(oneOf(id, ids), recordFormat([id, ...fields]))}}}}`;
}

/** Every window on the server, one record each for the listed ids. */
export function windowRecords(
  ids: readonly number[],
  fields: readonly string[],
): string {
  const id = sigilFree(WINDOW_ID);
  return `#{S:#{W:${when(oneOf(id, ids), recordFormat([id, ...fields]))}}}`;
}

/** Every session on the server, one record each for the listed ids. */
export function sessionRecords(
  ids: readonly number[],
  fields: readonly string[],
): string {
  const id = sigilFree(SESSION_ID);
  return `#{S:${when(oneOf(id, ids), recordFormat([id, ...fields]))}}`;
}

/**
 * Every client with a session, `body` evaluated in that client's own
 * session, window and pane: inside `#{L:}` session formats are the
 * subscription's, and a session loop matched on `client_session` keeps the
 * loop's client.
 */
export function inClientSession(body: string): string {
  return `#{L:#{S:${when("#{==:#{session_name},#{client_session}}", body)}}}`;
}

/** One record per listed client (by pid), in its own session. */
export function clientRecords(
  pids: readonly number[],
  fields: readonly string[],
): string {
  return inClientSession(
    when(
      oneOf("#{client_pid}", pids),
      recordFormat(["#{client_pid}", ...fields]),
    ),
  );
}

// ---------------------------------------------------------------------------
// Reading. A report is records, each field followed by a tab.
// ---------------------------------------------------------------------------

/** A field written by `freeText`, as text; undefined when not so written. */
export function readText(field: string): string | undefined {
  const text = unescapeFreeTextField(field);
  return text === undefined ? undefined : latin1ToText(text);
}

/** A `0`/`1` field. */
export function readFlag(field: string): boolean | undefined {
  return field === "1" ? true : field === "0" ? false : undefined;
}

/**
 * A view's offset into its window. tmux writes none when the window fits
 * the client (`format_cb_window_offset_x` and `_y` give nothing when
 * `tty_window_offset` says the client sees all of it), which is offset 0.
 */
export function readOffset(field: string): number | undefined {
  return field === "" ? 0 : parseUint(field);
}

/**
 * Each record's id and its fields read by `read`, the first record of an id
 * winning (a window linked to several sessions is listed in each), or
 * undefined when any record is unreadable.
 */
// [LAW:parse-dont-validate] A report becomes values for every id it names,
//   or nothing: no id takes a value from a report that was misread.
export function readRecords<V>(
  value: string,
  width: number,
  read: (fields: readonly string[], id: number) => V | undefined,
): ReadonlyMap<number, V> | undefined {
  const fields = recordFields(value);
  if (fields === undefined || fields.length % (width + 1) !== 0) {
    return undefined;
  }
  const values = new Map<number, V>();
  for (let at = 0; at < fields.length; at += width + 1) {
    const id = parseUint(fields[at]);
    const v =
      id === undefined
        ? undefined
        : read(fields.slice(at + 1, at + 1 + width), id);
    if (id === undefined || v === undefined) return undefined;
    if (!values.has(id)) values.set(id, v);
  }
  return values;
}

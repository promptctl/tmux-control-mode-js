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
import { latin1ToText } from "../protocol/byte-codec.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "../protocol/encoder.js";
import {
  escapeFreeTextField,
  unescapeFreeTextField,
} from "../protocol/free-text.js";
import { parseUint } from "../protocol/uint.js";

/**
 * What one feed reads. A feed whose facts are not per id (the server's
 * listing, its clients) keys them all as id 0.
 */
export interface FeedSpec<V> {
  /** The subscription names' stem: generation `g` is `mobx-<stem>.<g>`. */
  readonly stem: string;
  /** The subscription's format for these ids, ascending. */
  format(ids: readonly number[]): string;
  /** One reported value as a value per id, or undefined when unreadable. */
  read(value: string): ReadonlyMap<number, V> | undefined;
  /** When a new value is the one held, so nothing observing it re-runs. */
  readonly equals?: IEqualsComparer<V | undefined>;
}

/** One subscription a feed holds open on the server, and the ids it reads. */
export interface Generation {
  readonly name: string;
  readonly ids: readonly number[];
}

/** The command a reconcile sends for one feed, and the generations it moves. */
export interface Step {
  readonly command: string;
  readonly opened: Generation | undefined;
  readonly closed: Generation | undefined;
}

/** What a feed needs from the model that owns it. */
export interface FeedHub {
  /** A registry changed: reconcile once the current task's edits are done. */
  schedule(): void;
}

// Every subscription the model opens is named with this, so none is taken
// for a consumer's own.
const PREFIX = "mobx-";

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * One feed: a value per id, each in a box whose observation is the feed's.
 * Its registry holds the ids whose box is observed; a reconcile turns the
 * registry into the subscription that reads exactly those ids, and a report
 * writes each id still in that subscription.
 */
// [LAW:one-type-per-behavior] Every fact family is this one type with its own
//   spec; none has its own subscription code.
export class Feed<V> {
  private readonly boxes = new Map<number, IObservableValue<V | undefined>>();
  private readonly observed = new Set<number>();
  // [LAW:single-enforcer] `step` is the one writer of the live generation,
  //   and the generation is the one thing that says which ids may be written.
  private liveGeneration: Generation | undefined;
  private liveIds: ReadonlySet<number> = new Set();
  private generation = 0;

  constructor(
    readonly spec: FeedSpec<V>,
    private readonly hub: FeedHub,
  ) {}

  /** The subscription this feed holds open, if any. */
  get live(): Generation | undefined {
    return this.liveGeneration;
  }

  /** `id`'s value, undefined until its first report. Observing it observes the feed. */
  get(id: number): V | undefined {
    return this.boxOf(id).get();
  }

  /**
   * Write `id`'s value from a notification. It lasts only while `id` is in
   * the live generation, because only then does a report of it follow: a
   * notification for an id the feed does not read changes nothing.
   */
  set(id: number, value: V): void {
    if (this.liveIds.has(id)) this.boxOf(id).set(value);
  }

  /**
   * Move the live generation to the registry's ids, clearing every id it
   * drops: the command that does it on the server, or undefined when they
   * already match. Run in an action.
   */
  step(): Step | undefined {
    const ids = [...this.observed].sort((a, b) => a - b);
    const closed = this.liveGeneration;
    if (sameIds(ids, closed?.ids ?? [])) return undefined;
    // [LAW:dataflow-not-control-flow] Subscribe, unsubscribe or both: each
    //   half is present or not, and the same line is assembled either way.
    const opened =
      ids.length === 0
        ? undefined
        : { name: `${PREFIX}${this.spec.stem}.${++this.generation}`, ids };
    const next = new Set(ids);
    // A dropped id has no observer: its box goes with its value, and the
    // next observation starts from undefined.
    for (const id of closed?.ids ?? []) {
      if (!next.has(id)) {
        this.boxes.get(id)?.set(undefined);
        this.boxes.delete(id);
      }
    }
    this.liveGeneration = opened;
    this.liveIds = next;
    // In one line, every report of the closed generation comes before every
    // report of the opened one: tmux's timer cannot run between them.
    const command = [
      opened && refreshClientSubscribe(opened.name, "", this.spec.format(ids)),
      closed && refreshClientUnsubscribe(closed.name),
    ]
      .filter((part) => part !== undefined)
      .join(" ; ");
    return { command, opened, closed };
  }

  /**
   * Write a report of any of this feed's generations. Each is fresh as of
   * when tmux wrote it, so every id still live takes its value.
   *
   * @returns false when the value is unreadable.
   */
  report(value: string): boolean {
    const values = this.spec.read(value);
    if (values === undefined) return false;
    for (const [id, v] of values) this.set(id, v);
    return true;
  }

  private boxOf(id: number): IObservableValue<V | undefined> {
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

/** `#{name}` with its sigil (`$`, `@`, `%`) dropped. */
export function sigilFree(name: string): string {
  return `#{s/^.//:#{${name}}}`;
}

/** `#{name}` written to fit one field: see `escapeFreeTextField`. */
export function freeText(name: string): string {
  return escapeFreeTextField(`#{${name}}`);
}

/** True in a loop for the ids listed: `idFormat` expands to one of them. */
export function oneOf(idFormat: string, ids: readonly number[]): string {
  return `#{m:*|${idFormat}|*,|${ids.join("|")}|}`;
}

/** One record: the id and each field, each followed by a tab. */
export function record(id: string, fields: readonly string[]): string {
  return [id, ...fields].map((field) => `${field}\t`).join("");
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
  const id = sigilFree("pane_id");
  return `#{S:#{W:#{P:${when(oneOf(id, ids), record(id, fields))}}}}`;
}

/** Every window on the server, one record each for the listed ids. */
export function windowRecords(
  ids: readonly number[],
  fields: readonly string[],
): string {
  const id = sigilFree("window_id");
  return `#{S:#{W:${when(oneOf(id, ids), record(id, fields))}}}`;
}

/** Every session on the server, one record each for the listed ids. */
export function sessionRecords(
  ids: readonly number[],
  fields: readonly string[],
): string {
  const id = sigilFree("session_id");
  return `#{S:${when(oneOf(id, ids), record(id, fields))}}`;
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
    when(oneOf("#{client_pid}", pids), record("#{client_pid}", fields)),
  );
}

// ---------------------------------------------------------------------------
// Reading. A report is records of a fixed field count, every field followed
// by a tab.
// ---------------------------------------------------------------------------

/** A field as text: unescaped if written by `freeText`, and decoded. */
export function readText(field: string): string {
  return latin1ToText(unescapeFreeTextField(field));
}

/** A `0`/`1` field. */
export function readFlag(field: string): boolean | undefined {
  return field === "1" ? true : field === "0" ? false : undefined;
}

/** A field that is an unsigned integer, or empty for 0. */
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
  read: (fields: readonly string[]) => V | undefined,
): ReadonlyMap<number, V> | undefined {
  const fields = value.split("\t");
  if (fields.pop() !== "" || fields.length % (width + 1) !== 0) {
    return undefined;
  }
  const values = new Map<number, V>();
  for (let at = 0; at < fields.length; at += width + 1) {
    const id = parseUint(fields[at]);
    const v = read(fields.slice(at + 1, at + 1 + width));
    if (id === undefined || v === undefined) return undefined;
    if (!values.has(id)) values.set(id, v);
  }
  return values;
}

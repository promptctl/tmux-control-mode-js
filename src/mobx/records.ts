// src/mobx/records.ts
// A subscription's records: the formats that write one record per entity
// tmux has, and the reader that turns a report of them back into a value
// per id.

import { escapeFreeTextField } from "../protocol/free-text.js";
import { recordFields, recordFormat } from "../protocol/record.js";
import { parseUint } from "../protocol/uint.js";
import { parseVariableName, type VariableName } from "./variable.js";

// Subscriptions run no strftime, but no format here holds a literal `%`
// either way: an id is compared without its sigil. A loop body holds no
// top-level comma, which would split it.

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

/**
 * Every client with a session, `body` evaluated in that client's own
 * session, window and pane: inside `#{L:}` session formats are the
 * subscription's, and a session loop matched on `client_session` keeps the
 * loop's client.
 */
function inClientSession(body: string): string {
  return `#{L:#{S:${when("#{==:#{session_name},#{client_session}}", body)}}}`;
}

// Each kind of entity a subscription reads: the format of its id, and the
// loop that visits every one on the server.
const OWNERS = {
  session: { id: sigilFree(SESSION_ID), every: (body) => `#{S:${body}}` },
  window: { id: sigilFree(WINDOW_ID), every: (body) => `#{S:#{W:${body}}}` },
  pane: {
    id: sigilFree(PANE_ID),
    every: (body) => `#{S:#{W:#{P:${body}}}}`,
  },
  // A client by its pid, in its own session.
  client: { id: "#{client_pid}", every: inClientSession },
} as const satisfies Record<
  string,
  { readonly id: string; readonly every: (body: string) => string }
>;

/** The kind of entity a field group reads, which picks its loop. */
export type Owner = keyof typeof OWNERS;

/** Every `owner` on the server, one record each, of its id and `fields`. */
export function everyRecord(owner: Owner, fields: readonly string[]): string {
  const { id, every } = OWNERS[owner];
  return every(recordFormat([id, ...fields]));
}

/** Every `owner` on the server, one record each for the listed ids. */
export function records(
  owner: Owner,
  ids: readonly number[],
  fields: readonly string[],
): string {
  const { id, every } = OWNERS[owner];
  return every(when(oneOf(id, ids), recordFormat([id, ...fields])));
}

/**
 * A report's records, each its id and then `width` fields, every field
 * followed by a tab: each record's fields read by `read`, the first of an id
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

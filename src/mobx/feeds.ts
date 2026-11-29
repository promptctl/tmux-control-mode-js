// src/mobx/feeds.ts
// What each feed reads: the server's listing, its clients, and one field
// group per family of facts, each a format and a reader.

import { compareStructural } from "mobx";
import { parseUint } from "../protocol/uint.js";
import {
  clientRecords,
  freeText,
  inClientSession,
  paneRecords,
  readFlag,
  readOffset,
  readRecords,
  readText,
  record,
  sessionRecords,
  sigilFree,
  windowRecords,
  type FeedSpec,
} from "./feed.js";
import type { VariableName } from "./variable.js";

// ---------------------------------------------------------------------------
// The listing: every session, its windows, and their panes.
// ---------------------------------------------------------------------------

/** A window as linked into a session, at its index there. */
export interface ListedLink {
  readonly index: number;
  readonly windowId: number;
}

export interface ListedSession {
  readonly name: string;
  readonly links: readonly ListedLink[];
  readonly currentWindowId: number;
}

export interface ListedWindow {
  readonly paneIds: readonly number[];
  readonly activePaneId: number;
  readonly sessionIds: readonly number[];
}

/** The server's sessions, windows and panes, in tmux's order. */
export interface Listing {
  readonly sessions: ReadonlyMap<number, ListedSession>;
  readonly windows: ReadonlyMap<number, ListedWindow>;
  /** Each pane's window. */
  readonly panes: ReadonlyMap<number, number>;
}

// Each record starts with its kind, so a reader knows how many fields follow.
const LISTING_FORMAT =
  "#{S:" +
  record("S", [sigilFree("session_id"), freeText("session_name")]) +
  "#{W:" +
  record("W", [sigilFree("window_id"), "#{window_index}", "#{window_active}"]) +
  `#{P:${record("P", [sigilFree("pane_id"), "#{pane_active}"])}}` +
  "}}";

// How many fields follow each kind of record.
const WIDTH: ReadonlyMap<string, number> = new Map([
  ["S", 2],
  ["W", 3],
  ["P", 2],
]);

interface DraftSession {
  readonly name: string;
  readonly links: ListedLink[];
  currentWindowId?: number;
}

interface DraftWindow {
  readonly paneIds: number[];
  readonly sessionIds: number[];
  activePaneId?: number;
}

/**
 * A listing report, or undefined when it is unreadable: a record of an
 * unknown kind, short of fields or out of place, or a session with no current
 * window or a window with no active pane, which tmux never has.
 */
// [LAW:parse-dont-validate] A Listing is whole: every session has its current
//   window and every window its active pane.
export function readListing(value: string): Listing | undefined {
  const fields = value.split("\t");
  if (fields.pop() !== "") return undefined;
  const sessions = new Map<number, DraftSession>();
  const windows = new Map<number, DraftWindow>();
  const panes = new Map<number, number>();
  // The session and window the records that follow belong to.
  let session:
    | { readonly id: number; readonly draft: DraftSession }
    | undefined;
  let window: { readonly id: number; readonly draft: DraftWindow } | undefined;
  for (let i = 0; i < fields.length; ) {
    const kind = fields[i];
    const width = WIDTH.get(kind);
    if (width === undefined || i + width >= fields.length) return undefined;
    const f = fields.slice(i + 1, i + 1 + width);
    i += 1 + width;
    const id = parseUint(f[0]);
    if (id === undefined) return undefined;
    if (kind === "S") {
      session = { id, draft: { name: readText(f[1]), links: [] } };
      sessions.set(id, session.draft);
    } else if (kind === "W") {
      const index = parseUint(f[1]);
      const active = readFlag(f[2]);
      if (
        index === undefined ||
        active === undefined ||
        session === undefined
      ) {
        return undefined;
      }
      session.draft.links.push({ index, windowId: id });
      if (active) session.draft.currentWindowId = id;
      const draft = windows.get(id) ?? { paneIds: [], sessionIds: [] };
      draft.sessionIds.push(session.id);
      windows.set(id, draft);
      window = { id, draft };
    } else {
      const active = readFlag(f[1]);
      if (active === undefined || window === undefined) return undefined;
      // A window linked to several sessions lists its panes in each.
      if (panes.has(id)) continue;
      panes.set(id, window.id);
      window.draft.paneIds.push(id);
      if (active) window.draft.activePaneId = id;
    }
  }
  return whole(sessions, windows, panes);
}

function whole(
  drafts: ReadonlyMap<number, DraftSession>,
  draftWindows: ReadonlyMap<number, DraftWindow>,
  panes: ReadonlyMap<number, number>,
): Listing | undefined {
  const sessions = new Map<number, ListedSession>();
  for (const [id, { name, links, currentWindowId }] of drafts) {
    if (currentWindowId === undefined) return undefined;
    sessions.set(id, { name, links, currentWindowId });
  }
  const windows = new Map<number, ListedWindow>();
  for (const [id, { paneIds, sessionIds, activePaneId }] of draftWindows) {
    if (activePaneId === undefined) return undefined;
    windows.set(id, { paneIds, activePaneId, sessionIds });
  }
  return { sessions, windows, panes };
}

/** The listing feed: every session, window and pane, keyed as id 0. */
export const LISTING: FeedSpec<Listing> = {
  stem: "listing",
  format: () => LISTING_FORMAT,
  equals: compareStructural,
  read: (value) => {
    const listing = readListing(value);
    return listing && new Map([[0, listing]]);
  },
};

// ---------------------------------------------------------------------------
// The clients: every client with a session, keyed by pid.
// ---------------------------------------------------------------------------

interface ListedClientBase {
  readonly name: string;
  readonly pid: number;
  /** Its terminal's path, empty when it has none. */
  readonly tty: string;
  readonly flags: readonly string[];
  readonly sessionId: number;
}

/**
 * A client as listed, in its own session. tmux reports the height only of a
 * client whose terminal it started, so only a client on a terminal is
 * listed with its size.
 */
export type ListedClient =
  | (ListedClientBase & { readonly kind: "control" })
  | (ListedClientBase & {
      readonly kind: "terminal";
      readonly width: number;
      readonly height: number;
      /** Where its view of its window starts, when the window is larger. */
      readonly offsetX: number;
      readonly offsetY: number;
    });

const CLIENT_FIELDS = [
  freeText("client_name"),
  freeText("client_tty"),
  "#{client_flags}",
  sigilFree("session_id"),
  "#{client_width}",
  "#{client_height}",
  "#{window_offset_x}",
  "#{window_offset_y}",
];

function readClient(
  pid: number,
  f: readonly string[],
): ListedClient | undefined {
  const flags = f[2] === "" ? [] : f[2].split(",");
  const sessionId = parseUint(f[3]);
  if (sessionId === undefined) return undefined;
  const base = {
    name: readText(f[0]),
    pid,
    tty: readText(f[1]),
    flags,
    sessionId,
  };
  if (flags.includes("control-mode")) return { kind: "control", ...base };
  const width = parseUint(f[4]);
  const height = parseUint(f[5]);
  const offsetX = readOffset(f[6]);
  const offsetY = readOffset(f[7]);
  if (
    width === undefined ||
    height === undefined ||
    offsetX === undefined ||
    offsetY === undefined
  ) {
    return undefined;
  }
  return { kind: "terminal", ...base, width, height, offsetX, offsetY };
}

/** The clients feed: every client with a session, by pid, keyed as id 0. */
export const CLIENTS: FeedSpec<ReadonlyMap<number, ListedClient>> = {
  stem: "clients",
  format: () => inClientSession(record("#{client_pid}", CLIENT_FIELDS)),
  equals: compareStructural,
  read: (value) => {
    const clients = readRecords(value, CLIENT_FIELDS.length, (f) => f);
    if (clients === undefined) return undefined;
    const listed = new Map<number, ListedClient>();
    for (const [pid, f] of clients) {
      const client = readClient(pid, f);
      if (client === undefined) return undefined;
      listed.set(pid, client);
    }
    return new Map([[0, listed]]);
  },
};

// ---------------------------------------------------------------------------
// Field groups: one family of facts per feed, read for the ids observed.
// ---------------------------------------------------------------------------

/** The kind of entity a field group reads, which picks its loop. */
export type Owner = "session" | "window" | "pane" | "client";

const RECORDS: Readonly<
  Record<Owner, (ids: readonly number[], fields: readonly string[]) => string>
> = {
  session: sessionRecords,
  window: windowRecords,
  pane: paneRecords,
  client: clientRecords,
};

/** One family of facts, read from tmux format variables of one owner. */
export interface FieldGroup<V> {
  readonly stem: string;
  readonly owner: Owner;
  readonly fields: readonly string[];
  readonly read: (fields: readonly string[]) => V | undefined;
}

/**
 * The feed spec for a field group. A report carries every id the generation
 * reads, so a value equal to the one held is kept, and only the ids that
 * changed re-run what observes them.
 */
// [LAW:one-type-per-behavior] A field group is data; every one reads the same
//   way.
export function fieldSpec<V>(group: FieldGroup<V>): FeedSpec<V> {
  return {
    stem: group.stem,
    format: (ids) => RECORDS[group.owner](ids, group.fields),
    read: (value) => readRecords(value, group.fields.length, group.read),
    equals: compareStructural,
  };
}

/** A pane's place and size in its window, in cells. */
export interface PaneGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A pane's cursor, in cells from the pane's top left. */
export interface Cursor {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

/**
 * How a pane's process ended: its exit status, or the signal that ended it,
 * by tmux's name for it (`kill`, `term`, …), a number where tmux has none.
 */
export type PaneExit =
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "signal"; readonly signal: string };

/** Whether a pane's process runs, and how it ended when it does not. */
export type PaneProcessState =
  | { readonly state: "running" }
  | { readonly state: "dead"; readonly exit: PaneExit | undefined };

/** A window's size in cells, and whether a pane is zoomed. */
export interface WindowSize {
  readonly width: number;
  readonly height: number;
  readonly zoomed: boolean;
}

/** The status lines a session's clients show, and where. */
export interface StatusLines {
  readonly lines: number;
  readonly top: boolean;
}

function uints<K extends string>(
  keys: readonly K[],
  fields: readonly string[],
): Record<K, number> | undefined {
  const values = {} as Record<K, number>;
  for (const [i, key] of keys.entries()) {
    const value = parseUint(fields[i]);
    if (value === undefined) return undefined;
    values[key] = value;
  }
  return values;
}

function readExit(status: string, signal: string): PaneExit | undefined {
  const s = parseUint(status);
  if (s !== undefined) return { kind: "status", status: s };
  return signal === "" ? undefined : { kind: "signal", signal };
}

// `status` is `on`, `off` or a line count from 2 to 5.
function readStatusLines(
  status: string,
  position: string,
): StatusLines | undefined {
  const lines = status === "on" ? 1 : status === "off" ? 0 : parseUint(status);
  const top =
    position === "top" ? true : position === "bottom" ? false : undefined;
  return lines === undefined || top === undefined ? undefined : { lines, top };
}

export const PANE_GEOMETRY: FieldGroup<PaneGeometry> = {
  stem: "geometry",
  owner: "pane",
  fields: ["#{pane_left}", "#{pane_top}", "#{pane_width}", "#{pane_height}"],
  read: (f) => uints(["x", "y", "width", "height"], f),
};

export const CURSOR: FieldGroup<Cursor> = {
  stem: "cursor",
  owner: "pane",
  fields: ["#{cursor_x}", "#{cursor_y}", "#{cursor_flag}"],
  read: (f) => {
    const at = uints(["x", "y"], f);
    const visible = readFlag(f[2]);
    return at && visible !== undefined ? { ...at, visible } : undefined;
  },
};

export const PROCESS: FieldGroup<PaneProcessState> = {
  stem: "process",
  owner: "pane",
  fields: ["#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}"],
  read: (f) => {
    const dead = readFlag(f[0]);
    if (dead === undefined) return undefined;
    return dead
      ? { state: "dead", exit: readExit(f[1], f[2]) }
      : { state: "running" };
  },
};

function textGroup(
  stem: string,
  owner: Owner,
  name: string,
): FieldGroup<string> {
  return { stem, owner, fields: [freeText(name)], read: (f) => readText(f[0]) };
}

export const TITLE = textGroup("title", "pane", "pane_title");
export const COMMAND = textGroup("command", "pane", "pane_current_command");
export const PATH = textGroup("path", "pane", "pane_current_path");
export const TTY = textGroup("tty", "pane", "pane_tty");
export const WINDOW_NAME = textGroup("window-name", "window", "window_name");

/** A pane's pid, or null when it has no process. */
export const PID: FieldGroup<number | null> = {
  stem: "pid",
  owner: "pane",
  fields: ["#{pane_pid}"],
  read: (f) => (f[0] === "" ? null : parseUint(f[0])),
};

/** The mode a pane is in (`copy-mode`, `tree-mode`, …), or null for none. */
export const MODE: FieldGroup<string | null> = {
  stem: "mode",
  owner: "pane",
  fields: ["#{pane_mode}"],
  read: (f) => (f[0] === "" ? null : readText(f[0])),
};

export const WINDOW_SIZE: FieldGroup<WindowSize> = {
  stem: "window-size",
  owner: "window",
  fields: ["#{window_width}", "#{window_height}", "#{window_zoomed_flag}"],
  read: (f) => {
    const size = uints(["width", "height"], f);
    const zoomed = readFlag(f[2]);
    return size && zoomed !== undefined ? { ...size, zoomed } : undefined;
  },
};

export const STATUS_LINES: FieldGroup<StatusLines> = {
  stem: "status",
  owner: "session",
  fields: ["#{status}", "#{status-position}"],
  read: (f) => readStatusLines(f[0], f[1]),
};

/** When the client last had input from its terminal, in seconds. */
export const ACTIVITY: FieldGroup<number> = {
  stem: "activity",
  owner: "client",
  fields: ["#{client_activity}"],
  read: (f) => parseUint(f[0]),
};

/** `#{name}` as text, for one owner. */
export function variableGroup(
  owner: Owner,
  name: VariableName,
): FieldGroup<string> {
  return textGroup(`variable-${owner}-${name}`, owner, name);
}

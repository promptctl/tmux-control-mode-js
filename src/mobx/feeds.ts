// src/mobx/feeds.ts
// What each feed reads: the server's listing, its clients, and one field
// group per family of facts, each a format and a reader.

import { compareStructural } from "mobx";
import { readFlag } from "../protocol/flag.js";
import { readFreeText } from "../protocol/free-text.js";
import {
  readPaneProcess,
  type PaneProcessStatus,
} from "../protocol/pane-process.js";
import { recordFields, recordFormat } from "../protocol/record.js";
import type { PaneGeometry } from "../protocol/types.js";
import { parseUint } from "../protocol/uint.js";
import { Feed, type FeedHub, type FeedSpec } from "./feed.js";
import {
  clientRecords,
  freeText,
  inClientSession,
  PANE_ID,
  paneRecords,
  readRecords,
  SESSION_ID,
  sessionRecords,
  sigilFree,
  WINDOW_ID,
  windowRecords,
} from "./records.js";
import { parseVariableName, type VariableName } from "./variable.js";

const name = parseVariableName;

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
  /**
   * The window tmux has current. A notification moves it before the next
   * report, so it can name a window that report is the first to list.
   */
  readonly currentWindowId: number;
}

export interface ListedWindow {
  readonly paneIds: readonly number[];
  /**
   * The pane tmux has active. A notification moves it before the next
   * report, so it can name a pane that report is the first to list.
   */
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
// [LAW:one-source-of-truth] A kind's fields, and so its width, are one entry.
const KINDS = {
  S: [sigilFree(SESSION_ID), freeText(name("session_name"))],
  W: [sigilFree(WINDOW_ID), "#{window_index}", "#{window_active}"],
  P: [sigilFree(PANE_ID), "#{pane_active}"],
} as const;

type Kind = keyof typeof KINDS;

const kindRecord = (kind: Kind): string => recordFormat([kind, ...KINDS[kind]]);

const LISTING_FORMAT = `#{S:${kindRecord("S")}#{W:${kindRecord("W")}#{P:${kindRecord("P")}}}}`;

function isKind(field: string): field is Kind {
  return Object.hasOwn(KINDS, field);
}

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
// [LAW:parse-dont-validate] A Listing is whole: every session names its
//   current window and every window its active pane.
export function readListing(value: string): Listing | undefined {
  const fields = recordFields(value);
  if (fields === undefined) return undefined;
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
    if (!isKind(kind) || i + KINDS[kind].length >= fields.length) {
      return undefined;
    }
    const f = fields.slice(i + 1, i + 1 + KINDS[kind].length);
    i += 1 + KINDS[kind].length;
    const id = parseUint(f[0]);
    if (id === undefined) return undefined;
    switch (kind) {
      case "S": {
        const sessionName = readFreeText(f[1]);
        if (sessionName === undefined) return undefined;
        session = { id, draft: { name: sessionName, links: [] } };
        sessions.set(id, session.draft);
        break;
      }
      case "W": {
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
        break;
      }
      case "P": {
        const active = readFlag(f[1]);
        if (active === undefined || window === undefined) return undefined;
        // A window linked to several sessions lists its panes in each.
        if (panes.has(id)) break;
        panes.set(id, window.id);
        window.draft.paneIds.push(id);
        if (active) window.draft.activePaneId = id;
        break;
      }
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

/** The listing feed: every session, window and pane, as its one id `0`. */
export const LISTING: FeedSpec<Listing, 0> = {
  stem: "listing",
  format: () => LISTING_FORMAT,
  equals: compareStructural,
  read: (value) => {
    const listing = readListing(value);
    return listing && new Map([[0, listing] as const]);
  },
};

/** A session's current window, once the listing holds it. */
export interface CurrentWindow {
  readonly id: number;
  readonly listed: ListedWindow;
}

// [LAW:one-source-of-truth] The one resolver of a session's current window,
//   for the session and for each client in it.
export function currentWindow(
  listing: Listing | undefined,
  sessionId: number,
): CurrentWindow | undefined {
  const session = listing?.sessions.get(sessionId);
  const listed = session && listing?.windows.get(session.currentWindowId);
  return session && listed && { id: session.currentWindowId, listed };
}

// ---------------------------------------------------------------------------
// The clients: every client with a session, keyed by its identity.
// ---------------------------------------------------------------------------

interface ListedClientBase {
  readonly name: string;
  readonly pid: number;
  /** Its terminal's path, null when it has none. */
  readonly tty: string | null;
  readonly flags: readonly string[];
  readonly sessionId: number;
}

/** What a client on a terminal shows of its session's current window. */
export interface ListedView {
  /** The window the view is of. */
  readonly windowId: number;
  readonly width: number;
  readonly height: number;
  /** Where the view starts in the window, when the window is larger. */
  readonly offsetX: number;
  readonly offsetY: number;
}

/** A client as listed, in its own session. */
export type ListedClient =
  | (ListedClientBase & { readonly kind: "control" })
  | (ListedClientBase & {
      readonly kind: "terminal";
      readonly focused: boolean;
      /**
       * Null while tmux has not started its terminal, or has stopped it
       * (a suspended client): it shows nothing then.
       */
      readonly view: ListedView | null;
    });

/** A client's identity: one pid and name, of one kind. */
// [LAW:one-source-of-truth] The clients report, every entity, memo and prune
//   key a client so.
export function clientKey(
  client: Pick<ListedClient, "kind" | "pid" | "name">,
): string {
  return `${client.kind} ${client.pid} ${client.name}`;
}

const CLIENT_FIELDS = [
  freeText(name("client_name")),
  freeText(name("client_tty")),
  "#{client_flags}",
  sigilFree(SESSION_ID),
  sigilFree(WINDOW_ID),
  "#{client_width}",
  "#{client_height}",
  "#{window_offset_x}",
  "#{window_offset_y}",
];

/**
 * A view's offset into its window. tmux writes none when the window fits
 * the client (`format_cb_window_offset_x` and `_y` give nothing when
 * `tty_window_offset` says the client sees all of it), which is offset 0.
 */
function readOffset(field: string): number | undefined {
  return field === "" ? 0 : parseUint(field);
}

// tmux writes a client's height only while its terminal is started
// (`format_cb_client_height` reads it under TTY_STARTED, which
// `tty_stop_tty` clears), so an empty height is a client showing nothing.
function readView(
  windowId: string,
  width: string,
  height: string,
  offsetX: string,
  offsetY: string,
): ListedView | null | undefined {
  if (height === "") return null;
  const view = {
    windowId: parseUint(windowId),
    width: parseUint(width),
    height: parseUint(height),
    offsetX: readOffset(offsetX),
    offsetY: readOffset(offsetY),
  };
  return view.windowId === undefined ||
    view.width === undefined ||
    view.height === undefined ||
    view.offsetX === undefined ||
    view.offsetY === undefined
    ? undefined
    : {
        windowId: view.windowId,
        width: view.width,
        height: view.height,
        offsetX: view.offsetX,
        offsetY: view.offsetY,
      };
}

function readClient(
  f: readonly string[],
  pid: number,
): ListedClient | undefined {
  const clientName = readFreeText(f[0]);
  const tty = readFreeText(f[1]);
  const flags = f[2] === "" ? [] : f[2].split(",");
  const sessionId = parseUint(f[3]);
  if (
    clientName === undefined ||
    tty === undefined ||
    sessionId === undefined
  ) {
    return undefined;
  }
  const base = {
    name: clientName,
    pid,
    tty: tty === "" ? null : tty,
    flags,
    sessionId,
  };
  // [LAW:parse-dont-validate] The flags are read once, into the kind and
  //   the focus every reader then takes.
  if (flags.includes("control-mode")) return { kind: "control", ...base };
  const view = readView(f[4], f[5], f[6], f[7], f[8]);
  return view === undefined
    ? undefined
    : { kind: "terminal", ...base, focused: flags.includes("focused"), view };
}

/** Every client with a session, each by its `clientKey`. */
export type ListedClients = ReadonlyMap<string, ListedClient>;

/** The clients feed: every client with a session, as its one id `0`. */
export const CLIENTS: FeedSpec<ListedClients, 0> = {
  stem: "clients",
  format: () =>
    inClientSession(recordFormat(["#{client_pid}", ...CLIENT_FIELDS])),
  equals: compareStructural,
  read: (value) => {
    const listed = readRecords(value, CLIENT_FIELDS.length, readClient);
    const byKey: ListedClients | undefined =
      listed &&
      new Map(
        [...listed.values()].map((client) => [clientKey(client), client]),
      );
    return byKey && new Map([[0, byKey] as const]);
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
  /** One record's fields as the value of `id`, its owner. */
  readonly read: (fields: readonly string[], id: number) => V | undefined;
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

/** A pane's process, and how it ended, null while tmux has no status for it. */
export interface ProcessReport {
  readonly status: PaneProcessStatus;
  readonly exit: PaneExit | null;
}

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

// tmux writes the status of a process that exited and the signal of one a
// signal ended, once it has reaped it; before then, and for a pane whose
// process runs, neither.
function readExit(status: string, signal: string): PaneExit | null | undefined {
  if (signal !== "") {
    return status === "" ? { kind: "signal", signal } : undefined;
  }
  if (status === "") return null;
  const code = parseUint(status);
  return code === undefined ? undefined : { kind: "status", status: code };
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
  read: (f, paneId) => {
    const geometry = uints(["x", "y", "width", "height"], f);
    return geometry && { paneId, ...geometry };
  },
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

export const PROCESS: FieldGroup<ProcessReport> = {
  stem: "process",
  owner: "pane",
  fields: [
    "#{pane_dead}",
    "#{pane_pid}",
    "#{pane_dead_status}",
    "#{pane_dead_signal}",
  ],
  read: (f) => {
    const status = readPaneProcess(f[0], f[1]);
    const exit = readExit(f[2], f[3]);
    return status && exit !== undefined ? { status, exit } : undefined;
  },
};

function textGroup(
  stem: string,
  owner: Owner,
  variable: VariableName,
): FieldGroup<string> {
  return {
    stem,
    owner,
    fields: [freeText(variable)],
    read: (f) => readFreeText(f[0]),
  };
}

// A variable tmux leaves empty where the entity has none.
function optionalTextGroup(
  stem: string,
  owner: Owner,
  variable: VariableName,
): FieldGroup<string | null> {
  return {
    stem,
    owner,
    fields: [freeText(variable)],
    read: (f) => (f[0] === "" ? null : readFreeText(f[0])),
  };
}

export const TITLE = textGroup("title", "pane", name("pane_title"));
export const COMMAND = textGroup(
  "command",
  "pane",
  name("pane_current_command"),
);
/** A pane's working directory, null when tmux cannot read it. */
export const PATH = optionalTextGroup(
  "path",
  "pane",
  name("pane_current_path"),
);
export const TTY = optionalTextGroup("tty", "pane", name("pane_tty"));
/** The mode a pane is in (`copy-mode`, `tree-mode`, …), null for none. */
export const MODE = optionalTextGroup("mode", "pane", name("pane_mode"));
export const WINDOW_NAME = textGroup(
  "window-name",
  "window",
  name("window_name"),
);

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
  variable: VariableName,
): FieldGroup<string> {
  return textGroup(`variable-${owner}-${variable}`, owner, variable);
}

/** A feed for every field group the model reads. */
// [LAW:one-source-of-truth] Every field group the model reads is one entry
//   here, and the type entities read each through is inferred from it.
export function fieldFeeds(hub: FeedHub) {
  const feed = <V>(group: FieldGroup<V>): Feed<V> =>
    new Feed(fieldSpec(group), hub);
  return {
    geometry: feed(PANE_GEOMETRY),
    cursor: feed(CURSOR),
    process: feed(PROCESS),
    title: feed(TITLE),
    command: feed(COMMAND),
    path: feed(PATH),
    tty: feed(TTY),
    mode: feed(MODE),
    windowName: feed(WINDOW_NAME),
    windowSize: feed(WINDOW_SIZE),
    status: feed(STATUS_LINES),
    activity: feed(ACTIVITY),
  } as const;
}

/** The feed of every field group. */
export type Fields = ReturnType<typeof fieldFeeds>;

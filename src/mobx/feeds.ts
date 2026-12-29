// src/mobx/feeds.ts
// What each feed reads: the server's listing, its clients, and one field
// group per family of facts, each a format and a reader.

import { compareStructural } from "mobx";
import { windowLayoutFields } from "../protocol/layout.js";
import { paneNumber } from "../window-terminal/ids.js";
import {
  layoutPanes,
  type LaidOut,
  type PaneRect,
} from "../window-terminal/engine/window-model.js";
import { readFlag } from "../protocol/flag.js";
import { readFreeText } from "../protocol/free-text.js";
import {
  readProcessReport,
  PROCESS_FIELDS,
  type ProcessReport,
} from "../protocol/pane-process.js";
import { numericId, listingFormat, listingRows } from "../protocol/listing.js";
import { recordFields } from "../protocol/record.js";
import { parseResourceId } from "../protocol/targets.js";
import type { PaneGeometry } from "../protocol/types.js";
import { parseUint } from "../protocol/uint.js";
import {
  Feed,
  type FeedHub,
  type FeedSpec,
  type SampleChange,
} from "./feed.js";
import {
  everyRecord,
  freeText,
  readRecords,
  records,
  type Owner,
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

// [LAW:types-are-the-program] A session change can introduce a session
// before tmux has reported any of its links or which one is current.
export type ListedSession =
  | {
      readonly name: string;
      readonly links: readonly ListedLink[];
      /** A switch can name a window before its link is listed. */
      readonly currentWindowId: number;
    }
  | {
      readonly name: string | undefined;
      readonly links: undefined;
      readonly currentWindowId: number | undefined;
    };

export interface ListedWindow {
  /** A focus notice can precede the first list of links and pane positions. */
  readonly paneIds?: readonly number[];
  /** A switch can name a pane before its membership is listed. */
  readonly activePaneId?: number;
  readonly sessionIds?: readonly number[];
  /** A link change names the window before tmux reports its slots. */
  readonly linksUnverified?: true;
}

/** The server's sessions, windows and panes, in tmux's order. */
export interface Listing {
  /** A sample can prove an empty collection. A notice supplies named members. */
  readonly sampled: boolean;
  readonly sessions: ReadonlyMap<number, ListedSession>;
  readonly windows: ReadonlyMap<number, ListedWindow>;
  /** A pane can leave its old layout before tmux reports its destination. */
  readonly panes: ReadonlyMap<number, number | undefined>;
}

export const UNSAMPLED_LISTING: Listing = {
  sampled: false,
  sessions: new Map(),
  windows: new Map(),
  panes: new Map(),
};

const LISTING_FORMAT = listingFormat();

export function readListing(value: string): Listing | undefined {
  const fields = recordFields(value);
  const rows = fields && listingRows(fields);
  if (!rows) return undefined;
  const sessions = new Map<number, ListedSession>();
  const windows = new Map<
    number,
    Omit<ListedWindow, "sessionIds"> & { sessionIds: number[] }
  >();
  const panes = new Map<number, number>();
  for (const session of rows) {
    const [current, ...others] = session.windows.filter((w) => w.active);
    if (!current || others.length) return undefined;
    const links = session.windows.map(({ id, index }) => ({
      index,
      windowId: id,
    }));
    sessions.set(session.id, {
      name: session.name,
      links,
      currentWindowId: current.id,
    });
    for (const window of session.windows) {
      const [active, ...extra] = window.panes.filter((p) => p.active);
      if (!active || extra.length) return undefined;
      const paneIds = window.panes.map((p) => p.id);
      const prior = windows.get(window.id);
      if (prior) {
        // [LAW:parse-dont-validate] A second link cannot borrow missing
        // or contradictory pane membership from the first.
        if (
          active.id !== prior.activePaneId ||
          !compareStructural(prior.paneIds, paneIds)
        )
          return undefined;
        if (!prior.sessionIds.includes(session.id))
          prior.sessionIds.push(session.id);
        continue;
      }
      windows.set(window.id, {
        paneIds,
        activePaneId: active.id,
        sessionIds: [session.id],
      });
      for (const id of paneIds) {
        if (panes.has(id)) return undefined;
        panes.set(id, window.id);
      }
    }
  }
  return { sampled: true, sessions, windows, panes };
}

export const LISTING: FeedSpec<Listing, 0> = {
  stem: "listing",
  format: () => LISTING_FORMAT,
  equals: compareStructural,
  // [LAW:one-source-of-truth] The ordered lists describe membership. A
  // notice can identify the active child without telling us its position.
  complete: ({ sampled, sessions, windows, panes }) => {
    if (!sampled) return false;
    for (const { links, currentWindowId } of sessions.values()) {
      if (!links?.some(({ windowId }) => windowId === currentWindowId))
        return false;
    }
    let placed = 0;
    for (const [id, { activePaneId, paneIds, linksUnverified }] of windows) {
      if (
        linksUnverified ||
        !paneIds ||
        activePaneId === undefined ||
        panes.get(activePaneId) !== id
      )
        return false;
      for (const pane of paneIds) {
        if (panes.get(pane) !== id) return false;
        placed++;
      }
    }
    return placed === panes.size;
  },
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

export function currentWindow(
  listing: Listing | undefined,
  sessionId: number,
): CurrentWindow | undefined {
  const id = listing?.sessions.get(sessionId)?.currentWindowId;
  if (id === undefined) return undefined;
  const listed = listing?.windows.get(id);
  return listed && { id, listed };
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
  /** A pane switch may move the offset while the viewed window stays known. */
  readonly window:
    | {
        readonly id: number;
        readonly offset:
          | { readonly offsetX: number; readonly offsetY: number }
          | undefined;
      }
    | undefined;
  readonly width: number;
  readonly height: number;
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
  numericId("session_id"),
  numericId("window_id"),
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
    windowId: parseResourceId(windowId),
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
        window: {
          id: view.windowId,
          offset: { offsetX: view.offsetX, offsetY: view.offsetY },
        },
        width: view.width,
        height: view.height,
      };
}

function readClient(
  f: readonly string[],
  pid: number,
): ListedClient | undefined {
  const clientName = readFreeText(f[0]);
  const tty = readFreeText(f[1]);
  const flags = f[2] === "" ? [] : f[2].split(",");
  const sessionId = parseResourceId(f[3]);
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
  format: () => everyRecord("client", CLIENT_FIELDS),
  equals: compareStructural,
  read: (value) => {
    const listed = readRecords(
      "client",
      value,
      CLIENT_FIELDS.length,
      readClient,
    );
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
    format: (ids) => records(group.owner, ids, group.fields),
    read: (value) =>
      readRecords(group.owner, value, group.fields.length, group.read),
    equals: compareStructural,
  };
}

/** A pane's cursor, in cells from the pane's top left. */
export interface Cursor {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export type { PaneExit, ProcessReport } from "../protocol/pane-process.js";

/** Tiled cells, including the panes hidden by a zoom. */
export interface WindowLayout {
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly zoomed: number | null;
  readonly cells: ReadonlyMap<number, PaneRect>;
}

// [LAW:one-source-of-truth] Notifications and format snapshots describe
// the same layout. A zoom can move between panes without changing flags.
export function windowLayout(
  laid: Extract<LaidOut, { kind: "laid-out" }>,
): WindowLayout {
  const cells = new Map(
    laid.panes.map(({ id, rect }) => [paneNumber(id), rect]),
  );
  const zoomed = laid.zoomed === null ? null : paneNumber(laid.zoomed);
  // Floating-only windows have no tiled extent. Formats supply their size.
  const visible =
    zoomed === null ? (cells.size ? laid.size : undefined) : cells.get(zoomed);
  return { width: visible?.cols, height: visible?.rows, zoomed, cells };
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
  fields: PROCESS_FIELDS,
  read: readProcessReport,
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

export const WINDOW_LAYOUT: FieldGroup<WindowLayout> = {
  stem: "layout",
  owner: "window",
  fields: [
    "#{window_layout}",
    // tmux would otherwise expand and transmit the same tree twice.
    "#{?window_zoomed_flag,#{window_visible_layout},}",
    "#{?window_zoomed_flag,Z,}",
    "#{window_width}",
    "#{window_height}",
  ],
  read: ([layout, visible, flags, width, height]) => {
    const laid = layoutPanes(
      windowLayoutFields(layout, visible || "0000,", flags),
    );
    if (laid.kind === "malformed") return undefined;
    const size = uints(["width", "height"], [width, height]);
    return size && { ...windowLayout(laid), ...size };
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
export function fieldFeeds(
  hub: FeedHub,
  onLayout: (changes: readonly SampleChange<WindowLayout>[]) => void,
) {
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
    layout: new Feed(
      { ...fieldSpec(WINDOW_LAYOUT), observedOnly: true },
      hub,
      onLayout,
    ),
    status: feed(STATUS_LINES),
    activity: feed(ACTIVITY),
  } as const;
}

/** The feed of every field group. */
export type Fields = ReturnType<typeof fieldFeeds>;

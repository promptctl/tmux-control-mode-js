import type { SubscriptionSurface, TmuxConnection } from "./client.js";
import { asError, successfulReply, TmuxReplyFormatError } from "./errors.js";
import { displayMessageFormat, type PaneLocation } from "./protocol/encoder.js";
import { readFlag } from "./protocol/flag.js";
import { escapeFreeTextField, readFreeText } from "./protocol/free-text.js";
import { listingFormat, listingRows, numericId } from "./protocol/listing.js";
import { recordFields, recordFormat } from "./protocol/record.js";
import { parseUint } from "./protocol/uint.js";
import { deliver } from "./deliver.js";
import {
  bindOrigin,
  originOf,
  selection,
  type FromWatcher,
  type PaneSelection,
} from "./pane-origin.js";
import { dimension } from "./pane-screen.js";
import {
  membershipChanges,
  watchReports,
  type FormatState,
  type Watch,
} from "./watch-format.js";

export interface PaneInfo {
  readonly id: number;
  readonly index: number;
  readonly active: boolean;
  readonly title: string;
  readonly width: number;
  readonly height: number;
}
export interface WindowInfo {
  readonly id: number;
  readonly index: number;
  readonly name: string;
  readonly active: boolean;
  readonly zoomed: boolean;
  readonly panes: PaneInfo[];
}
export interface SessionInfo {
  readonly id: number;
  readonly name: string;
  readonly attached: boolean;
  readonly windows: WindowInfo[];
}

/** Counts in the same report as this connection's current session ID. */
export interface ObservedSession extends SessionInfo {
  readonly clientCount: number;
  /** Excludes exactly the reporting tmux client, including on shared bridges. */
  readonly otherClientCount: number;
}

export type ServerState<S extends SessionInfo = SessionInfo> =
  | Extract<FormatState, { status: "waiting" | "error" }>
  | { readonly status: "loading" }
  | {
      readonly status: "current";
      readonly sessionId: number;
      readonly sessions: S[];
    };

export type ServerSnapshot<S extends SessionInfo = SessionInfo> = Extract<
  ServerState<S>,
  { status: "current" }
>;
export interface WatcherSnapshot
  extends ServerSnapshot<ObservedSession>, FromWatcher {}

// [LAW:one-source-of-truth] Both delivery paths require one complete record.
function snapshot(
  client: object,
  output: readonly string[],
): ServerSnapshot<ObservedSession> {
  const result = output.length === 1 ? tree(output[0]) : undefined;
  if (!result) throw new TmuxReplyFormatError(command, output);
  const origin = originOf(client);
  if (origin) {
    bindOrigin(result, origin);
    for (const session of result.sessions) {
      bindOrigin(session, origin);
      for (const window of session.windows) {
        bindOrigin(window, origin);
        for (const pane of window.panes) bindOrigin(pane, origin);
      }
    }
  }
  return result;
}

type Reader = Pick<TmuxConnection, "execute">;
export function readServer(
  client: Reader & FromWatcher,
): Promise<WatcherSnapshot>;
export function readServer(
  client: Reader,
): Promise<ServerSnapshot<ObservedSession>>;
export async function readServer(
  client: Reader,
): Promise<ServerSnapshot<ObservedSession>> {
  return snapshot(
    client,
    successfulReply(await client.execute(command)).output,
  );
}

// [LAW:single-enforcer] Callers may reorder or merge the arrays. A row
// copied from another tree cannot take on this watcher's identity.
function locate(
  tree: ServerSnapshot,
  session: SessionInfo,
  window: WindowInfo,
  pane: PaneInfo,
) {
  const origin = originOf(tree);
  if (origin && [session, window, pane].some((row) => originOf(row) !== origin))
    throw new TypeError("Pane records belong to a different watcher");
  const location = {
    sessionId: session.id,
    windowId: window.id,
    paneId: pane.id,
  };
  return selection(tree, location) ?? location;
}

/** The active location on the connection that supplied this snapshot. */
export function currentLocation(
  tree: WatcherSnapshot,
): PaneSelection | undefined;
export function currentLocation(tree: ServerSnapshot): PaneLocation | undefined;
export function currentLocation(
  tree: ServerSnapshot,
): PaneLocation | undefined {
  const session = tree.sessions.find((s) => s.id === tree.sessionId);
  const window = session?.windows.find((w) => w.active);
  const pane = window?.panes.find((p) => p.active);
  return session && window && pane
    ? locate(tree, session, window, pane)
    : undefined;
}

// [LAW:domain-language] A pane is one resource with one location per session link.
export function uniquePanes({ sessions }: ServerSnapshot): PaneInfo[] {
  const panes = new Map<number, PaneInfo>();
  for (const session of sessions)
    for (const window of session.windows)
      for (const pane of window.panes) panes.set(pane.id, pane);
  return [...panes.values()];
}

export function paneLocations(
  tree: WatcherSnapshot,
  paneId: number,
  windowIndex?: number,
): PaneSelection[];
export function paneLocations(
  tree: ServerSnapshot,
  paneId: number,
  windowIndex?: number,
): PaneLocation[];
export function paneLocations(
  tree: ServerSnapshot,
  paneId: number,
  windowIndex?: number,
): PaneLocation[] {
  const locations: PaneLocation[] = [];
  for (const session of tree.sessions)
    for (const window of session.windows) {
      if (windowIndex !== undefined && window.index !== windowIndex) continue;
      const pane = window.panes.find((p) => p.id === paneId);
      if (pane) locations.push(locate(tree, session, window, pane));
    }
  return locations;
}

const details = {
  S: ["#{session_attached}"],
  W: [escapeFreeTextField("#{window_name}"), "#{window_zoomed_flag}"],
  P: [
    "#{pane_index}",
    "#{pane_width}",
    "#{pane_height}",
    escapeFreeTextField("#{pane_title}"),
  ],
};
// The outer session belongs to this client. Inside S, session_id is the loop's.
// [LAW:no-silent-failure] A cut between two complete rows would otherwise
// be a valid smaller tree. The final field belongs to the outer format.
const format =
  recordFormat([numericId("session_id")]) +
  listingFormat(details) +
  recordFormat(["end"]);
const command = displayMessageFormat(format);

function tree(value: string): ServerSnapshot<ObservedSession> | undefined {
  const fields = recordFields(value);
  if (fields?.pop() !== "end") return undefined;
  const sessionId = parseUint(fields[0]);
  const rows = listingRows(fields.slice(1), details);
  if (sessionId === undefined || !rows?.some((s) => s.id === sessionId))
    return undefined;
  const sessions: ObservedSession[] = [];
  for (const session of rows) {
    const clientCount = parseUint(session.extra[0]);
    // [LAW:one-source-of-truth] The outer session in this report owns the reporting client.
    const self = Number(session.id === sessionId);
    if (clientCount === undefined || clientCount < self) return undefined;
    const windows: WindowInfo[] = [];
    for (const link of session.windows) {
      const name = readFreeText(link.extra[0]);
      const zoomed = readFlag(link.extra[1]);
      if (name === undefined || zoomed === undefined) return undefined;
      const panes: PaneInfo[] = [];
      for (const { id, active, extra } of link.panes) {
        const index = parseUint(extra[0]),
          width = dimension(extra[1]),
          height = dimension(extra[2]);
        const title = readFreeText(extra[3]);
        if (
          index === undefined ||
          width === undefined ||
          height === undefined ||
          title === undefined
        )
          return undefined;
        panes.push({ id, active, index, width, height, title });
      }
      if (!panes.some((p) => p.active)) return undefined;
      windows.push({
        id: link.id,
        index: link.index,
        name,
        active: link.active,
        zoomed,
        panes: panes.sort((a, b) => a.index - b.index),
      });
    }
    if (!windows.some((w) => w.active)) return undefined;
    sessions.push({
      id: session.id,
      name: session.name,
      attached: clientCount > 0,
      clientCount,
      otherClientCount: clientCount - self,
      windows: windows.sort((a, b) => a.index - b.index),
    });
  }
  return { status: "current", sessionId, sessions };
}

const changes = [
  ...membershipChanges,
  "session-renamed",
  "session-window-changed",
  "window-renamed",
  "window-pane-changed",
  "unlinked-window-renamed",
] as const;

type Report<C> =
  | Exclude<ServerState<ObservedSession>, ServerSnapshot>
  | (C extends FromWatcher ? WatcherSnapshot : ServerSnapshot<ObservedSession>);

/** Follow a complete server tree over the caller's connection, without owning it. */
export function watchServer<C extends TmuxConnection & SubscriptionSurface>(
  client: C,
  observe: (state: Report<C>) => void,
): Watch {
  let revision = 0;
  const listener = (state: ServerState<ObservedSession>) =>
    deliver([observe], state as Report<C>);

  // [LAW:no-ambient-temporal-coupling] Every report, disconnect or
  // invalidation retires the preceding seed, including a late failure.
  async function seed(start: number) {
    let result: ServerSnapshot<ObservedSession>;
    try {
      result = await readServer(client);
    } catch (error) {
      if (start === revision)
        listener({ status: "error", error: asError(error) });
      return;
    }
    if (start === revision) listener(result);
  }

  const watch = watchReports(
    client,
    "",
    format,
    (state) => {
      revision++;
      switch (state.status) {
        case "ready":
          void seed(revision);
          break;
        case "value":
          try {
            listener(snapshot(client, [state.report.value]));
          } catch (error) {
            listener({ status: "error", error: asError(error) });
          }
          break;
        case "error":
          listener({ status: "error", error: asError(state.cause) });
          break;
        default:
          listener(state);
      }
    },
    changes,
  );
  return {
    dispose() {
      revision++;
      return watch.dispose();
    },
  };
}

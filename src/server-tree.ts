import type { SubscriptionSurface, TmuxConnection } from "./client.js";
import type { TmuxEventMap } from "./emitter.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import { windowLayoutFields } from "./protocol/layout.js";
import { paneNumber, windowIdOf } from "./protocol/targets.js";
import { layoutPanes, type PaneRect, type LaidOut } from "./window-layout.js";
import { asError, successfulReply, TmuxReplyFormatError } from "./errors.js";
import { displayMessageFormat, type PaneLocation } from "./protocol/encoder.js";
import { readFlag } from "./protocol/flag.js";
import { escapeFreeTextField, readFreeText } from "./protocol/free-text.js";
import { listingFormat, listingRows, numericId } from "./protocol/listing.js";
import { recordFields, recordFormat } from "./protocol/record.js";
import { parseUint } from "./protocol/uint.js";
import { deliver, type Listener } from "./deliver.js";
import { DeliveryQueue } from "./delivery-queue.js";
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
  type ReportWatch,
  type Watch,
} from "./watch-format.js";

export interface PaneInfo {
  readonly id: number;
  readonly index: number;
  readonly active: boolean;
  readonly title: string;
  /** Present in tmux's tiled layout, even when hidden by a zoom. */
  readonly tiled?: boolean;
  /** Tiled cell in the window. Hidden and floating panes have no visible cell. */
  readonly visibleBounds?: PaneRect;
  /** Usable terminal dimensions, unknown until sampled after a layout change. */
  readonly width: number | undefined;
  readonly height: number | undefined;
  /** A failed size read leaves the reported layout available. */
  readonly sizeError?: Error;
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

/** Counts include this connection's reported switches. Other clients'
 * attachments are sampled by the tree subscription. */
export interface ObservedSession extends SessionInfo {
  readonly clientCount: number;
  /** Excludes exactly the reporting tmux client, including on shared bridges. */
  readonly otherClientCount: number;
}

interface Listing<S> {
  readonly sessionId: number;
  readonly sessions: S[];
}

export type ServerState<S extends SessionInfo = SessionInfo> =
  | Extract<FormatState, { status: "waiting" | "error" }>
  | { readonly status: "loading" }
  /** Known rows still receive updates. The attached session may lack a row. */
  | (Listing<S> & {
      readonly status: "refreshing";
      /** Last membership failure, retained until a complete listing arrives. */
      readonly error?: Error;
    })
  | (Listing<S> & { readonly status: "current" });

export type ServerSnapshot<S extends SessionInfo = SessionInfo> = Extract<
  ServerState<S>,
  { status: "current" }
>;
export interface WatcherSnapshot
  extends ServerSnapshot<ObservedSession>, FromWatcher {}

type Tree = ServerSnapshot<ObservedSession>;
type View = Extract<ServerState<ObservedSession>, Listing<ObservedSession>>;

// [LAW:one-source-of-truth] Both delivery paths require one complete record.
function snapshot(output: readonly string[]): Tree {
  const result = output.length === 1 ? tree(output[0]) : undefined;
  if (!result) throw new TmuxReplyFormatError(command, output);
  return result;
}

// [LAW:single-enforcer] Each observer can reorder and splice its own rows.
// Only the private tree is shared. Never rebind a caller's foreign row.
function issued<T extends View>(client: object, result: T): T {
  const origin = result.status === "current" ? originOf(client) : undefined;
  const issue = <T extends object>(row: T) =>
    origin ? bindOrigin(row, origin) : row;
  const pane = (p: PaneInfo) =>
    issue({ ...p, visibleBounds: p.visibleBounds && { ...p.visibleBounds } });
  const link = (w: WindowInfo) => issue({ ...w, panes: w.panes.map(pane) });
  const session = (s: ObservedSession) =>
    issue({ ...s, windows: s.windows.map(link) });
  return issue({ ...result, sessions: result.sessions.map(session) });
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
  return issued(client, await sample(client));
}

async function sample(client: Reader) {
  return snapshot(successfulReply(await client.execute(command)).output);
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
  return paneLinks(tree, paneId, windowIndex).map(({ session, window, pane }) =>
    locate(tree, session, window, pane),
  );
}

// [LAW:single-enforcer] Selection and coverage verify the same link.
export function paneLinks(
  tree: ServerSnapshot,
  paneId: number,
  windowIndex?: number,
) {
  const links: { session: SessionInfo; window: WindowInfo; pane: PaneInfo }[] =
    [];
  for (const session of tree.sessions)
    for (const window of session.windows) {
      if (windowIndex !== undefined && window.index !== windowIndex) continue;
      const pane = window.panes.find((p) => p.id === paneId);
      if (pane) links.push({ session, window, pane });
    }
  return links;
}

const details = {
  S: ["#{session_attached}"],
  W: [
    escapeFreeTextField("#{window_name}"),
    "#{window_zoomed_flag}",
    "#{window_layout}",
    "#{?window_zoomed_flag,#{window_visible_layout},}",
  ],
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

// [LAW:one-source-of-truth] The layout lists tiled panes, including those
// hidden by a zoom. It never measures the usable terminal inside a cell.
function visibleCells(layout: Extract<LaidOut, { kind: "laid-out" }>) {
  return new Map(
    layout.panes.map(({ id, rect }) => [
      paneNumber(id),
      layout.zoomed === null || layout.zoomed === id ? rect : undefined,
    ]),
  );
}

function tree(value: string): Tree | undefined {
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
      const layout = layoutPanes(
        windowLayoutFields(
          link.extra[2],
          link.extra[3] || "0000,",
          zoomed ? "Z" : "",
        ),
      );
      if (layout.kind === "malformed") return undefined;
      const cells = visibleCells(layout);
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
        panes.push({
          id,
          active,
          index,
          width,
          height,
          title,
          tiled: cells.has(id),
          visibleBounds: cells.get(id),
        });
      }
      if (panes.filter((p) => p.active).length !== 1) return undefined;
      windows.push({
        id: link.id,
        index: link.index,
        name,
        active: link.active,
        zoomed,
        panes: panes.sort((a, b) => a.index - b.index),
      });
    }
    if (windows.filter((w) => w.active).length !== 1) return undefined;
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

type Change = TmuxEventMap[(typeof changes)[number]];
type Connection = TmuxConnection & SubscriptionSurface;

// [LAW:domain-language] A window can have several links. Publish all of
// them together or wait for a listing if the report names an unknown row.
function editWindow(
  tree: View,
  id: number,
  edit: (window: WindowInfo) => WindowInfo | undefined,
): View | undefined {
  let found = false,
    changed = false;
  const sessions: ObservedSession[] = [];
  for (const session of tree.sessions) {
    const windows: WindowInfo[] = [];
    for (const window of session.windows) {
      if (window.id !== id) {
        windows.push(window);
        continue;
      }
      found = true;
      const next = edit(window);
      if (!next) return undefined;
      changed ||= next !== window;
      windows.push(next);
    }
    sessions.push({ ...session, windows });
  }
  return changed ? { ...tree, sessions } : found ? tree : undefined;
}

function sameCell(a?: PaneRect, b?: PaneRect) {
  return (
    a?.x === b?.x && a?.y === b?.y && a?.cols === b?.cols && a?.rows === b?.rows
  );
}

function tiledIds(w: WindowInfo) {
  return new Set(w.panes.filter((p) => p.tiled).map((p) => p.id));
}

function samePanes(
  ids: ReadonlySet<number>,
  cells: ReadonlyMap<number, unknown>,
) {
  return (
    cells.size === ids.size && [...cells.keys()].every((id) => ids.has(id))
  );
}

// [LAW:domain-language] A split identifies its cells immediately. A listing
// supplies the new panes' indices and titles, and confirms the links.
function applyLayout(
  tree: View,
  windowId: number,
  cells: ReturnType<typeof visibleCells>,
  zoomed: boolean,
) {
  return editWindow(tree, windowId, (w) => {
    if (tree.status === "current" && !samePanes(tiledIds(w), cells))
      return undefined;
    if (
      zoomed === w.zoomed &&
      w.panes.every(
        (p) =>
          p.tiled === cells.has(p.id) &&
          sameCell(p.visibleBounds, cells.get(p.id)),
      )
    )
      return w;
    const panes = w.panes.map((p) =>
      p.tiled || cells.has(p.id)
        ? {
            ...p,
            tiled: cells.has(p.id),
            visibleBounds: cells.get(p.id),
            width: undefined,
            height: undefined,
            sizeError: undefined,
          }
        : p,
    );
    return { ...w, zoomed, panes };
  });
}

// [LAW:one-source-of-truth] The client reports its own attachment. A listing
// supplies session rows and the other clients' contributions independently.
function applySession(
  tree: View,
  event: Extract<Change, { type: "session-changed" | "session-renamed" }>,
): View {
  const sessionId =
    event.type === "session-changed" ? event.sessionId : tree.sessionId;
  const reportedName = latin1ToText(event.name);
  let changed = sessionId !== tree.sessionId;
  const sessions = tree.sessions.map((s) => {
    const name =
      s.id === event.sessionId && reportedName ? reportedName : s.name;
    const clientCount = s.otherClientCount + Number(sessionId === s.id);
    if (name === s.name && clientCount === s.clientCount) return s;
    changed = true;
    return { ...s, name, clientCount, attached: clientCount > 0 };
  });
  return changed ? { ...tree, sessionId, sessions } : tree;
}

// [LAW:effects-at-boundaries] A report can change a complete tree, leave
// it alone, or require a new listing. No query stands in for a known edit.
function apply(tree: View, event: Change): View | undefined {
  switch (event.type) {
    case "window-renamed":
    case "unlinked-window-renamed": {
      const name = latin1ToText(event.name);
      return editWindow(tree, event.windowId, (w) =>
        w.name === name ? w : { ...w, name },
      );
    }
    case "window-pane-changed":
      return editWindow(tree, event.windowId, (w) => {
        const active = w.panes.find((p) => p.id === event.paneId);
        if (!active) return undefined;
        if (active.active) return w;
        return {
          ...w,
          panes: w.panes.map((p) => ({ ...p, active: p === active })),
        };
      });
    case "session-window-changed": {
      const session = tree.sessions.find((s) => s.id === event.sessionId);
      // The notification identifies the window, not an index. Two links
      // within a session need a read to identify the selected link.
      const links = session?.windows.filter((w) => w.id === event.windowId);
      if (!session || links?.length !== 1) return undefined;
      if (links[0].active) return tree;
      const windows = session.windows.map((w) => ({
        ...w,
        active: w === links[0],
      }));
      return {
        ...tree,
        sessions: tree.sessions.map((s) =>
          s === session ? { ...s, windows } : s,
        ),
      };
    }
    case "session-renamed":
    case "session-changed":
      return tree.sessions.some((s) => s.id === event.sessionId)
        ? applySession(tree, event)
        : undefined;
    default:
      return undefined;
  }
}

// [LAW:single-enforcer] A resize can change terminal dimensions independently
// of cell bounds. Ask for just those dimensions, once per window.
async function readSizes(client: Connection, windowId: number) {
  const format =
    recordFormat([numericId("window_id")]) +
    "#{P:" +
    recordFormat([numericId("pane_id"), "#{pane_width}", "#{pane_height}"]) +
    "}" +
    recordFormat(["end"]);
  const command = displayMessageFormat(format, windowIdOf(windowId));
  const { output } = successfulReply(await client.execute(command));
  const fields = output.length === 1 ? recordFields(output[0]) : undefined;
  if (!fields || fields.pop() !== "end" || parseUint(fields[0]) !== windowId)
    throw new TmuxReplyFormatError(command, output);
  const sizes = new Map<number, { width: number; height: number }>();
  for (let i = 1; i < fields.length; i += 3) {
    const id = parseUint(fields[i]),
      width = dimension(fields[i + 1]),
      height = dimension(fields[i + 2]);
    if (
      id === undefined ||
      width === undefined ||
      height === undefined ||
      sizes.has(id)
    )
      throw new TmuxReplyFormatError(command, output);
    sizes.set(id, { width, height });
  }
  return sizes;
}

interface Update {
  state: ServerState<ObservedSession>;
  change?: Change;
}

function observeTree(client: Connection, observe: Listener<Update>): Watch {
  let revision = 0;
  // An adapter may notify synchronously from the initial subscribeRaw.
  let watch: ReportWatch | undefined = undefined;
  let current: View | undefined;
  type Edit = (view: View) => View | undefined;
  let edits: Edit[] | undefined;
  const pending = new Map<number, object>();
  // A directly reported pane may not have a row yet. Remember membership
  // through zoom and resize until a complete listing replaces these rows.
  const tiled = new Map<number, ReadonlySet<number>>();
  const publish = (state: Update["state"], change?: Change) => {
    current = "sessions" in state ? state : undefined;
    if (state.status !== "refreshing") tiled.clear();
    observe({ state, change });
  };
  function failed(error: Error) {
    publish(
      current
        ? { ...current, status: "refreshing", error }
        : { status: "error", error },
    );
  }
  // [LAW:no-ambient-temporal-coupling] Coalesce missing measurements only.
  // A new layout, listing or disconnect retires both answers and failures.
  function measure(windowId: number) {
    const request = {};
    pending.set(windowId, request);
    queueMicrotask(async () => {
      if (pending.get(windowId) !== request) return;
      const sizes = await readSizes(client, windowId).catch(asError);
      if (pending.get(windowId) !== request || !current) return;
      pending.delete(windowId);
      edit((view) =>
        editWindow(view, windowId, (w) => {
          if (
            view.status === "current" &&
            !(sizes instanceof Error) &&
            (sizes.size !== w.panes.length ||
              w.panes.some((p) => !sizes.has(p.id)))
          )
            return undefined;
          const panes = w.panes.map((p) =>
            !p.tiled
              ? p
              : sizes instanceof Error
                ? { ...p, sizeError: sizes }
                : { ...p, ...sizes.get(p.id) },
          );
          return { ...w, panes };
        }),
      );
    });
  }

  function refresh(change?: Change, view = current) {
    if (change?.type === "session-changed")
      view = applySession(
        view ?? {
          status: "refreshing",
          sessionId: change.sessionId,
          sessions: [],
        },
        change,
      );
    const start = ++revision;
    edits = undefined;
    if (change && "windowId" in change) pending.delete(change.windowId);
    watch?.refresh();
    if (start === revision)
      publish(
        view ? { ...view, status: "refreshing" } : { status: "loading" },
        change,
      );
  }

  function changed(event: Change) {
    if (client.connectionState.status !== "ready") return;
    if (event.type !== "layout-change" || !current)
      return edit((view) => apply(view, event), event);
    const layout = layoutPanes(event);
    if (layout.kind === "malformed") return refresh(event);
    const { windowId } = event;
    const window = current.sessions
      .flatMap((s) => s.windows)
      .find((w) => w.id === windowId);
    if (!window) return refresh(event);
    const cells = visibleCells(layout);
    const update = (view: View) =>
      applyLayout(view, windowId, cells, layout.zoomed !== null);
    if (!samePanes(tiled.get(windowId) ?? tiledIds(window), cells)) {
      tiled.set(windowId, new Set(cells.keys()));
      return refresh(event, update({ ...current, status: "refreshing" }));
    }
    edit(update, event);
  }

  function edit(update: Edit, event?: Change) {
    const next = current && update(current);
    if (!next) return refresh(event);
    // A notice matching our cached value can still contradict the read.
    edits?.push(update);
    if (next === current && event?.type !== "session-changed") return;
    if (event?.type === "layout-change") measure(event.windowId);
    publish(next, event);
  }

  // [LAW:no-ambient-temporal-coupling] A listing supplies membership.
  // Only the edits delivered since that read began override its other facts.
  // A later subscription report already follows those edits on the wire.
  async function seed(start: number) {
    // The listing samples every terminal. Only size requests newer than
    // this command can supersede its dimensions, even if replies reorder.
    pending.clear();
    const updates: Edit[] = [];
    edits = updates;
    const result = await sample(client).catch(asError);
    if (start !== revision) return;
    edits = undefined;
    if (result instanceof Error) return failed(result);
    let view: View = result;
    for (const update of updates) {
      const next = update(view);
      if (!next) return refresh();
      view = next;
    }
    // A layout matching the cache can supersede a different layout in
    // the listing. Its usable dimensions were not measured in that reply.
    if (updates.length) {
      for (const session of view.sessions)
        for (const w of session.windows)
          if (
            !pending.has(w.id) &&
            w.panes.some((p) => p.width === undefined && !p.sizeError)
          )
            measure(w.id);
    }
    publish(view);
  }

  for (const event of changes) client.on(event, changed);
  watch = watchReports(client, "", format, (state) => {
    revision++;
    if (state.status === "ready") return void seed(revision);
    pending.clear();
    edits = undefined;
    switch (state.status) {
      case "value":
        try {
          publish(snapshot([state.report.value]));
        } catch (error) {
          failed(asError(error));
        }
        break;
      case "error":
        failed(asError(state.cause));
        break;
      default:
        publish(state);
    }
  });
  return {
    dispose() {
      for (const event of changes) client.off(event, changed);
      revision++;
      pending.clear();
      edits = undefined;
      return watch.dispose();
    },
  };
}

type Report<C> =
  | Exclude<ServerState<ObservedSession>, ServerSnapshot>
  | (C extends FromWatcher ? WatcherSnapshot : Tree);

// [LAW:no-shared-mutable-globals] One listing subscription per borrowed
// connection. The last observer takes responsibility for remote cleanup.
interface Shared extends Watch {
  readonly listeners: Set<Listener<Update>>;
  latest?: Update["state"];
}
const watches = new WeakMap<Connection, Shared>();

function subscribe(client: Connection, listener: Listener<Update>): Shared {
  const active = watches.get(client);
  if (active) {
    active.listeners.add(listener);
    if (active.latest) deliver([listener], { state: active.latest });
    return active;
  }
  // [LAW:no-ambient-temporal-coupling] A listener can attach a peer or close
  // the connection synchronously, even while registering the first watch.
  const queue = new DeliveryQueue();
  const shared: Shared = {
    listeners: new Set([listener]),
    dispose: () => watch.dispose(),
  };
  watches.set(client, shared);
  const send = (update: Update) => {
    shared.latest = update.state;
    deliver(shared.listeners, update);
  };
  const watch = observeTree(client, (update) =>
    queue.step(() => queue.post(send, update)),
  );
  return shared;
}

/**
 * Follow a server tree over the caller's connection, without owning it.
 * The optional second argument identifies the notification behind a direct
 * update, including a membership notice whose details tmux has yet to send.
 * Refreshing trees retain directly updated rows for display. Only current
 * snapshots establish membership for selections.
 */
export function watchServer<C extends Connection>(
  client: C,
  observe: (state: Report<C>, change?: Change) => void,
): Watch {
  const listener = ({ state, change }: Update) => {
    const view = "sessions" in state ? issued(client, state) : state;
    observe(view as Report<C>, change);
  };
  const shared = subscribe(client, listener);
  let disposal: Promise<void> | undefined;
  return {
    dispose() {
      if (disposal) return disposal;
      shared.listeners.delete(listener);
      if (shared.listeners.size) disposal = Promise.resolve();
      else {
        if (watches.get(client) === shared) watches.delete(client);
        disposal = shared.dispose();
      }
      return disposal;
    },
  };
}

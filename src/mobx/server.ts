// src/mobx/server.ts
// The model of one tmux server: a watcher connection, the feeds it holds
// open while something observes them, and the entities they report.

import {
  compareShallow,
  computed,
  makeObservable,
  observable,
  runInAction,
  type IComputedValue,
} from "mobx";
import { displayMessageServerPid } from "../protocol/encoder.js";
import type { TmuxClient } from "../client.js";
import {
  checkedPane,
  launchInSession,
  linkPaneWindow,
  type PaneSnapshot,
  type PaneTarget,
  type Program,
} from "../panes.js";
import { paneSelection } from "../pane-origin.js";
import { NotificationListeners, type Notifications } from "../native-events.js";
import type { TmuxVersion } from "../tmux-compat.js";
import {
  openNative,
  type NativeConnectOptions,
  type WatcherLaunch,
  type Watcher,
} from "../watch-server.js";
import type {
  Client,
  Model,
  Pane,
  PaneContent,
  PanePreview,
  Session,
  Window,
} from "./entities.js";
import {
  clientKey,
  type Fields,
  type ListedClients,
  type ListedLink,
  type Listing,
} from "./feeds.js";
import { readFocus, sameFocus, type Focus } from "./focus.js";
import {
  advance,
  connectionOf,
  connectionError,
  readStartup,
  type ClosedConnection,
  type Lifecycle,
  type ServerConnection,
  type Settled,
} from "./lifecycle.js";
import { observedLookup } from "./memo.js";
import {
  gone,
  live,
  waiting,
  type Membership,
  type Observation,
} from "./observation.js";
import { listen } from "./notifications.js";
import { Reconciler, type Held } from "./reconcile.js";
import type { Owner } from "./records.js";
import { Registry } from "./registry.js";
import type { ScreenHost } from "./screen.js";
import { Seam } from "./seam.js";
import type { ModelTraceEvent } from "./trace.js";
import { Sources } from "./sources.js";
import type { LaidOut } from "../window-terminal/engine/window-model.js";
import { parseVariableName } from "./variable.js";

export type { Focus } from "./focus.js";
export type { Held } from "./reconcile.js";

export type WatchServerOptions = Omit<NativeConnectOptions, "signal">;

/**
 * A tmux server, as MobX observables. A value costs tmux something only
 * while something observes it, and is undefined until tmux reports it and
 * once the model closes.
 */
export interface TmuxServer {
  readonly connection: ServerConnection;
  /** The tmux server's pid. */
  readonly pid: number | undefined;
  readonly version: TmuxVersion | undefined;
  /** The session the model's own client is attached to. */
  readonly ownSession: Session | undefined;
  readonly sessions: readonly Session[] | undefined;
  readonly windows: readonly Window[] | undefined;
  readonly panes: readonly Pane[] | undefined;
  /** Every client but the model's own. */
  readonly clients: readonly Client[] | undefined;
  session(id: number): Session | undefined;
  window(id: number): Window | undefined;
  /** A selection from this server names a live pane even after it moves. */
  pane(target: number | PaneTarget): Pane | undefined;
  /** Each decoded notice on this attachment, including those without a value. */
  on<K extends keyof Notifications>(
    event: K,
    receive: (notice: Notifications[K]) => void,
  ): () => void;
  /** Who is looking at the server, and at which pane. */
  readonly focus: Focus | undefined;
  /** Every pane a client on a terminal shows. */
  readonly panesOnScreen: readonly Pane[] | undefined;
  /** Coverage for the named collection, even before its first value. */
  observation(
    collection: "sessions" | "windows" | "panes" | "clients",
  ): Observation;
  /** Observe ordered feed decisions and replies. Call the returned function to stop. */
  onTrace(listener: (event: ModelTraceEvent) => void): () => void;
  dispose(): void;
}

/** Watch the tmux server `options` names, as a model of it. */
export function watchServer(
  options: WatchServerOptions = {},
): ServerModel<Watcher> {
  const { watcher, launch } = openNative(options, "observe");
  return new ServerModel(watcher, launch);
}

/**
 * The model: its lifecycle, its entities, and the events that write them.
 */
// [LAW:decomposition] Each part has its own home: the lifecycle
//   (lifecycle.ts), a feed's subscription (feed.ts), the reconcile and its
//   ledger (reconcile.ts), the entities (registry.ts), the focus rule
//   (focus.ts), the events (notifications.ts) and the screens' connection
//   (seam.ts). This class joins them, and its public face is the TmuxServer
//   interface alone.
export class ServerModel<C extends TmuxClient = TmuxClient>
  implements TmuxServer, Model, ScreenHost
{
  // [LAW:single-enforcer] The one lifecycle: `enter` alone moves it.
  private readonly lifecycle = observable.box<Lifecycle>(
    { phase: "starting" },
    { deep: false },
  );
  private readonly attached = observable.box<
    { id: number; name: string | undefined } | undefined
  >(undefined, { deep: false });
  private readonly registry: Registry;
  private readonly reconciler: Reconciler;
  private readonly focusValue: IComputedValue<Focus | undefined>;
  private readonly unlisten: () => void;

  private readonly sources: Sources;

  constructor(
    readonly client: C,
    options: WatcherLaunch,
  ) {
    this.sources = new Sources(new Seam(client), this, options);
    this.registry = new Registry(this, this);
    this.reconciler = new Reconciler(client, this.sources, this.registry, this);
    this.focusValue = computed(() => this.readFocus(), { equals: sameFocus });
    // [LAW:one-source-of-truth] The listing includes active-pane and focus
    // changes. Its membership changes only when entities enter, leave or move.
    makeObservable(this, {
      sessions: computed({ equals: compareShallow }),
      windows: computed({ equals: compareShallow }),
      panes: computed({ equals: compareShallow }),
      clients: computed({ equals: compareShallow }),
      panesOnScreen: computed({ equals: compareShallow }),
    });
    this.unlisten = listen(client, {
      connection: (state) => {
        if (state.status === "closing")
          this.enter({ phase: "closing", connection: state });
        if (state.status === "closed") this.close(state);
      },
      ownSession: (sessionId, name) => {
        this.attached.set({ id: sessionId, name });
        this.registry.sessionChanged(this.sources.primary, sessionId);
        this.schedule();
      },
      sessionName: (id, name) => {
        const attached = this.attached.get();
        if (attached?.id === id && attached.name !== name)
          this.attached.set({ id, name });
      },
      report: (name, value) => this.reconciler.report(name, value),
      listing: this.reconciler.listing,
      clients: this.reconciler.clients,
      windowNames: this.reconciler.fields.windowName,
      modes: this.fields.mode,
      movedPane: (id, previous, next) =>
        this.reconciler.movedPane(id, previous, next),
      layout: (windowId, laid) => this.reconciler.layout(windowId, laid),
    });
    void this.start();
  }

  // -------------------------------------------------------------------------
  // The server
  // -------------------------------------------------------------------------

  get connection(): ServerConnection {
    return connectionOf(this.lifecycle.get());
  }

  get pid(): number | undefined {
    const lifecycle = this.lifecycle.get();
    return lifecycle.phase === "live" ? lifecycle.startup.pid : undefined;
  }

  get version(): TmuxVersion | undefined {
    const lifecycle = this.lifecycle.get();
    return lifecycle.phase === "live" ? lifecycle.startup.version : undefined;
  }

  get ownSession(): Session | undefined {
    const attached = this.attached.get();
    if (!this.available || !attached) return undefined;
    const listing = this.listing;
    // An attachment names the session even before anything observes the listing.
    return !listing?.sampled || listing.sessions.has(attached.id)
      ? this.sessionOf(attached.id)
      : undefined;
  }

  attachedName(id: number): string | undefined {
    const attached = this.attached.get();
    return this.available && !this.listing?.sampled && attached?.id === id
      ? attached.name
      : undefined;
  }

  get sessions(): readonly Session[] | undefined {
    const listing = this.listing;
    return listing && (listing.sampled || listing.sessions.size)
      ? [...listing.sessions.keys()].map((id) => this.registry.session(id))
      : undefined;
  }

  get windows(): readonly Window[] | undefined {
    const listing = this.listing;
    return listing && (listing.sampled || listing.windows.size)
      ? [...listing.windows.keys()].map((id) => this.registry.window(id))
      : undefined;
  }

  get panes(): readonly Pane[] | undefined {
    const listing = this.listing;
    return listing && (listing.sampled || listing.panes.size)
      ? [...listing.panes.keys()].map((id) => this.registry.pane(id))
      : undefined;
  }

  get clients(): readonly Client[] | undefined {
    const lifecycle = this.lifecycle.get();
    const listed = this.listedClients;
    if (lifecycle.phase !== "live" || listed === undefined) return undefined;
    const own = clientKey({ kind: "control", ...lifecycle.startup.own });
    return [...listed]
      .filter(([key]) => key !== own)
      .map(([, client]) => this.registry.client(client));
  }

  readonly session = observedLookup((id) => {
    return this.listing?.sessions.has(id)
      ? this.registry.session(id)
      : undefined;
  });

  readonly window = observedLookup((id) => {
    return this.listing?.windows.has(id) ? this.registry.window(id) : undefined;
  });

  private readonly byPaneId = observedLookup((id) => {
    return this.listing?.panes.has(id) ? this.registry.pane(id) : undefined;
  });

  pane(target: number | PaneTarget): Pane | undefined {
    if (typeof target === "number") return this.byPaneId(target);
    const location = paneSelection(target, this.client);
    return this.byPaneId(location.paneId);
  }

  async launch(session: Session, program: Program): Promise<PaneSnapshot> {
    this.requireSession(session);
    return launchInSession(this.client, session.id, program);
  }

  async linkWindow(session: Session, source: PaneTarget): Promise<PaneTarget> {
    this.requireSession(session);
    return linkPaneWindow(
      this.client,
      paneSelection(source, this.client),
      session.id,
    );
  }

  private requireSession(session: Session): void {
    if (!this.available || !this.registry.holds(session))
      throw new Error("Session is no longer available");
  }

  private readonly listeners = new NotificationListeners();

  on<K extends keyof Notifications>(
    event: K,
    receive: (notice: Notifications[K]) => void,
  ): () => void {
    if (!this.available) throw new Error("Server observer has closed");
    return this.listeners.on(this.client, event, receive);
  }

  get focus(): Focus | undefined {
    return this.focusValue.get();
  }

  get panesOnScreen(): readonly Pane[] | undefined {
    const clients = this.clients;
    if (this.listing === undefined || clients === undefined) return undefined;
    // Every client's panes are read before any is judged (see visiblePanes).
    const shown = clients.flatMap((client) =>
      client.kind === "terminal" ? [client.visiblePanes] : [],
    );
    const panes = new Set<Pane>();
    for (const visible of shown) {
      if (visible === undefined) return undefined;
      for (const { pane } of visible) panes.add(pane);
    }
    return [...panes];
  }

  get held(): Held {
    return this.reconciler.held;
  }

  get failures(): ReadonlyMap<string, Error> {
    return this.reconciler.failures;
  }

  onTrace(listener: (event: ModelTraceEvent) => void): () => void {
    return this.reconciler.trace.subscribe(listener);
  }

  /** Close the model's connection; tmux drops all it held for it. */
  dispose(): void {
    // Retire saved selections before synchronous close observers run.
    this.client.close();
    this.close({ status: "closed", reason: "disposed" });
  }

  // -------------------------------------------------------------------------
  // Model: what the entities read
  // -------------------------------------------------------------------------

  observation(
    collection: "sessions" | "windows" | "panes" | "clients",
  ): Observation {
    return this.membership(
      collection === "clients"
        ? this.reconciler.clients
        : this.reconciler.listing,
    );
  }

  private membership(
    feed: Reconciler["clients" | "listing"],
    known = false,
  ): Membership {
    const connection = this.connection;
    if (connection.status === "closing" || connection.status === "closed")
      return { status: "interrupted", error: connectionError(connection) };
    const value = feed.get(0);
    const error = feed.failure(0);
    if (error) return { status: "interrupted", error };
    return value && (known || !feed.awaitingReport) ? live : waiting;
  }

  layoutFailure(id: number): Error | undefined {
    return this.reconciler.layoutFailure(id);
  }

  get listing(): Listing | undefined {
    return this.reconciler.listing.get(0);
  }

  get awaitingListing(): boolean {
    return this.reconciler.listing.awaitingReport;
  }

  get listedClients(): ListedClients | undefined {
    return this.reconciler.clients.get(0);
  }

  fieldsFor(resource: Window | Pane): Fields | undefined {
    return this.registry.holds(resource) ? this.fields : undefined;
  }

  get fields(): Fields {
    return this.reconciler.fields;
  }

  variable(owner: Owner, name: string, id: number): string | undefined {
    return this.reconciler.variable(owner, parseVariableName(name), id);
  }

  sessionOf(id: number): Session {
    return this.registry.session(id);
  }

  windowOf(id: number): Window {
    return this.registry.window(id);
  }

  paneOf(id: number): Pane {
    return this.registry.pane(id);
  }

  // [LAW:single-enforcer] Both focus and an explicit selection use the
  // issuing watcher. Equal numeric IDs on a different watcher do not match.
  location(sessionId: number, link: ListedLink, pane: Pane) {
    const listing = this.listing;
    if (
      !listing ||
      this.reconciler.listing.failure(0) ||
      listing.windows.get(link.windowId)?.linksUnverified ||
      this.pane(pane.id) !== pane ||
      listing.panes.get(pane.id) !== link.windowId
    )
      return undefined;
    const slots = listing.sessions
      .get(sessionId)
      ?.links?.filter(({ index }) => index === link.index);
    if (slots?.length !== 1 || slots[0].windowId !== link.windowId)
      return undefined;
    return checkedPane(this.client, {
      sessionId,
      windowId: link.windowId,
      windowIndex: link.index,
      paneId: pane.id,
    });
  }

  content(paneId: number): PaneContent | undefined {
    return this.connectionFor(paneId)
      ? this.registry.content(paneId)
      : undefined;
  }

  // -------------------------------------------------------------------------
  // What the reconcile and the screens ask of the model
  // -------------------------------------------------------------------------

  get live(): boolean {
    return this.lifecycle.get().phase === "live";
  }

  get available(): boolean {
    const { phase } = this.lifecycle.get();
    return phase === "starting" || phase === "live";
  }

  // A linked window has one source. Favor the primary, then the
  // lowest session ID, independent of session names and listing order.
  sessionFor(windowId: number): number | undefined {
    const ids = this.listing?.windows.get(windowId)?.sessionIds;
    const own = this.attached.get()?.id;
    if (!ids?.length || own === undefined) return undefined;
    return ids.includes(own) ? own : Math.min(...ids);
  }

  paneObservation(pane: Pane): Membership {
    // The registry prunes the listing before reactions run. A retired pane
    // can release its demand, even during a later unrelated invalidation.
    if (!this.registry.holds(pane)) return gone;
    // Another pane's pending position does not interrupt this screen.
    const listed = this.listing?.panes.get(pane.id) !== undefined;
    const state = this.membership(this.reconciler.listing, listed);
    return state.status === "live" && !listed ? gone : state;
  }

  preview(pane: Pane): PanePreview {
    const state = this.paneObservation(pane);
    if (state.status !== "live") return state;
    const paneId = pane.id;
    const source = this.sourceFor(paneId);
    if (source?.failure)
      return { status: "interrupted", error: source.failure };
    if (!source?.ready) return { status: "waiting" };

    // [LAW:single-enforcer] Keep the screen observed even on failure.
    // Releasing its last observer would clear the error and restart capture.
    const { screen } = this.registry.content(paneId);
    const rows = screen.rows;
    if (screen.failure) return { status: "interrupted", error: screen.failure };
    return rows ? { status: "live", rows } : { status: "waiting" };
  }

  connectionFor(paneId: number): Seam | undefined {
    return this.sourceFor(paneId)?.ready;
  }

  private sourceFor(
    paneId: number,
  ): { readonly ready?: Seam; readonly failure?: Error } | undefined {
    const windowId = this.listing?.panes.get(paneId);
    if (windowId === undefined) return undefined;
    const id = this.sessionFor(windowId);
    if (id === undefined) return undefined;
    return id === this.attached.get()?.id
      ? { ready: this.sources.primary }
      : this.sources.remote(id);
  }

  layout(windowId: number, laid: LaidOut, current: () => boolean): void {
    this.reconciler.layout(windowId, laid, current);
  }

  refreshClients(): void {
    this.reconciler.clients.want([0]);
  }

  // A helper can exit while the primary client still has older reports
  // buffered. A reply on the primary orders retirement after those reports.
  afterDetach(forget: () => void): void {
    if (!this.live || this.reconciler.clients.idle) return forget();
    this.reconciler.trace.send(this.client, [
      {
        commands: [displayMessageServerPid()],
        describe: () => ({ operation: "after-detach", feed: "clients" }),
        settle: forget,
      },
    ]);
  }

  schedule(): void {
    this.reconciler.schedule();
  }

  private readFocus(): Focus | undefined {
    // The listing is read with the clients, before either is judged, so one
    // report of each brings the focused pane (see visiblePanes).
    const clients = this.clients;
    const listing = this.listing;
    if (listing === undefined || clients === undefined) return undefined;
    const focus = readFocus(clients);
    if (focus?.kind !== "client") return focus;
    if (
      this.reconciler.clients.awaitingReport ||
      this.reconciler.clients.failure(0)
    )
      return focus;

    // [LAW:no-ambient-temporal-coupling] The window can change before
    // the report of what the terminal shows catches up. Capture the
    // chosen client's own link here, while both reports agree.
    const terminal = this.listedClients?.get(clientKey(focus.client));
    const { pane } = focus;
    const windowId = pane?.window?.id;
    if (
      terminal?.kind !== "terminal" ||
      pane === undefined ||
      windowId === undefined ||
      terminal.view?.window?.id !== windowId
    )
      return focus;
    const { sessionId } = terminal;
    // With active-pane, a terminal can choose a different pane from
    // the window's. Only a single-pane window is unambiguous then.
    if (terminal.flags.includes("active-pane")) {
      const known = listing.windows.get(windowId)?.paneIds;
      if (known?.length !== 1 || known[0] !== pane.id) return focus;
      for (const [id, window] of listing.panes) {
        if (window === windowId && id !== pane.id) return focus;
      }
    }
    const session = listing.sessions.get(sessionId);
    if (session?.currentWindowId !== windowId || !session.links) return focus;
    const [link, ...others] = session.links.filter(
      (candidate) => candidate.windowId === windowId,
    );
    if (!link || others.length) return focus;
    const location = this.location(sessionId, link, pane);
    return location ? { ...focus, location } : focus;
  }

  // -------------------------------------------------------------------------
  // The lifecycle
  // -------------------------------------------------------------------------

  private async start(): Promise<void> {
    const next = await readStartup(this.client);
    this.enter(next);
    // A model that closes at startup ends its connection, as `dispose` does.
    if (next.phase === "closed") this.client.close();
  }

  private close(connection: ClosedConnection): void {
    this.enter({ phase: "closed", connection });
  }

  // Open demand that accumulated while startup answers were pending. A
  // closed model draws nothing and reads every value as undefined.
  private enter(to: Settled): void {
    const from = this.lifecycle.get();
    const next = advance(from, to);
    if (next === from) return;
    runInAction(() => {
      this.lifecycle.set(next);
      if (next.phase === "live") this.schedule();
      // A draining primary cannot maintain coverage. Release the screens
      // and helpers now, even if the last reply takes a while.
      if (from.phase === "live") {
        for (const screen of this.registry.screens()) screen.stop();
        this.sources.dispose();
      }
      if (next.phase === "closed" && this.reconciler.trace.enabled)
        this.reconciler.trace.emit({
          event: "closed",
          reason: next.connection.reason,
        });
    });
    if (next.phase === "closed") {
      this.listeners.dispose();
      this.unlisten();
    }
  }
}

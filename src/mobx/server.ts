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
import { checkedPane } from "../panes.js";
import type { TmuxVersion } from "../tmux-compat.js";
import {
  spawnWatcher,
  type ConnectOptions,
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
import { listen } from "./notifications.js";
import { Reconciler, type Held } from "./reconcile.js";
import type { Owner } from "./records.js";
import { Registry } from "./registry.js";
import type { ScreenHost } from "./screen.js";
import { Seam } from "./seam.js";
import type { ModelTraceEvent } from "./trace.js";
import { Sources } from "./sources.js";
import type { LaidOut } from "../window-terminal/engine/window-model.js";
import type { VariableName } from "./variable.js";

export type { Focus } from "./focus.js";
export type { Held } from "./reconcile.js";

export type WatchServerModelOptions = ConnectOptions;

/**
 * A tmux server, as MobX observables. A value costs tmux something only
 * while something observes it, and is undefined until tmux reports it and
 * once the model closes.
 */
export interface TmuxServer {
  /** The model's connection, on which any command can be sent to tmux. */
  readonly client: TmuxClient;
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
  pane(id: number): Pane | undefined;
  /** Who is looking at the server, and at which pane. */
  readonly focus: Focus | undefined;
  /** Every pane a client on a terminal shows. */
  readonly panesOnScreen: readonly Pane[] | undefined;
  /** What the model holds open on the server. */
  readonly held: Held;
  /** The model's failures, by source, each until that source next succeeds. */
  readonly failures: ReadonlyMap<string, Error>;
  /** Observe ordered feed decisions and replies. Call the returned function to stop. */
  onTrace(listener: (event: ModelTraceEvent) => void): () => void;
  dispose(): void;
}

export interface WatchedServer extends TmuxServer {
  readonly client: Watcher;
}

/** Watch the tmux server `options` names, as a model of it. */
export function watchServer(
  options: WatchServerModelOptions = {},
): WatchedServer {
  const { watcher, launch } = spawnWatcher(options);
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
  private readonly ownSessionId = observable.box<number | undefined>(undefined);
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
    });
    this.unlisten = listen(client, {
      connection: (state) => {
        if (state.status === "closing")
          this.enter({ phase: "closing", connection: state });
        if (state.status === "closed") this.close(state);
      },
      ownSession: (sessionId) => {
        this.ownSessionId.set(sessionId);
        this.registry.sessionChanged(this.sources.primary, sessionId);
        this.schedule();
      },
      report: (name, value) => this.reconciler.report(name, value),
      listing: this.reconciler.listing,
      clients: this.reconciler.clients,
      windowNames: this.reconciler.fields.windowName,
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
    const id = this.ownSessionId.get();
    return id === undefined ? undefined : this.session(id);
  }

  get sessions(): readonly Session[] | undefined {
    const listing = this.listing;
    return (
      listing &&
      [...listing.sessions.keys()].map((id) => this.registry.session(id))
    );
  }

  get windows(): readonly Window[] | undefined {
    const listing = this.listing;
    return (
      listing &&
      [...listing.windows.keys()].map((id) => this.registry.window(id))
    );
  }

  get panes(): readonly Pane[] | undefined {
    const listing = this.listing;
    return (
      listing && [...listing.panes.keys()].map((id) => this.registry.pane(id))
    );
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

  readonly pane = observedLookup((id) => {
    return this.listing?.panes.has(id) ? this.registry.pane(id) : undefined;
  });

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

  get listing(): Listing | undefined {
    return this.reconciler.listing.get(0);
  }

  get awaitingListing(): boolean {
    return this.reconciler.listing.awaitingReport;
  }

  get listedClients(): ListedClients | undefined {
    return this.reconciler.clients.get(0);
  }

  get fields(): Fields {
    return this.reconciler.fields;
  }

  variable(owner: Owner, name: VariableName, id: number): string | undefined {
    return this.reconciler.variable(owner, name, id);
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
      this.awaitingListing ||
      this.pane(pane.id) !== pane ||
      listing.panes.get(pane.id) !== link.windowId
    )
      return undefined;
    const slots = listing.sessions
      .get(sessionId)
      ?.links.filter(({ index }) => index === link.index);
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

  // A linked window has one source. Favor the primary, then the
  // lowest session ID, independent of session names and listing order.
  sessionFor(windowId: number): number | undefined {
    const ids = this.listing?.windows.get(windowId)?.sessionIds;
    const own = this.ownSessionId.get();
    if (!ids?.length || own === undefined) return undefined;
    return ids.includes(own) ? own : Math.min(...ids);
  }

  preview(pane: Pane): PanePreview {
    // [LAW:one-source-of-truth] The listing prunes the registry before
    // observers run. A retired pane needs no further subscription.
    if (!this.registry.hasPane(pane)) return { status: "gone" };
    const paneId = pane.id;
    const connection = this.connection;
    if (connection.status === "closed" || connection.status === "closing")
      return { status: "interrupted", error: connectionError(connection) };
    const listing = this.listing;
    const failure = this.reconciler.listing.failures[0];
    if (failure) return { status: "interrupted", error: failure[1] };
    if (!listing) return { status: "waiting" };
    if (!listing.panes.has(paneId))
      return this.awaitingListing ? { status: "waiting" } : { status: "gone" };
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
    return id === this.ownSessionId.get()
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
      this.reconciler.listing.awaitingReport
    )
      return focus;

    // [LAW:no-ambient-temporal-coupling] The window can change before
    // the report of what the terminal shows catches up. Capture the
    // chosen client's own link here, while both reports agree.
    const terminal = this.listedClients?.get(clientKey(focus.client));
    const windowId = focus.pane?.window?.id;
    if (
      terminal?.kind !== "terminal" ||
      windowId === undefined ||
      terminal.view?.windowId !== windowId
    )
      return focus;
    const { sessionId } = terminal;
    // With active-pane, a terminal can choose a different pane from
    // the window's. Only a single-pane window is unambiguous then.
    if (
      terminal.flags.includes("active-pane") &&
      listing.windows.get(windowId)?.paneIds.length !== 1
    )
      return focus;
    const session = listing.sessions.get(sessionId);
    if (session?.currentWindowId !== windowId) return focus;
    const [link, ...others] = session.links.filter(
      (candidate) => candidate.windowId === windowId,
    );
    if (!link || others.length || !focus.pane) return focus;
    const location = this.location(sessionId, link, focus.pane);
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

  // Every value read while starting observed the lifecycle, so each reads
  // again once live, and what it observes is opened. A closed model draws
  // nothing and reads every value as undefined.
  private enter(to: Settled): void {
    const from = this.lifecycle.get();
    const next = advance(from, to);
    if (next === from) return;
    runInAction(() => {
      this.lifecycle.set(next);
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
    if (next.phase === "closed") this.unlisten();
  }
}

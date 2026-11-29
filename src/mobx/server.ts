// src/mobx/server.ts
// The model of one tmux server: a watcher connection, the feeds it holds
// open while something observes them, and the entities they report.

import {
  _isComputingDerivation,
  compareStructural,
  computed,
  createAtom,
  observable,
  runInAction,
  type IComputedValue,
} from "mobx";
import { TmuxClient } from "../client.js";
import { asError } from "../errors.js";
import type { TmuxVersion } from "../tmux-compat.js";
import { spawnTmux, type SpawnOptions } from "../transport/index.js";
import { watchServerArgs, watchServerOptions } from "../watch-server.js";
import type {
  ActivePane,
  Client,
  Model,
  Pane,
  PaneContent,
  Session,
  TerminalClient,
  Window,
} from "./entities.js";
import { Feed, type FeedHub, type Generation, type Step } from "./feed.js";
import {
  CLIENTS,
  clientKey,
  fieldFeeds,
  fieldSpec,
  LISTING,
  variableGroup,
  type Fields,
  type ListedClient,
  type Listing,
  type Owner,
} from "./feeds.js";
import { choose } from "./focus.js";
import {
  connectionOf,
  readStartup,
  type ClosedConnection,
  type Lifecycle,
  type ServerConnection,
} from "./lifecycle.js";
import { listen } from "./notifications.js";
import type { Cell } from "./placement.js";
import { Registry } from "./registry.js";
import type { ScreenHost } from "./screen.js";
import { Seam, type HeldSubscription } from "./seam.js";
import type { VariableName } from "./variable.js";

// The model's core holds no Node or DOM types; the microtask queue is in
// every host.
declare const queueMicrotask: (callback: () => void) => void;

/** Where the watcher connects, as `spawnTmux` and `watchServerArgs` take it. */
export interface WatchServerModelOptions extends SpawnOptions {
  /** The session the watcher attaches to; see `watchServerArgs`. */
  readonly targetSession?: string;
}

/** Who is looking at the server, and at which pane. */
export type Focus =
  /** No client on a terminal is focused. */
  | { readonly kind: "none" }
  /** Several are focused, and none had input since the others. */
  | { readonly kind: "ambiguous"; readonly clients: readonly TerminalClient[] }
  /** One client is, at the pane its window has active. */
  | ({ readonly kind: "client"; readonly client: TerminalClient } & ActivePane);

/** What the model holds open on the server. */
export interface Held {
  readonly subscriptions: readonly HeldSubscription[];
  /** The panes whose output the model receives. */
  readonly panes: readonly number[];
}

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
  dispose(): void;
}

/** Watch the tmux server `options` names, as a model of it. */
export function watchServer(options: WatchServerModelOptions = {}): TmuxServer {
  const { targetSession, ...spawn } = options;
  const transport = spawnTmux(watchServerArgs(targetSession), spawn);
  return new ServerModel(new TmuxClient(transport, watchServerOptions));
}

// What the reconcile asks of every feed, whatever it reads.
interface Reconciled {
  readonly held: Generation | undefined;
  readonly failures: readonly (readonly [string, Error])[];
  step(): Step | undefined;
  report(name: string, value: string): boolean;
}

const NOTHING_HELD: Held = { subscriptions: [], panes: [] };

function sameCell(a: Cell | undefined, b: Cell | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.row === b.row &&
      a.column === b.column)
  );
}

function sameFocus(a: Focus | undefined, b: Focus | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  switch (a.kind) {
    case "none":
      return b.kind === "none";
    case "ambiguous":
      return (
        b.kind === "ambiguous" &&
        a.clients.length === b.clients.length &&
        a.clients.every((client, i) => client === b.clients[i])
      );
    case "client":
      return (
        b.kind === "client" &&
        a.client === b.client &&
        a.paneId === b.paneId &&
        a.pane === b.pane &&
        sameCell(a.cell, b.cell)
      );
  }
}

function sameFailures(
  a: ReadonlyMap<string, Error>,
  b: ReadonlyMap<string, Error>,
): boolean {
  return (
    a.size === b.size && [...a].every(([key, error]) => b.get(key) === error)
  );
}

/**
 * The model: its lifecycle, its feeds and the reconcile that holds them
 * open, its entities, and the events that write them.
 */
// [LAW:decomposition] Each part has its own home: the lifecycle
//   (lifecycle.ts), a feed's subscription (feed.ts), the entities
//   (registry.ts), the events (notifications.ts) and the screens' connection
//   (seam.ts). This class joins them, and its public face is the TmuxServer
//   interface alone.
export class ServerModel implements TmuxServer, Model, FeedHub, ScreenHost {
  // [LAW:single-enforcer] The one lifecycle: `start` and `close` write it.
  private readonly lifecycle = observable.box<Lifecycle>(
    { phase: "starting" },
    { deep: false },
  );
  private readonly ownSessionId = observable.box<number | undefined>(undefined);

  private readonly listingFeed: Feed<Listing, 0>;
  private readonly clientsFeed: Feed<ReadonlyMap<number, ListedClient>, 0>;
  readonly fields: Fields;
  private readonly variables = new Map<string, Feed<string>>();
  private readonly registry: Registry;
  private readonly seam: Seam;
  // A feed or screen made in a derivation is seen by `held` and `failures`
  // from the reconcile that follows, the first that can open anything for it.
  private readonly members = createAtom("members");

  private readonly focusValue: IComputedValue<Focus | undefined>;
  private readonly heldValue: IComputedValue<Held>;
  private readonly failuresValue: IComputedValue<ReadonlyMap<string, Error>>;
  private readonly unlisten: () => void;
  private scheduled = false;

  constructor(readonly client: TmuxClient) {
    this.seam = new Seam(client);
    this.registry = new Registry(this, this, this.seam);
    this.listingFeed = new Feed(LISTING, this, (feed) => {
      const listing = feed.get(0);
      if (listing !== undefined) this.registry.prune(listing);
    });
    this.clientsFeed = new Feed(CLIENTS, this, (feed) => {
      const listed = feed.get(0);
      if (listed !== undefined) this.registry.pruneClients(listed);
    });
    this.fields = fieldFeeds(this);
    this.focusValue = computed(() => this.readFocus(), { equals: sameFocus });
    this.heldValue = computed(() => this.readHeld(), {
      equals: compareStructural,
    });
    this.failuresValue = computed(() => this.readFailures(), {
      equals: sameFailures,
    });
    this.unlisten = listen(client, {
      connection: (state) => {
        if (state.status === "closed") this.close(state);
      },
      ownSession: (sessionId) => this.ownSessionId.set(sessionId),
      report: (name, value) => {
        for (const feed of this.feeds()) if (feed.report(name, value)) return;
      },
      listing: this.listingFeed,
      clients: this.clientsFeed,
      windowNames: this.fields.windowName,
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
    return [...listed.values()]
      .filter((client) => clientKey(client) !== own)
      .map((client) => this.registry.client(client));
  }

  session(id: number): Session | undefined {
    return this.listing?.sessions.has(id)
      ? this.registry.session(id)
      : undefined;
  }

  window(id: number): Window | undefined {
    return this.listing?.windows.has(id) ? this.registry.window(id) : undefined;
  }

  pane(id: number): Pane | undefined {
    return this.listing?.panes.has(id) ? this.registry.pane(id) : undefined;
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
    return this.heldValue.get();
  }

  get failures(): ReadonlyMap<string, Error> {
    return this.failuresValue.get();
  }

  /** Close the model's connection; tmux drops all it held for it. */
  dispose(): void {
    this.close({ status: "closed", reason: "disposed" });
    this.client.close();
  }

  // -------------------------------------------------------------------------
  // Model: what the entities read
  // -------------------------------------------------------------------------

  get listing(): Listing | undefined {
    return this.listingFeed.get(0);
  }

  get listedClients(): ReadonlyMap<number, ListedClient> | undefined {
    return this.clientsFeed.get(0);
  }

  variable(owner: Owner, name: VariableName, id: number): string | undefined {
    const key = `${owner} ${name}`;
    const held = this.variables.get(key);
    if (held !== undefined) return held.get(id);
    // A read outside a derivation makes no feed, as it makes no box.
    if (!_isComputingDerivation()) return undefined;
    const feed = new Feed(fieldSpec(variableGroup(owner, name)), this);
    this.variables.set(key, feed);
    return feed.get(id);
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

  content(paneId: number): PaneContent | undefined {
    return this.shows(paneId) ? this.registry.content(paneId) : undefined;
  }

  // -------------------------------------------------------------------------
  // FeedHub and ScreenHost
  // -------------------------------------------------------------------------

  get live(): boolean {
    return this.lifecycle.get().phase === "live";
  }

  /** tmux sends a control client the output of panes in its session's windows. */
  shows(paneId: number): boolean {
    const own = this.ownSessionId.get();
    const listing = this.listing;
    const windowId = listing?.panes.get(paneId);
    const window =
      windowId === undefined ? undefined : listing?.windows.get(windowId);
    return (
      own !== undefined &&
      window !== undefined &&
      window.sessionIds.includes(own)
    );
  }

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.reconcile());
  }

  // -------------------------------------------------------------------------
  // The reconcile: what tmux holds follows what is observed.
  // -------------------------------------------------------------------------

  private reconcile(): void {
    this.scheduled = false;
    if (!this.live) return;
    runInAction(() => {
      for (const feed of this.feeds()) {
        const step = feed.step();
        if (step !== undefined) this.send(step);
      }
      for (const [key, feed] of this.variables) {
        if (feed.idle) this.variables.delete(key);
      }
      for (const screen of this.registry.screens()) {
        screen.reconcile(this.seam);
      }
      this.members.reportChanged();
    });
  }

  private send(step: Step): void {
    this.client.execute(step.command).then(
      () => runInAction(() => step.settle(undefined)),
      (error: unknown) => runInAction(() => step.settle(asError(error))),
    );
  }

  private feeds(): readonly Reconciled[] {
    return [
      this.listingFeed,
      this.clientsFeed,
      ...Object.values(this.fields),
      ...this.variables.values(),
    ];
  }

  private readHeld(): Held {
    this.members.reportObserved();
    if (!this.live) return NOTHING_HELD;
    const feeds = this.feeds().flatMap(({ held }) =>
      held === undefined ? [] : [{ name: held.name, ids: held.ids }],
    );
    return {
      subscriptions: [...feeds, ...this.seam.subscriptions],
      panes: this.seam.panes,
    };
  }

  private readFailures(): ReadonlyMap<string, Error> {
    this.members.reportObserved();
    const failures = new Map(this.feeds().flatMap((feed) => feed.failures));
    for (const screen of this.registry.screens()) {
      const failure = screen.failure;
      if (failure !== undefined)
        failures.set(`screen %${screen.paneId}`, failure);
    }
    return failures;
  }

  private readFocus(): Focus | undefined {
    // The listing is read with the clients, before either is judged, so one
    // report of each brings the focused pane (see visiblePanes).
    const clients = this.clients;
    if (this.listing === undefined || clients === undefined) return undefined;
    const flagged = clients.filter(
      (c): c is TerminalClient => c.kind === "terminal" && c.focused === true,
    );
    // [LAW:dataflow-not-control-flow] Every flagged client's active pane and
    //   its place are read before one is chosen, so the one chosen comes with
    //   the reports that chose it.
    const active = flagged.map((client) => client.activePane);
    const choice = choose(flagged, (client) => client.activity);
    if (choice?.kind !== "one") return choice;
    const pane = active[flagged.indexOf(choice.client)];
    return pane && { kind: "client", client: choice.client, ...pane };
  }

  // -------------------------------------------------------------------------
  // The lifecycle
  // -------------------------------------------------------------------------

  private async start(): Promise<void> {
    const next = await readStartup(this.client);
    if (next.phase === "closed") {
      this.close(next.connection);
      this.client.close();
    } else if (this.lifecycle.get().phase === "starting") {
      // Every value read while starting observed the lifecycle, so each
      // reads again now, and what it observes is opened.
      runInAction(() => this.lifecycle.set(next));
    }
  }

  // The first close wins: its reason is the model's. A closed model draws
  // nothing and reads every value as undefined.
  private close(connection: ClosedConnection): void {
    if (this.lifecycle.get().phase === "closed") return;
    runInAction(() => {
      this.lifecycle.set({ phase: "closed", connection });
      for (const screen of this.registry.screens()) screen.stop();
    });
    this.unlisten();
  }
}

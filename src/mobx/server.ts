// src/mobx/server.ts
// The model of one tmux server: a watcher connection, the feeds it holds
// open while something observes them, and the entities they report.

import {
  computed,
  observable,
  runInAction,
  type IComputedValue,
  type IObservableValue,
} from "mobx";
import { TmuxClient } from "../client.js";
import {
  getOwnClient,
  queryTmuxVersion,
  type OwnClient,
} from "../commands/index.js";
import type { ConnectionState } from "../connection-state.js";
import type { EmitterMessage, TmuxEventMap } from "../emitter.js";
import { TmuxReplyFormatError } from "../errors.js";
import {
  paneScope,
  type AttachOptions,
  type BytesSink,
} from "../pane-output.js";
import { latin1ToText } from "../protocol/byte-codec.js";
import { tmuxEscape } from "../protocol/encoder.js";
import type { CommandResponse } from "../protocol/types.js";
import { parseUint } from "../protocol/uint.js";
import {
  CLIENT_LOOP_MIN_VERSION,
  meetsTmuxVersion,
  type TmuxVersion,
} from "../tmux-compat.js";
import { spawnTmux, type SpawnOptions } from "../transport/index.js";
import { watchServerArgs, watchServerOptions } from "../watch-server.js";
import type { TerminalConnection } from "../window-terminal/engine/pane-stream.js";
import {
  ControlClient,
  Pane,
  Session,
  TerminalClient,
  Window,
  type Client,
  type Fields,
  type Model,
  type PaneContent,
} from "./entities.js";
import { Feed, type FeedHub, type Step } from "./feed.js";
import {
  ACTIVITY,
  CLIENTS,
  COMMAND,
  CURSOR,
  fieldSpec,
  LISTING,
  MODE,
  PANE_GEOMETRY,
  PATH,
  PID,
  PROCESS,
  STATUS_LINES,
  TITLE,
  TTY,
  variableGroup,
  WINDOW_NAME,
  WINDOW_SIZE,
  type FieldGroup,
  type ListedClient,
  type Listing,
  type Owner,
} from "./feeds.js";
import { choose } from "./focus.js";
import type { Cell } from "./placement.js";
import { PaneScreen, type ScreenHost } from "./screen.js";
import type { VariableName } from "./variable.js";

// The model's core holds no Node or DOM types; the microtask queue is in
// every host.
declare const queueMicrotask: (callback: () => void) => void;

/** Where the watcher connects, as `spawnTmux` and `watchServerArgs` take it. */
export interface WatchServerModelOptions extends SpawnOptions {
  /** The session the watcher attaches to; see `watchServerArgs`. */
  readonly targetSession?: string;
}

/**
 * The model's connection: the core's, and closed when the server's tmux is
 * older than the model reads.
 */
export type ServerConnection =
  | ConnectionState
  | {
      readonly status: "closed";
      readonly reason: "tmux-version";
      readonly required: TmuxVersion;
      readonly actual: TmuxVersion;
    };

/** Who is looking at the server, and at which pane. */
export type Focus =
  /** No client on a terminal is focused. */
  | { readonly kind: "none" }
  /** Several are focused, and none had input since the others. */
  | { readonly kind: "ambiguous"; readonly clients: readonly TerminalClient[] }
  /**
   * One client is: the pane its window has active (by id at once, as an
   * entity once listed), and the client's cell where that pane's top left is.
   */
  | {
      readonly kind: "client";
      readonly client: TerminalClient;
      readonly paneId: number | undefined;
      readonly pane: Pane | undefined;
      readonly cell: Cell | undefined;
    };

/** One subscription the model holds open, and the ids it reads. */
export interface HeldSubscription {
  readonly name: string;
  readonly ids: readonly number[];
}

/** What the model holds open on the server. */
export interface Held {
  readonly subscriptions: readonly HeldSubscription[];
  /** The panes whose output the model receives. */
  readonly panes: readonly number[];
}

/** Watch the tmux server `options` names, as a model of it. */
export function watchServer(options: WatchServerModelOptions = {}): TmuxServer {
  const { targetSession, ...spawn } = options;
  const transport = spawnTmux(watchServerArgs(targetSession), spawn);
  return new ServerModel(new TmuxClient(transport, watchServerOptions));
}

// What the reconcile asks of every feed, whatever it reads.
interface Reconciled {
  readonly spec: { readonly stem: string };
  step(): Step | undefined;
  report(value: string): boolean;
}

// A subscription's reports go to its feed; `command` opened it.
interface Route {
  readonly feed: Reconciled;
  readonly command: string;
}

// Facts that never change, read from replies at startup.
interface Startup {
  readonly version: TmuxVersion;
  readonly pid: number;
  readonly own: OwnClient;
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
        a.cell?.row === b.cell?.row &&
        a.cell?.column === b.cell?.column
      );
  }
}

/**
 * A tmux server, as MobX observables. A value costs tmux something only
 * while something observes it, and is undefined until tmux reports it.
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

// [LAW:decomposition] The model is one class with three internal faces (what
//   entities read, what screens and feeds call back); the public face is the
//   TmuxServer interface alone, so none of the three reaches a consumer.
export class ServerModel implements TmuxServer, Model, ScreenHost, FeedHub {
  private readonly state: IObservableValue<ConnectionState>;
  private readonly versionClosed = observable.box<
    { readonly required: TmuxVersion; readonly actual: TmuxVersion } | undefined
  >(undefined, { deep: false });
  private readonly startup = observable.box<Startup | undefined>(undefined, {
    deep: false,
  });
  private readonly ownSessionId = observable.box<number | undefined>(undefined);

  private readonly listingFeed = new Feed(LISTING, this);
  private readonly clientsFeed = new Feed(CLIENTS, this);
  readonly fields: Fields;
  private readonly variables = new Map<string, Feed<string>>();

  // [LAW:single-enforcer] Every subscription the model opens or closes, its
  //   own feeds' and its screens', passes through `send` or `seam`, which
  //   write the ledger `held` reads.
  private readonly routes = new Map<string, Route>();
  private readonly ledger = observable.map<string, readonly number[]>(
    undefined,
    { deep: false },
  );
  private readonly outputs = observable.map<number, number>();
  private readonly failureMap = observable.map<string, Error>(undefined, {
    deep: false,
  });

  private readonly sessionMemo = new Map<number, Session>();
  private readonly windowMemo = new Map<number, Window>();
  private readonly paneMemo = new Map<number, Pane>();
  private readonly clientMemo = new Map<string, Client>();
  private readonly contentMemo = new Map<number, PaneContent>();
  private readonly screens = new Map<number, PaneScreen>();
  private readonly observedScreens = new Set<PaneScreen>();
  private readonly drawnScreens = new Set<PaneScreen>();

  private readonly seam: TerminalConnection;
  private readonly focusValue: IComputedValue<Focus | undefined>;
  private readonly offs: (() => void)[] = [];
  private scheduled = false;
  private disposed = false;

  constructor(readonly client: TmuxClient) {
    const feed = <V>(group: FieldGroup<V>): Feed<V> =>
      new Feed(fieldSpec(group), this);
    this.fields = {
      geometry: feed(PANE_GEOMETRY),
      cursor: feed(CURSOR),
      process: feed(PROCESS),
      title: feed(TITLE),
      command: feed(COMMAND),
      path: feed(PATH),
      pid: feed(PID),
      tty: feed(TTY),
      mode: feed(MODE),
      windowName: feed(WINDOW_NAME),
      windowSize: feed(WINDOW_SIZE),
      status: feed(STATUS_LINES),
      activity: feed(ACTIVITY),
    };
    // The connection the model's screens and outputs use.
    this.seam = new Seam(client, {
      opened: (name, ids) => runInAction(() => this.ledger.set(name, ids)),
      closed: (name) => runInAction(() => this.ledger.delete(name)),
      attached: (paneId) =>
        runInAction(() =>
          this.outputs.set(paneId, (this.outputs.get(paneId) ?? 0) + 1),
        ),
      detached: (paneId) =>
        runInAction(() => {
          const count = (this.outputs.get(paneId) ?? 0) - 1;
          if (count > 0) this.outputs.set(paneId, count);
          else this.outputs.delete(paneId);
        }),
    });
    this.state = observable.box(client.connectionState, { deep: false });
    this.focusValue = computed(() => this.readFocus(), { equals: sameFocus });
    this.listen();
    void this.start();
  }

  // -------------------------------------------------------------------------
  // The server
  // -------------------------------------------------------------------------

  get connection(): ServerConnection {
    const closed = this.versionClosed.get();
    return closed === undefined
      ? this.state.get()
      : { status: "closed", reason: "tmux-version", ...closed };
  }

  get pid(): number | undefined {
    return this.startup.get()?.pid;
  }

  get version(): TmuxVersion | undefined {
    return this.startup.get()?.version;
  }

  get ownSession(): Session | undefined {
    const id = this.ownSessionId.get();
    return id === undefined ? undefined : this.session(id);
  }

  get sessions(): readonly Session[] | undefined {
    const listing = this.listing;
    return (
      listing && [...listing.sessions.keys()].map((id) => this.sessionOf(id))
    );
  }

  get windows(): readonly Window[] | undefined {
    const listing = this.listing;
    return (
      listing && [...listing.windows.keys()].map((id) => this.windowOf(id))
    );
  }

  get panes(): readonly Pane[] | undefined {
    const listing = this.listing;
    return listing && [...listing.panes.keys()].map((id) => this.paneOf(id));
  }

  get clients(): readonly Client[] | undefined {
    const listed = this.listedClients;
    const own = this.startup.get()?.own;
    return (
      listed &&
      [...listed.values()]
        .filter((c) => c.pid !== own?.pid || c.name !== own.name)
        .map((c) => this.clientOf(c))
    );
  }

  session(id: number): Session | undefined {
    return this.listing?.sessions.has(id) ? this.sessionOf(id) : undefined;
  }

  window(id: number): Window | undefined {
    return this.listing?.windows.has(id) ? this.windowOf(id) : undefined;
  }

  pane(id: number): Pane | undefined {
    return this.listing?.panes.has(id) ? this.paneOf(id) : undefined;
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
    return {
      subscriptions: [...this.ledger].map(([name, ids]) => ({ name, ids })),
      panes: [...this.outputs.keys()].sort((a, b) => a - b),
    };
  }

  get failures(): ReadonlyMap<string, Error> {
    return this.failureMap;
  }

  /** Close the model's connection; tmux drops all it held for it. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    runInAction(() => {
      for (const screen of this.drawnScreens) screen.stop();
      this.drawnScreens.clear();
    });
    for (const off of this.offs) off();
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

  variable(owner: Owner, name: VariableName): Feed<string> {
    const key = `${owner} ${name}`;
    const held = this.variables.get(key);
    if (held !== undefined) return held;
    const feed = new Feed(fieldSpec(variableGroup(owner, name)), this);
    this.variables.set(key, feed);
    return feed;
  }

  sessionOf(id: number): Session {
    return memo(this.sessionMemo, id, () => new Session(id, this));
  }

  windowOf(id: number): Window {
    return memo(this.windowMemo, id, () => new Window(id, this));
  }

  paneOf(id: number): Pane {
    return memo(this.paneMemo, id, () => new Pane(id, this));
  }

  content(paneId: number): PaneContent | undefined {
    if (!this.shows(paneId)) return undefined;
    return memo(this.contentMemo, paneId, () => ({
      screen: memo(this.screens, paneId, () => new PaneScreen(paneId, this)),
      output: (sink) =>
        this.seam.attachBytesSink(sink, { scope: paneScope(paneId) }),
    }));
  }

  // -------------------------------------------------------------------------
  // ScreenHost
  // -------------------------------------------------------------------------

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

  observe(screen: PaneScreen): void {
    this.observedScreens.add(screen);
    this.schedule();
  }

  unobserve(screen: PaneScreen): void {
    this.observedScreens.delete(screen);
    this.schedule();
  }

  report(screen: PaneScreen, failure: Error | undefined): void {
    runInAction(() => this.setFailure(`screen %${screen.paneId}`, failure));
  }

  // -------------------------------------------------------------------------
  // FeedHub: the reconcile
  // -------------------------------------------------------------------------

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.reconcile());
  }

  private reconcile(): void {
    this.scheduled = false;
    if (this.startup.get() === undefined || this.disposed) return;
    runInAction(() => {
      for (const feed of this.feeds()) {
        const step = feed.step();
        if (step !== undefined) this.send(feed, step);
      }
      for (const screen of this.screens.values()) {
        const want = this.observedScreens.has(screen);
        if (want === this.drawnScreens.has(screen)) continue;
        if (want) {
          screen.start(this.seam);
          this.drawnScreens.add(screen);
        } else {
          screen.stop();
          this.drawnScreens.delete(screen);
        }
      }
    });
  }

  private feeds(): readonly Reconciled[] {
    return [
      this.listingFeed,
      this.clientsFeed,
      ...Object.values(this.fields),
      ...this.variables.values(),
    ];
  }

  private send(feed: Reconciled, step: Step): void {
    const { opened, closed, command } = step;
    if (opened !== undefined) {
      this.routes.set(opened.name, { feed, command });
      this.ledger.set(opened.name, opened.ids);
    }
    if (closed !== undefined) this.ledger.delete(closed.name);
    const source = feed.spec.stem;
    this.client.execute(command).then(
      () =>
        runInAction(() => {
          // The line ran: no report of the closed generation follows its reply.
          if (closed !== undefined) this.routes.delete(closed.name);
          this.setFailure(source, undefined);
        }),
      (error: unknown) =>
        runInAction(() => this.setFailure(source, asError(error))),
    );
  }

  // -------------------------------------------------------------------------
  // Events: every changing fact is written from an event, in stream order.
  // -------------------------------------------------------------------------

  private listen(): void {
    this.on("connection-state", (ev) => this.state.set(ev.state));
    this.on("session-changed", (ev) => this.ownSessionId.set(ev.sessionId));
    this.on("subscription-changed", (ev) => {
      const route = this.routes.get(ev.name);
      if (route === undefined) return;
      const source = route.feed.spec.stem;
      const read = route.feed.report(ev.value);
      this.setFailure(
        source,
        read ? undefined : new TmuxReplyFormatError(route.command, [ev.value]),
      );
      if (read && route.feed === this.listingFeed) this.pruneEntities();
      if (read && route.feed === this.clientsFeed) this.pruneClients();
    });
    this.on("window-pane-changed", ({ windowId, paneId }) =>
      this.editListing((listing) => {
        const window = listing.windows.get(windowId);
        return (
          window && {
            ...listing,
            windows: new Map(listing.windows).set(windowId, {
              ...window,
              activePaneId: paneId,
            }),
          }
        );
      }),
    );
    this.on("session-window-changed", ({ sessionId, windowId }) =>
      this.editListing((listing) => {
        const session = listing.sessions.get(sessionId);
        return (
          session && {
            ...listing,
            sessions: new Map(listing.sessions).set(sessionId, {
              ...session,
              currentWindowId: windowId,
            }),
          }
        );
      }),
    );
    this.on("session-renamed", ({ sessionId, name }) =>
      this.editListing((listing) => {
        const session = listing.sessions.get(sessionId);
        return (
          session && {
            ...listing,
            sessions: new Map(listing.sessions).set(sessionId, {
              ...session,
              name: latin1ToText(name),
            }),
          }
        );
      }),
    );
    const renamed = ({ windowId, name }: { windowId: number; name: string }) =>
      this.fields.windowName.set(windowId, latin1ToText(name));
    this.on("window-renamed", renamed);
    this.on("unlinked-window-renamed", renamed);
    this.on("client-session-changed", ({ clientName, sessionId }) => {
      const clients = this.clientsFeed.get(0);
      const name = latin1ToText(clientName);
      const client =
        clients && [...clients.values()].find((c) => c.name === name);
      if (clients === undefined || client === undefined) return;
      this.clientsFeed.set(
        0,
        new Map(clients).set(client.pid, { ...client, sessionId }),
      );
    });
  }

  private on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void {
    const inAction = (ev: TmuxEventMap[K]): void =>
      runInAction(() => handler(ev));
    this.client.on(event, inAction);
    this.offs.push(() => this.client.off(event, inAction));
  }

  // A notification's edit of the listing lasts only while the listing feed is
  // live (see Feed.set); an edit for an id the listing does not hold is none.
  private editListing(edit: (listing: Listing) => Listing | undefined): void {
    const listing = this.listingFeed.get(0);
    const edited = listing && edit(listing);
    if (edited !== undefined) this.listingFeed.set(0, edited);
  }

  // tmux never reuses an id, so an entity whose id the listing dropped is gone.
  private pruneEntities(): void {
    const listing = this.listing;
    if (listing === undefined) return;
    prune(this.sessionMemo, listing.sessions);
    prune(this.windowMemo, listing.windows);
    prune(this.paneMemo, listing.panes);
    prune(this.contentMemo, listing.panes);
    for (const [id, screen] of this.screens) {
      if (!listing.panes.has(id) && !this.drawnScreens.has(screen))
        this.screens.delete(id);
    }
  }

  private pruneClients(): void {
    const listed = this.listedClients;
    if (listed === undefined) return;
    for (const [key, client] of this.clientMemo) {
      if (listed.get(client.pid)?.name !== client.name)
        this.clientMemo.delete(key);
    }
  }

  private clientOf(listed: ListedClient): Client {
    return memo(this.clientMemo, `${listed.pid} ${listed.name}`, () =>
      listed.kind === "control"
        ? new ControlClient(listed.name, listed.pid, this)
        : new TerminalClient(listed.name, listed.pid, this),
    );
  }

  private readFocus(): Focus | undefined {
    // The listing is read with the clients, before either is judged, so one
    // report of each brings the focused pane (see visiblePanes).
    const clients = this.clients;
    if (this.listing === undefined || clients === undefined) return undefined;
    const flagged = clients.filter(
      (c): c is TerminalClient => c.kind === "terminal" && c.focused === true,
    );
    const choice = choose(flagged, (c) => c.activity);
    if (choice === undefined || choice.kind !== "one") return choice;
    const { client } = choice;
    const paneId = client.activePaneId;
    const pane = paneId === undefined ? undefined : this.pane(paneId);
    const cell =
      pane &&
      client.visiblePanes?.find((visible) => visible.pane === pane)?.cell;
    return { kind: "client", client, paneId, pane, cell };
  }

  private setFailure(source: string, failure: Error | undefined): void {
    if (failure === undefined) this.failureMap.delete(source);
    else this.failureMap.set(source, failure);
  }

  // -------------------------------------------------------------------------
  // Startup: the facts that never change, then the version floor.
  // -------------------------------------------------------------------------

  private async start(): Promise<void> {
    let startup: Startup;
    try {
      const version = await queryTmuxVersion(this.client);
      if (!meetsTmuxVersion(version, CLIENT_LOOP_MIN_VERSION)) {
        runInAction(() =>
          this.versionClosed.set({
            required: CLIENT_LOOP_MIN_VERSION,
            actual: version,
          }),
        );
        this.client.close();
        return;
      }
      const own = await getOwnClient(this.client);
      const pid = await serverPid(this.client);
      startup = { version, own, pid };
    } catch (error) {
      runInAction(() => this.setFailure("startup", asError(error)));
      return;
    }
    runInAction(() => this.startup.set(startup));
    this.schedule();
  }
}

/** What the seam tells the ledger. */
interface Ledger {
  opened(name: string, ids: readonly number[]): void;
  closed(name: string): void;
  attached(paneId: number): void;
  detached(paneId: number): void;
}

// A pane's subscription target, `%N`, as the pane's id.
function targetIds(what: string): readonly number[] {
  const id = what.startsWith("%") ? parseUint(what.slice(1)) : undefined;
  return id === undefined ? [] : [id];
}

/**
 * The model's client, with every subscription and pane-output sink it is
 * asked for told to the ledger.
 */
class Seam implements TerminalConnection {
  constructor(
    private readonly client: TmuxClient,
    private readonly ledger: Ledger,
  ) {}

  get connectionState(): ConnectionState {
    return this.client.connectionState;
  }

  execute(command: string): Promise<CommandResponse> {
    return this.client.execute(command);
  }

  on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(event: "*", handler: (ev: EmitterMessage) => void): void;
  on(event: string, handler: (ev: never) => void): void {
    this.client.on(event as "*", handler as (ev: EmitterMessage) => void);
  }

  off<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(event: "*", handler: (ev: EmitterMessage) => void): void;
  off(event: string, handler: (ev: never) => void): void {
    this.client.off(event as "*", handler as (ev: EmitterMessage) => void);
  }

  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    const scope = options?.scope;
    const paneId = scope?.kind === "pane" ? scope.paneId : undefined;
    const detach = this.client.attachBytesSink(sink, options);
    if (paneId === undefined) return detach;
    this.ledger.attached(paneId);
    let attached = true;
    return () => {
      detach();
      if (attached) this.ledger.detached(paneId);
      attached = false;
    };
  }

  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse> {
    this.ledger.opened(name, targetIds(what));
    return this.client.subscribeRaw(name, what, format);
  }

  unsubscribe(name: string): Promise<CommandResponse> {
    this.ledger.closed(name);
    return this.client.unsubscribe(name);
  }

  setSize(width: number, height: number): Promise<CommandResponse> {
    return this.client.setSize(width, height);
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse> {
    return this.client.setWindowSize(windowId, width, height);
  }

  clearWindowSize(windowId: number): Promise<CommandResponse> {
    return this.client.clearWindowSize(windowId);
  }
}

const SERVER_PID = `display-message -p ${tmuxEscape("#{pid}")}`;

async function serverPid(client: TmuxClient): Promise<number> {
  const response = await client.execute(SERVER_PID);
  const pid =
    response.output.length === 1 ? parseUint(response.output[0]) : undefined;
  if (pid === undefined)
    throw new TmuxReplyFormatError(SERVER_PID, response.output);
  return pid;
}

function memo<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const held = map.get(key);
  if (held !== undefined) return held;
  const made = make();
  map.set(key, made);
  return made;
}

function prune<K>(
  memos: Map<K, unknown>,
  listed: ReadonlyMap<K, unknown>,
): void {
  for (const key of memos.keys()) if (!listed.has(key)) memos.delete(key);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

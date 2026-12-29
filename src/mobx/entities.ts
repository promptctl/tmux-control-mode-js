// src/mobx/entities.ts
// Sessions, windows, panes and clients: each a view, by id, of what the
// model's feeds report.

import { compareShallow, computed, computedStruct, makeObservable } from "mobx";
import type { PaneRect } from "../window-terminal/engine/window-model.js";
import type { PaneSnapshot, PaneTarget, Program } from "../panes.js";
import type { BytesSink } from "../pane-output.js";
import type { PaneGeometry, PaneProcessStatus } from "../protocol/types.js";
import {
  clientKey,
  currentWindow,
  type CurrentWindow,
  type Cursor,
  type Fields,
  type ListedClient,
  type ListedClients,
  type ListedLink,
  type Listing,
  type PaneExit,
} from "./feeds.js";
import {
  onScreen,
  placement,
  type Cell,
  type ClientView,
} from "./placement.js";
import { gone, live, observation, type Observation } from "./observation.js";
import type { Owner } from "./records.js";
import type { Screen } from "./screen.js";

/** What an entity reads from the model it belongs to. */
export interface Model {
  readonly listing: Listing | undefined;
  readonly awaitingListing: boolean;
  readonly listedClients: ListedClients | undefined;
  readonly fields: Fields;
  fieldsFor(resource: Window | Pane): Fields | undefined;
  attachedName(id: number): string | undefined;
  launch(session: Session, program: Program): Promise<PaneSnapshot>;
  linkWindow(session: Session, source: PaneTarget): Promise<PaneTarget>;
  observation(
    collection: "sessions" | "windows" | "panes" | "clients",
  ): Observation;
  paneObservation(pane: Pane): Observation;
  layoutFailure(id: number): Error | undefined;
  /** `#{name}` for one owner's id. */
  variable(owner: Owner, name: string, id: number): string | undefined;
  /** The entity for an id the listing holds. */
  sessionOf(id: number): Session;
  windowOf(id: number): Window;
  paneOf(id: number): Pane;
  /** The entity, while the listing holds its id. */
  session(id: number): Session | undefined;
  pane(id: number): Pane | undefined;
  location(
    sessionId: number,
    link: ListedLink,
    pane: Pane,
  ): PaneTarget | undefined;
  content(paneId: number): PaneContent | undefined;
  preview(pane: Pane): PanePreview;
}

// [LAW:one-source-of-truth] An entity holds its id and nothing else of its
//   own: every value is read from the listing or a feed, so no entity can
//   disagree with them.

/** A window as linked into a session, at its index there. */
export interface SessionWindow {
  readonly index: number;
  readonly window: Window;
  /** Save a pane in this exact link. Undefined if the watcher cannot verify it. */
  location(pane: Pane): PaneTarget | undefined;
}

/** A tmux session. Every value is undefined until tmux reports it. */
export class Session {
  constructor(
    readonly id: number,
    private readonly model: Model,
  ) {
    makeObservable<this, "links">(this, {
      name: computed,
      currentWindow: computed,
      links: computedStruct,
      windows: computed,
    });
  }

  private get listed() {
    return this.model.listing?.sessions.get(this.id);
  }

  private get links() {
    return this.listed?.links;
  }

  get name(): string | undefined {
    return this.listed?.name ?? this.model.attachedName(this.id);
  }

  observation(
    field: "name" | "windows" | "currentWindow" = "name",
  ): Observation {
    const state = this.model.observation("sessions");
    const value = this[field];
    if (state.status === "interrupted") return state;
    if (state.status === "live" && !this.listed) return gone;
    if (field === "windows" && state.status === "waiting") return state;
    return observation(value);
  }

  /** Start a retained program on this session, independent of current focus. */
  launch(program: Program): Promise<PaneSnapshot> {
    return this.model.launch(this, program);
  }

  /** Link the selected pane's window here and return the pane at its new link. */
  linkWindow(source: PaneTarget): Promise<PaneTarget> {
    return this.model.linkWindow(this, source);
  }

  /** Its windows, in index order. */
  get windows(): readonly SessionWindow[] | undefined {
    return this.links?.map((link) => ({
      index: link.index,
      window: this.model.windowOf(link.windowId),
      location: (pane: Pane) => this.model.location(this.id, link, pane),
    }));
  }

  get currentWindow(): Window | undefined {
    const id = this.listed?.currentWindowId;
    return id === undefined ? undefined : this.model.windowOf(id);
  }

  /** `#{name}` evaluated for this session. */
  variable(name: string): string | undefined {
    return this.listed && this.model.variable("session", name, this.id);
  }
}

/** A tmux window. Every value is undefined until tmux reports it. */
export class Window {
  constructor(
    readonly id: number,
    private readonly model: Model,
  ) {
    makeObservable(this, {
      panes: computed({ equals: compareShallow }),
      sessions: computed({ equals: compareShallow }),
      activePane: computed,
      zoomed: computed,
      zoomedPane: computed,
      width: computed,
      height: computed,
    });
  }

  private get fields(): Fields | undefined {
    return this.model.fieldsFor(this);
  }

  private get listed() {
    return this.model.listing?.windows.get(this.id);
  }

  get name(): string | undefined {
    return this.fields?.windowName.get(this.id);
  }

  get panes(): readonly Pane[] | undefined {
    const listing = this.model.listing;
    return this.listed?.paneIds
      ?.filter((id) => listing?.panes.get(id) === this.id)
      .map((id) => this.model.paneOf(id));
  }

  get activePane(): Pane | undefined {
    const listed = this.listed;
    return listed?.activePaneId !== undefined &&
      this.model.listing?.panes.get(listed.activePaneId) === this.id
      ? this.model.paneOf(listed.activePaneId)
      : undefined;
  }

  observation(
    field?:
      | "name"
      | "panes"
      | "sessions"
      | "activePane"
      | "zoomed"
      | "zoomedPane"
      | "width"
      | "height",
  ): Observation {
    const state = this.model.observation("windows");
    if (state.status === "interrupted") return state;
    if (!this.listed) return state.status === "live" ? gone : state;
    switch (field) {
      case undefined:
        return live;
      case "name":
        return observation(this.name, this.fields?.windowName.failure(this.id));
      case "panes":
      case "sessions":
        return state.status === "live" ? observation(this[field]) : state;
      case "activePane":
        return observation(this[field]);
      case "zoomedPane":
        return observation(
          this.fields?.layout.get(this.id)?.zoomed,
          this.model.layoutFailure(this.id),
        );
      default:
        return observation(this[field], this.model.layoutFailure(this.id));
    }
  }

  /** Whether a pane is zoomed, so the window shows only that pane. */
  get zoomed(): boolean | undefined {
    const layout = this.fields?.layout.get(this.id);
    return layout && layout.zoomed !== null;
  }

  /** The pane filling the window while zoomed. */
  get zoomedPane(): Pane | undefined {
    const id = this.fields?.layout.get(this.id)?.zoomed;
    return id == null ? undefined : this.model.paneOf(id);
  }

  get width(): number | undefined {
    return this.fields?.layout.get(this.id)?.width;
  }

  get height(): number | undefined {
    return this.fields?.layout.get(this.id)?.height;
  }

  /** The sessions the window is linked to. */
  get sessions(): readonly Session[] | undefined {
    return this.listed?.sessionIds?.map((id) => this.model.sessionOf(id));
  }

  /** `#{name}` evaluated for this window, as linked in its first session. */
  variable(name: string): string | undefined {
    return this.fields && this.model.variable("window", name, this.id);
  }
}

// [LAW:types-are-the-program] Only a live preview can supply current rows.
export type PanePreview =
  | { readonly status: "waiting" }
  | { readonly status: "live"; readonly rows: readonly string[] }
  | { readonly status: "gone" }
  | { readonly status: "interrupted"; readonly error: Error };

function samePreview(a: PanePreview, b: PanePreview): boolean {
  switch (a.status) {
    case "live":
      return b.status === "live" && a.rows === b.rows;
    case "interrupted":
      // Draining replies and then closing can report the same exit twice.
      return (
        b.status === "interrupted" &&
        a.error.name === b.error.name &&
        a.error.message === b.error.message
      );
    default:
      return a.status === b.status;
  }
}

/** A pane's screen and output. */
export interface PaneContent {
  readonly screen: Screen;
  /**
   * Hand `sink` the pane's output, as tmux writes it, until the returned
   * function is called or the source changes. Either ends the sink.
   */
  output(sink: BytesSink): () => void;
}

/** A tmux pane. Keep this reference to follow its preview through removal. */
export class Pane {
  constructor(
    readonly id: number,
    private readonly model: Model,
  ) {
    makeObservable(this, {
      window: computed,
      visibleBounds: computedStruct,
      preview: computed({ equals: samePreview }),
    });
  }

  private get fields(): Fields | undefined {
    return this.model.fieldsFor(this);
  }

  get window(): Window | undefined {
    const windowId = this.model.listing?.panes.get(this.id);
    return windowId === undefined ? undefined : this.model.windowOf(windowId);
  }

  /** Its cell in the window while visible. */
  get visibleBounds(): PaneRect | undefined {
    return this.bounds ?? undefined;
  }

  private get layoutId(): number | undefined {
    return this.model.listing?.panes.get(this.id);
  }

  private get bounds(): PaneRect | null | undefined {
    const layouts = this.fields?.layout;
    const id = this.layoutId;
    if (id === undefined) return undefined;
    const layout = layouts?.get(id);
    const cell = layout?.cells.get(this.id);
    if (!layout) return undefined;
    // A listed floating pane has no tiled cell, even after the layout arrives.
    if (!cell) return this.model.awaitingListing ? undefined : null;
    return layout.zoomed === null || layout.zoomed === this.id ? cell : null;
  }

  /** Observe coverage independently, even if the property currently has no value. */
  observation(
    field?:
      | "visibleBounds"
      | "window"
      | "geometry"
      | "cursor"
      | "title"
      | "mode"
      | "tty"
      | "currentCommand"
      | "currentPath"
      | "process"
      | "pid"
      | "exit",
  ): Observation {
    const state = this.model.paneObservation(this);
    if (state.status === "gone" || state.status === "interrupted") return state;
    const fields = this.model.fields;
    if (field === "visibleBounds") {
      const windowId = this.layoutId;
      return observation(
        this.bounds,
        windowId === undefined ? undefined : this.model.layoutFailure(windowId),
      );
    }
    if (state.status !== "live" || !field || field === "window") return state;
    if (field === "process" || field === "pid" || field === "exit") {
      const report = fields.process.get(this.id);
      return observation(
        report && (this[field] ?? null),
        fields.process.failure(this.id),
      );
    }
    const feed =
      fields[
        field === "currentCommand"
          ? "command"
          : field === "currentPath"
            ? "path"
            : field
      ];
    return observation(feed.get(this.id), feed.failure(this.id));
  }

  /** Observe this pane's screen and coverage together, even after it disappears. */
  get preview(): PanePreview {
    return this.model.preview(this);
  }

  /** Its usable terminal, which borders and scrollbars can shrink inside the cell. */
  get geometry(): PaneGeometry | undefined {
    return this.fields?.geometry.get(this.id);
  }

  /** The mode it is in (`copy-mode`, `tree-mode`, …), or undefined for none. */
  get mode(): string | undefined {
    return this.fields?.mode.get(this.id) ?? undefined;
  }

  get title(): string | undefined {
    return this.fields?.title.get(this.id);
  }

  get currentCommand(): string | undefined {
    return this.fields?.command.get(this.id);
  }

  /** Its process's working directory, or undefined when tmux cannot read it. */
  get currentPath(): string | undefined {
    return this.fields?.path.get(this.id) ?? undefined;
  }

  /** The reported pane state. Terminal closure can precede process exit. */
  get process(): PaneProcessStatus | undefined {
    return this.fields?.process.get(this.id)?.status;
  }

  /** Its process's pid, or undefined when no process of it runs. */
  get pid(): number | undefined {
    const process = this.process;
    return process?.state === "running" ? process.pid : undefined;
  }

  /** How its process ended, or undefined while tmux has no status for it. */
  get exit(): PaneExit | undefined {
    return this.fields?.process.get(this.id)?.exit ?? undefined;
  }

  /** Its terminal's path, or undefined when it has none. */
  get tty(): string | undefined {
    return this.fields?.tty.get(this.id) ?? undefined;
  }

  get cursor(): Cursor | undefined {
    return this.fields?.cursor.get(this.id);
  }

  /** `#{name}` evaluated for this pane, as linked in its first session. */
  variable(name: string): string | undefined {
    return this.fields && this.model.variable("pane", name, this.id);
  }

  /** Its screen and output, or undefined. */
  get content(): PaneContent | undefined {
    return this.model.content(this.id);
  }
}

/** A pane a client shows, and the client's cell where its top left is. */
export interface VisiblePane {
  readonly pane: Pane;
  readonly cell: Cell;
}

/**
 * The pane a client's window has active: by id at once, as an entity once
 * listed, and with the client's cell where its top left is once its place is
 * reported, undefined while the client shows nothing. The cell is outside the
 * terminal for a pane scrolled out of view.
 */
export type ActivePane = { readonly paneId: number } & (
  | { readonly pane: undefined; readonly cell: undefined }
  | { readonly pane: Pane; readonly cell: Cell | undefined }
);

type Kind = ListedClient["kind"];
type Listed<K extends Kind> = Extract<ListedClient, { readonly kind: K }>;

function isKind<K extends Kind>(
  listed: ListedClient,
  kind: K,
): listed is Listed<K> {
  return listed.kind === kind;
}

/** What both kinds of client have. Every value is undefined once it detaches. */
abstract class ClientBase<K extends Kind> {
  readonly name: string;
  readonly pid: number;
  private readonly key: string;

  constructor(
    listed: Listed<K>,
    readonly kind: K,
    protected readonly model: Model,
  ) {
    this.name = listed.name;
    this.pid = listed.pid;
    this.key = clientKey(listed);
    makeObservable(this, { session: computed });
  }

  protected get listed(): Listed<K> | undefined {
    const listed = this.model.listedClients?.get(this.key);
    // The key holds the kind, so this only narrows the type.
    return listed !== undefined && isKind(listed, this.kind)
      ? listed
      : undefined;
  }

  observation(field?: "session" | "tty" | "flags"): Observation {
    const clients = this.model.observation("clients");
    if (clients.status !== "live") return clients;
    if (!this.listed) return gone;
    if (field === "session") {
      const sessions = this.model.observation("sessions");
      return sessions.status === "interrupted"
        ? sessions
        : observation(this.session);
    }
    return field ? observation(this.listed[field]) : live;
  }

  get session(): Session | undefined {
    const listed = this.listed;
    return listed && this.model.session(listed.sessionId);
  }

  /** Its terminal's path, or undefined when it has none. */
  get tty(): string | undefined {
    return this.listed?.tty ?? undefined;
  }

  /** tmux's flags for it (`attached`, `focused`, `read-only`, …). */
  get flags(): readonly string[] | undefined {
    return this.listed?.flags;
  }

  /** `#{name}` evaluated for this client, in its own session. */
  variable(name: string): string | undefined {
    return this.listed && this.model.variable("client", name, this.pid);
  }
}

/** A client in control mode. */
export class ControlClient extends ClientBase<"control"> {
  constructor(listed: Listed<"control">, model: Model) {
    super(listed, "control", model);
  }
}

/** A client on a terminal. */
export class TerminalClient extends ClientBase<"terminal"> {
  constructor(listed: Listed<"terminal">, model: Model) {
    super(listed, "terminal", model);
  }

  override observation(
    field?:
      | "session"
      | "tty"
      | "flags"
      | "width"
      | "height"
      | "focused"
      | "activity",
  ): Observation {
    switch (field) {
      case "width":
      case "height":
      case "focused":
      case "activity": {
        const state = super.observation();
        if (state.status !== "live") return state;
        if (field === "activity")
          return observation(
            this.activity,
            this.model.fields.activity.failure(this.pid),
          );
        return observation(
          field === "focused" ? this.focused : this.listed?.view,
        );
      }
      default:
        return super.observation(field);
    }
  }

  /** Its terminal's width, or undefined while it shows nothing. */
  get width(): number | undefined {
    return this.listed?.view?.width;
  }

  /** Its terminal's height, or undefined while it shows nothing. */
  get height(): number | undefined {
    return this.listed?.view?.height;
  }

  /** Whether tmux flags it focused. */
  get focused(): boolean | undefined {
    return this.listed?.focused;
  }

  /** When it last had input from its terminal, in seconds since the epoch. */
  get activity(): number | undefined {
    return this.listed && this.model.fields.activity.get(this.pid);
  }

  /** The pane its window has active, and where. */
  get activePane(): ActivePane | undefined {
    // [LAW:dataflow-not-control-flow] Every input is read before any is
    //   judged: a value is observed only once read, so judging one first
    //   would wait a report for each in turn instead of one for all. A
    //   client that shows nothing places no pane, so then no place is read.
    const shown = this.shown;
    const paneId = shown?.window.listed.activePaneId;
    if (
      !shown ||
      paneId === undefined ||
      this.model.listing?.panes.get(paneId) !== shown.window.id
    )
      return undefined;
    const geometry =
      shown.view === null ? undefined : this.model.fields.geometry.get(paneId);
    const pane = this.model.pane(paneId);
    if (pane === undefined) return { paneId, pane, cell: undefined };
    const { view } = shown;
    const cell = view && geometry ? placement(view, geometry) : undefined;
    return { paneId, pane, cell };
  }

  /** The panes on its terminal, each with where its top left is. */
  get visiblePanes(): readonly VisiblePane[] | undefined {
    // Every input is read before any is judged (see activePane).
    const shown = this.shown;
    if (!shown) return undefined;
    if (shown.view === null) return [];
    const { window, view } = shown;
    const layout = this.model.fields.layout.get(window.id);
    const placementByPane = this.model.listing?.panes;
    const zoomed = layout?.zoomed;
    // Only the zoomed pane needs geometry. Its layout can arrive before
    // tmux reports its position in the window's ordered pane list.
    const ids = zoomed == null ? window.listed.paneIds : [zoomed];
    const panes = ids
      ?.filter((id) => placementByPane?.get(id) === window.id)
      .map((id) => ({ id, geometry: this.model.fields.geometry.get(id) }));
    if (!view || !layout || !panes) return undefined;
    if (zoomed != null && panes.length === 0) return undefined;
    if (zoomed === null && this.model.awaitingListing && placementByPane) {
      const ordered = new Set(panes.map(({ id }) => id));
      for (const [id, windowId] of placementByPane) {
        if (windowId === window.id && !ordered.has(id)) return undefined;
      }
    }
    const visible: VisiblePane[] = [];
    for (const { id, geometry } of panes) {
      if (geometry === undefined) return undefined;
      if (onScreen(view, geometry)) {
        visible.push({
          pane: this.model.paneOf(id),
          cell: placement(view, geometry),
        });
      }
    }
    return visible;
  }

  // [LAW:one-source-of-truth] What it shows: its session's current window,
  //   once listed, and its view of that window, null while it shows nothing
  //   and undefined until the view, and its session's status lines, are
  //   reported.
  private get shown():
    | {
        readonly window: CurrentWindow;
        readonly view: ClientView | null | undefined;
      }
    | undefined {
    // Every input is read before any is judged (see activePane).
    const listed = this.listed;
    const window =
      listed && currentWindow(this.model.listing, listed.sessionId);
    const status =
      listed === undefined || listed.view === null
        ? undefined
        : this.model.fields.status.get(listed.sessionId);
    if (listed === undefined || window === undefined) return undefined;
    if (listed.view === null) return { window, view: null };
    const viewed = listed.view.window;
    const view =
      status && viewed?.id === window.id && viewed.offset
        ? {
            width: listed.view.width,
            height: listed.view.height,
            ...viewed.offset,
            status,
          }
        : undefined;
    return { window, view };
  }
}

/** A client of the server other than the model's own. */
export type Client = TerminalClient | ControlClient;

// src/mobx/entities.ts
// Sessions, windows, panes and clients: each a view, by id, of what the
// model's feeds report.

import { compareShallow, computed, computedStruct, makeObservable } from "mobx";
import type { PaneRect } from "../window-terminal/engine/window-model.js";
import type { PaneTarget } from "../panes.js";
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
import type { Owner } from "./records.js";
import type { Screen } from "./screen.js";
import type { VariableName } from "./variable.js";

/** What an entity reads from the model it belongs to. */
export interface Model {
  readonly listing: Listing | undefined;
  readonly awaitingListing: boolean;
  readonly listedClients: ListedClients | undefined;
  readonly fields: Fields;
  /** `#{name}` for one owner's id. */
  variable(owner: Owner, name: VariableName, id: number): string | undefined;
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
  preview(paneId: number): PanePreview;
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
    return this.listed?.name;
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
    const current = currentWindow(this.model.listing, this.id);
    return current && this.model.windowOf(current.id);
  }

  /** `#{name}` evaluated for this session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("session", name, this.id);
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

  private get listed() {
    return this.model.listing?.windows.get(this.id);
  }

  get name(): string | undefined {
    return this.model.fields.windowName.get(this.id);
  }

  get panes(): readonly Pane[] | undefined {
    return this.listed?.paneIds.map((id) => this.model.paneOf(id));
  }

  get activePane(): Pane | undefined {
    const listed = this.listed;
    return listed && this.model.pane(listed.activePaneId);
  }

  /** Whether a pane is zoomed, so the window shows only that pane. */
  get zoomed(): boolean | undefined {
    const layout = this.model.fields.layout.get(this.id);
    return layout && layout.zoomed !== null;
  }

  /** The pane filling the window, null for a split, undefined until known. */
  get zoomedPane(): Pane | null | undefined {
    const id = this.model.fields.layout.get(this.id)?.zoomed;
    return id == null ? id : this.model.paneOf(id);
  }

  get width(): number | undefined {
    return this.model.fields.layout.get(this.id)?.width;
  }

  get height(): number | undefined {
    return this.model.fields.layout.get(this.id)?.height;
  }

  /** The sessions the window is linked to. */
  get sessions(): readonly Session[] | undefined {
    return this.listed?.sessionIds.map((id) => this.model.sessionOf(id));
  }

  /** `#{name}` evaluated for this window, as linked in its first session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("window", name, this.id);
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

  get window(): Window | undefined {
    const windowId = this.model.listing?.panes.get(this.id);
    return windowId === undefined ? undefined : this.model.windowOf(windowId);
  }

  /** Its cell in the window, null when hidden by zoom, undefined until known. */
  get visibleBounds(): PaneRect | null | undefined {
    const listing = this.model.listing;
    const layouts = this.model.fields.layout;
    // A zoom can identify a newly split pane before the next listing.
    const id =
      listing?.panes.get(this.id) ??
      (this.model.awaitingListing
        ? layouts.findKnown((layout) => layout.cells.has(this.id))
        : undefined);
    if (id === undefined) return undefined;
    const layout = layouts.get(id);
    const cell = layout?.cells.get(this.id);
    if (!layout || !cell) return undefined;
    return layout.zoomed === null || layout.zoomed === this.id ? cell : null;
  }

  /** Observe this pane's screen and coverage together, even after it disappears. */
  get preview(): PanePreview {
    return this.model.preview(this.id);
  }

  /** Its usable terminal, which borders and scrollbars can shrink inside the cell. */
  get geometry(): PaneGeometry | undefined {
    return this.model.fields.geometry.get(this.id);
  }

  /** The mode it is in (`copy-mode`, `tree-mode`, …), or null for none. */
  get mode(): string | null | undefined {
    return this.model.fields.mode.get(this.id);
  }

  get title(): string | undefined {
    return this.model.fields.title.get(this.id);
  }

  get currentCommand(): string | undefined {
    return this.model.fields.command.get(this.id);
  }

  /** Its process's working directory, or null when tmux cannot read it. */
  get currentPath(): string | null | undefined {
    return this.model.fields.path.get(this.id);
  }

  /** The reported pane state. Terminal closure can precede process exit. */
  get process(): PaneProcessStatus | undefined {
    return this.model.fields.process.get(this.id)?.status;
  }

  /** Its process's pid, or null when no process of it runs. */
  get pid(): number | null | undefined {
    const process = this.process;
    return process && (process.state === "running" ? process.pid : null);
  }

  /** How its process ended, or null while tmux has no status for it. */
  get exit(): PaneExit | null | undefined {
    return this.model.fields.process.get(this.id)?.exit;
  }

  /** Its terminal's path, or null when it has none. */
  get tty(): string | null | undefined {
    return this.model.fields.tty.get(this.id);
  }

  get cursor(): Cursor | undefined {
    return this.model.fields.cursor.get(this.id);
  }

  /** `#{name}` evaluated for this pane, as linked in its first session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("pane", name, this.id);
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
 * reported, null while the client shows nothing. The cell is outside the
 * terminal for a pane scrolled out of view.
 */
export type ActivePane = { readonly paneId: number } & (
  | { readonly pane: undefined; readonly cell: undefined }
  | { readonly pane: Pane; readonly cell: Cell | null | undefined }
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
  }

  protected get listed(): Listed<K> | undefined {
    const listed = this.model.listedClients?.get(this.key);
    // The key holds the kind, so this only narrows the type.
    return listed !== undefined && isKind(listed, this.kind)
      ? listed
      : undefined;
  }

  get session(): Session | undefined {
    const listed = this.listed;
    return listed && this.model.session(listed.sessionId);
  }

  /** Its terminal's path, or null when it has none. */
  get tty(): string | null | undefined {
    return this.listed?.tty;
  }

  /** tmux's flags for it (`attached`, `focused`, `read-only`, …). */
  get flags(): readonly string[] | undefined {
    return this.listed?.flags;
  }

  /** `#{name}` evaluated for this client, in its own session. */
  variable(name: VariableName): string | undefined {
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

  /** Its terminal's width, or null while it shows nothing. */
  get width(): number | null | undefined {
    const listed = this.listed;
    return listed && (listed.view?.width ?? null);
  }

  /** Its terminal's height, or null while it shows nothing. */
  get height(): number | null | undefined {
    const listed = this.listed;
    return listed && (listed.view?.height ?? null);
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
    const geometry =
      paneId === undefined || shown?.view === null
        ? undefined
        : this.model.fields.geometry.get(paneId);
    if (shown === undefined || paneId === undefined) return undefined;
    const pane = this.model.pane(paneId);
    if (pane === undefined) return { paneId, pane, cell: undefined };
    const { view } = shown;
    const cell =
      view === null ? null : view && geometry && placement(view, geometry);
    return { paneId, pane, cell };
  }

  /** The panes on its terminal, each with where its top left is. */
  get visiblePanes(): readonly VisiblePane[] | undefined {
    // Every input is read before any is judged (see activePane).
    const shown = this.shown;
    if (shown?.view === null) return [];
    const layout = shown && this.model.fields.layout.get(shown.window.id);
    const panes = shown?.window.listed.paneIds.map((id) => ({
      id,
      geometry: this.model.fields.geometry.get(id),
    }));
    if (
      shown?.view === undefined ||
      layout === undefined ||
      panes === undefined
    ) {
      return undefined;
    }
    const { view } = shown;
    const visible: VisiblePane[] = [];
    // The corresponding active-pane notification can arrive separately.
    const shownPanes = panes.filter(
      ({ id }) => layout.zoomed === null || id === layout.zoomed,
    );
    for (const { id, geometry } of shownPanes) {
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
    const view =
      status && listed.view.windowId === window.id
        ? { ...listed.view, status }
        : undefined;
    return { window, view };
  }
}

/** A client of the server other than the model's own. */
export type Client = TerminalClient | ControlClient;

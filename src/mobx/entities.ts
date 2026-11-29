// src/mobx/entities.ts
// Sessions, windows, panes and clients: each a view, by id, of what the
// model's feeds report.

import type { BytesSink } from "../pane-output.js";
import type { PaneProcessStatus } from "../protocol/pane-process.js";
import type { PaneGeometry } from "../protocol/types.js";
import {
  clientKey,
  currentWindow,
  type Cursor,
  type Fields,
  type ListedClient,
  type Listing,
  type Owner,
  type PaneExit,
} from "./feeds.js";
import {
  onScreen,
  placement,
  type Cell,
  type ClientView,
} from "./placement.js";
import type { Screen } from "./screen.js";
import type { VariableName } from "./variable.js";

/** What an entity reads from the model it belongs to. */
export interface Model {
  readonly listing: Listing | undefined;
  readonly listedClients: ReadonlyMap<number, ListedClient> | undefined;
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
  content(paneId: number): PaneContent | undefined;
}

// [LAW:one-source-of-truth] An entity holds its id and nothing else of its
//   own: every value is read from the listing or a feed, so no entity can
//   disagree with them.

/** A window as linked into a session, at its index there. */
export interface SessionWindow {
  readonly index: number;
  readonly window: Window;
}

/** A tmux session. Every value is undefined until tmux reports it. */
export class Session {
  constructor(
    readonly id: number,
    private readonly model: Model,
  ) {}

  private get listed() {
    return this.model.listing?.sessions.get(this.id);
  }

  get name(): string | undefined {
    return this.listed?.name;
  }

  /** Its windows, in index order. */
  get windows(): readonly SessionWindow[] | undefined {
    return this.listed?.links.map(({ index, windowId }) => ({
      index,
      window: this.model.windowOf(windowId),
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
  ) {}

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
    return this.model.fields.windowSize.get(this.id)?.zoomed;
  }

  get width(): number | undefined {
    return this.model.fields.windowSize.get(this.id)?.width;
  }

  get height(): number | undefined {
    return this.model.fields.windowSize.get(this.id)?.height;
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

/** A pane's screen and output. */
export interface PaneContent {
  readonly screen: Screen;
  /**
   * Hand `sink` the pane's output, as tmux writes it, until the returned
   * function is called.
   */
  output(sink: BytesSink): () => void;
}

/** A tmux pane. Every value is undefined until tmux reports it. */
export class Pane {
  constructor(
    readonly id: number,
    private readonly model: Model,
  ) {}

  get window(): Window | undefined {
    const windowId = this.model.listing?.panes.get(this.id);
    return windowId === undefined ? undefined : this.model.windowOf(windowId);
  }

  /** Its place and size in its window. */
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

  /** Whether its process runs, with its pid, has exited, or never was. */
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
 * reported. The cell is outside the terminal for a pane scrolled out of view.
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
  }

  protected get listed(): Listed<K> | undefined {
    const listed = this.model.listedClients?.get(this.pid);
    return listed !== undefined &&
      clientKey(listed) === this.key &&
      isKind(listed, this.kind)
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
    //   would wait a report for each in turn instead of one for all.
    const listed = this.listed;
    const current =
      listed && currentWindow(this.model.listing, listed.sessionId);
    const paneId = current?.listed.activePaneId;
    const view = listed && current && this.view(listed, current.id);
    const geometry =
      paneId === undefined ? undefined : this.model.fields.geometry.get(paneId);
    if (paneId === undefined) return undefined;
    const pane = this.model.pane(paneId);
    if (pane === undefined) return { paneId, pane, cell: undefined };
    const cell = view && geometry && placement(view, geometry);
    return { paneId, pane, cell: cell ?? undefined };
  }

  /** The panes on its terminal, each with where its top left is. */
  get visiblePanes(): readonly VisiblePane[] | undefined {
    // Every input is read before any is judged (see activePane).
    const listed = this.listed;
    const current =
      listed && currentWindow(this.model.listing, listed.sessionId);
    const view = listed && current && this.view(listed, current.id);
    const size = current && this.model.fields.windowSize.get(current.id);
    const panes = current?.listed.paneIds.map((id) => ({
      id,
      geometry: this.model.fields.geometry.get(id),
    }));
    if (
      current === undefined ||
      view === undefined ||
      size === undefined ||
      panes === undefined
    ) {
      return undefined;
    }
    if (view === null) return [];
    const visible: VisiblePane[] = [];
    // [LAW:dataflow-not-control-flow] A zoomed window shows its active pane
    //   only: one predicate, true of every pane of a window that is not.
    const shown = panes.filter(
      ({ id }) => !size.zoomed || id === current.listed.activePaneId,
    );
    for (const { id, geometry } of shown) {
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

  // What it shows of window `windowId`: null while it shows nothing, and
  // undefined until its view of that window, and its session's status
  // lines, are reported.
  private view(
    listed: Listed<"terminal">,
    windowId: number,
  ): ClientView | null | undefined {
    if (listed.view === null) return null;
    const status = this.model.fields.status.get(listed.sessionId);
    return status && listed.view.windowId === windowId
      ? { ...listed.view, status }
      : undefined;
  }
}

/** A client of the server other than the model's own. */
export type Client = TerminalClient | ControlClient;

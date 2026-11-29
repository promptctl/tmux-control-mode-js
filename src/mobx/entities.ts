// src/mobx/entities.ts
// Sessions, windows, panes and clients: each a view, by id, of what the
// model's feeds report.

import type { BytesSink } from "../pane-output.js";
import type { Feed } from "./feed.js";
import type {
  Cursor,
  ListedClient,
  Listing,
  Owner,
  PaneGeometry,
  PaneProcessState,
  StatusLines,
  WindowSize,
} from "./feeds.js";
import {
  onScreen,
  placement,
  type Cell,
  type ClientView,
} from "./placement.js";
import type { Screen } from "./screen.js";
import type { VariableName } from "./variable.js";

/** The feeds of every field group. */
export interface Fields {
  readonly geometry: Feed<PaneGeometry>;
  readonly cursor: Feed<Cursor>;
  readonly process: Feed<PaneProcessState>;
  readonly title: Feed<string>;
  readonly command: Feed<string>;
  readonly path: Feed<string>;
  readonly pid: Feed<number | null>;
  readonly tty: Feed<string>;
  readonly mode: Feed<string | null>;
  readonly windowName: Feed<string>;
  readonly windowSize: Feed<WindowSize>;
  readonly status: Feed<StatusLines>;
  readonly activity: Feed<number>;
}

/** What an entity reads from the model it belongs to. */
export interface Model {
  readonly listing: Listing | undefined;
  readonly listedClients: ReadonlyMap<number, ListedClient> | undefined;
  readonly fields: Fields;
  variable(owner: Owner, name: VariableName): Feed<string>;
  /** The entity for an id the listing holds. */
  sessionOf(id: number): Session;
  windowOf(id: number): Window;
  paneOf(id: number): Pane;
  /** The entity, while the listing holds its id. */
  window(id: number): Window | undefined;
  pane(id: number): Pane | undefined;
  session(id: number): Session | undefined;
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
    const listed = this.listed;
    return listed && this.model.window(listed.currentWindowId);
  }

  /** `#{name}` evaluated for this session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("session", name).get(this.id);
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
    return this.model.variable("window", name).get(this.id);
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

  /** Its process's working directory; empty when tmux cannot read it. */
  get currentPath(): string | undefined {
    return this.model.fields.path.get(this.id);
  }

  /** Its process's pid, or null when it has no process. */
  get pid(): number | null | undefined {
    return this.model.fields.pid.get(this.id);
  }

  get tty(): string | undefined {
    return this.model.fields.tty.get(this.id);
  }

  get process(): PaneProcessState | undefined {
    return this.model.fields.process.get(this.id);
  }

  get cursor(): Cursor | undefined {
    return this.model.fields.cursor.get(this.id);
  }

  /** `#{name}` evaluated for this pane, as linked in its first session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("pane", name).get(this.id);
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
  abstract readonly kind: K;

  constructor(
    readonly name: string,
    readonly pid: number,
    protected readonly model: Model,
  ) {}

  protected get listed(): Listed<K> | undefined {
    const listed = this.model.listedClients?.get(this.pid);
    return listed !== undefined &&
      listed.name === this.name &&
      isKind(listed, this.kind)
      ? listed
      : undefined;
  }

  get session(): Session | undefined {
    const listed = this.listed;
    return listed && this.model.session(listed.sessionId);
  }

  /** Its terminal's path, empty when it has none. */
  get tty(): string | undefined {
    return this.listed?.tty;
  }

  /** tmux's flags for it (`attached`, `focused`, `read-only`, …). */
  get flags(): readonly string[] | undefined {
    return this.listed?.flags;
  }

  /** `#{name}` evaluated for this client, in its own session. */
  variable(name: VariableName): string | undefined {
    return this.model.variable("client", name).get(this.pid);
  }
}

/** A client in control mode. */
export class ControlClient extends ClientBase<"control"> {
  readonly kind = "control";
}

/** A client on a terminal. */
export class TerminalClient extends ClientBase<"terminal"> {
  readonly kind = "terminal";

  get width(): number | undefined {
    return this.listed?.width;
  }

  get height(): number | undefined {
    return this.listed?.height;
  }

  /** Whether tmux flags it focused. */
  get focused(): boolean | undefined {
    return this.listed?.flags.includes("focused");
  }

  /** When it last had input from its terminal, in seconds since the epoch. */
  get activity(): number | undefined {
    return this.model.fields.activity.get(this.pid);
  }

  /** The pane its window has active, by id. */
  get activePaneId(): number | undefined {
    return this.currentWindow()?.listed.activePaneId;
  }

  /** The panes on its terminal, each with where its top left is. */
  get visiblePanes(): readonly VisiblePane[] | undefined {
    // [LAW:dataflow-not-control-flow] Every input is read before any is
    //   judged: a value is observed only once read, so judging one first
    //   would wait a report for each in turn instead of one for all.
    const window = this.currentWindow();
    const view = this.view();
    const size = window && this.model.fields.windowSize.get(window.id);
    const panes = window?.listed.paneIds.map((id) => ({
      id,
      geometry: this.model.fields.geometry.get(id),
    }));
    if (
      window === undefined ||
      view === undefined ||
      size === undefined ||
      panes === undefined
    ) {
      return undefined;
    }
    const shown = size.zoomed
      ? panes.filter(({ id }) => id === window.listed.activePaneId)
      : panes;
    const visible: VisiblePane[] = [];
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

  private currentWindow() {
    const listing = this.model.listing;
    const session = this.listed && listing?.sessions.get(this.listed.sessionId);
    const listed = session && listing?.windows.get(session.currentWindowId);
    return session && listed && { id: session.currentWindowId, listed };
  }

  private view(): ClientView | undefined {
    const listed = this.listed;
    const status = listed && this.model.fields.status.get(listed.sessionId);
    return listed && status && { ...listed, status };
  }
}

/** A client of the server other than the model's own. */
export type Client = TerminalClient | ControlClient;

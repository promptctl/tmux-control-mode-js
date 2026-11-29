// src/mobx/registry.ts
// The model's entities: one per id, made when first asked for, and dropped
// once tmux no longer lists the id.

import { paneScope } from "../pane-output.js";
import {
  ControlClient,
  Pane,
  Session,
  TerminalClient,
  Window,
  type Client,
  type Model,
  type PaneContent,
} from "./entities.js";
import { clientKey, type ListedClient, type Listing } from "./feeds.js";
import { PaneScreen, type ScreenHost } from "./screen.js";
import type { Seam } from "./seam.js";

interface Content extends PaneContent {
  readonly screen: PaneScreen;
}

function memo<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const held = map.get(key);
  if (held !== undefined) return held;
  const made = make();
  map.set(key, made);
  return made;
}

/** One entity per id, so an entity read twice is the same object. */
export class Registry {
  private readonly sessions = new Map<number, Session>();
  private readonly windows = new Map<number, Window>();
  private readonly panes = new Map<number, Pane>();
  private readonly clients = new Map<string, Client>();
  private readonly contents = new Map<number, Content>();

  constructor(
    private readonly model: Model,
    private readonly host: ScreenHost,
    private readonly seam: Seam,
  ) {}

  session(id: number): Session {
    return memo(this.sessions, id, () => new Session(id, this.model));
  }

  window(id: number): Window {
    return memo(this.windows, id, () => new Window(id, this.model));
  }

  pane(id: number): Pane {
    return memo(this.panes, id, () => new Pane(id, this.model));
  }

  client(listed: ListedClient): Client {
    return memo(this.clients, clientKey(listed), () =>
      listed.kind === "control"
        ? new ControlClient(listed, this.model)
        : new TerminalClient(listed, this.model),
    );
  }

  content(paneId: number): PaneContent {
    return memo(this.contents, paneId, () => ({
      screen: new PaneScreen(paneId, this.host),
      output: (sink) =>
        this.seam.attachBytesSink(sink, { scope: paneScope(paneId) }),
    }));
  }

  /** Every screen made, drawing or not. */
  screens(): PaneScreen[] {
    return [...this.contents.values()].map(({ screen }) => screen);
  }

  /**
   * Drop every entity whose id the listing no longer holds: tmux never
   * reuses an id, so it is gone. A pane's content goes once its screen has
   * stopped drawing, which the reconcile that follows its last observer does.
   */
  prune(listing: Listing): void {
    for (const id of this.sessions.keys()) {
      if (!listing.sessions.has(id)) this.sessions.delete(id);
    }
    for (const id of this.windows.keys()) {
      if (!listing.windows.has(id)) this.windows.delete(id);
    }
    for (const id of this.panes.keys()) {
      if (!listing.panes.has(id)) this.panes.delete(id);
    }
    for (const [id, { screen }] of this.contents) {
      if (!listing.panes.has(id) && !screen.drawing) this.contents.delete(id);
    }
  }

  /** Drop every client the clients report no longer lists. */
  pruneClients(listed: ReadonlyMap<number, ListedClient>): void {
    const keys = new Set([...listed.values()].map(clientKey));
    for (const key of this.clients.keys()) {
      if (!keys.has(key)) this.clients.delete(key);
    }
  }
}

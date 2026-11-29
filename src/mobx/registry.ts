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
import {
  clientKey,
  type ListedClient,
  type ListedClients,
  type Listing,
} from "./feeds.js";
import { PaneScreen, type ScreenHost } from "./screen.js";
import type { Seam } from "./seam.js";

interface Content extends PaneContent {
  readonly screen: PaneScreen;
}

// [LAW:single-enforcer] An entity goes once tmux no longer lists its id.
function keepListed<K>(
  entries: Map<K, unknown>,
  listed: { has(key: K): boolean },
): void {
  for (const key of entries.keys()) {
    if (!listed.has(key)) entries.delete(key);
  }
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
   * reuses an id, so it is gone, and a gone pane's screen stops drawing.
   */
  prune(listing: Listing): void {
    keepListed(this.sessions, listing.sessions);
    keepListed(this.windows, listing.windows);
    keepListed(this.panes, listing.panes);
    for (const [id, { screen }] of this.contents) {
      if (!listing.panes.has(id)) screen.stop();
    }
    keepListed(this.contents, listing.panes);
  }

  /** Drop every client the clients report no longer lists. */
  pruneClients(listed: ListedClients): void {
    keepListed(this.clients, listed);
  }
}

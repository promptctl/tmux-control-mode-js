// src/mobx/registry.ts
// The model's entities: one per id, made when first asked for, and dropped
// once tmux no longer lists the id.

import type { TerminalConnection } from "../window-terminal/engine/pane-stream.js";
import { when } from "mobx";
import { memo } from "./memo.js";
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

interface Content extends PaneContent {
  readonly screen: PaneScreen;
  readonly releases: Map<() => void, TerminalConnection>;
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

  /** Pruning a pane is final, even while some other pane awaits a listing. */
  hasPane(pane: Pane): boolean {
    return this.panes.get(pane.id) === pane;
  }

  client(listed: ListedClient): Client {
    return memo(this.clients, clientKey(listed), () =>
      listed.kind === "control"
        ? new ControlClient(listed, this.model)
        : new TerminalClient(listed, this.model),
    );
  }

  content(paneId: number): Content {
    return memo(this.contents, paneId, () => {
      const releases = new Map<() => void, TerminalConnection>();
      return {
        releases,
        screen: new PaneScreen(paneId, this.host),
        output: (sink) => {
          const source = this.host.connectionFor(paneId);
          if (!source) {
            sink.end();
            return () => undefined;
          }
          const detach = source.attachBytesSink(sink, {
            scope: paneScope(paneId),
          });
          // [LAW:no-ambient-temporal-coupling] A sink owns its demand even
          // after the reaction that found the pane has stopped. A change
          // of source ends this byte stream rather than hiding a gap.
          const release = () => {
            releases.delete(release);
            stop();
            detach();
          };
          const stop = when(
            () => this.host.connectionFor(paneId) !== source,
            () => {
              releases.delete(release);
              detach();
            },
          );
          releases.set(release, source);
          return release;
        },
      };
    });
  }

  // [LAW:no-ambient-temporal-coupling] A session switch and its reverse
  // in the same chunk still leave a gap for panes the client stopped seeing.
  sessionChanged(primary: TerminalConnection, id: number): void {
    if (!this.contents.size) return;
    const listing = this.model.listing;
    for (const [pane, { screen, releases }] of this.contents) {
      const windowId = listing?.panes.get(pane);
      if (
        windowId === undefined ||
        listing?.windows.get(windowId)?.sessionIds.includes(id)
      )
        continue;
      screen.lost(primary);
      for (const [release, source] of releases)
        if (source === primary) release();
    }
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

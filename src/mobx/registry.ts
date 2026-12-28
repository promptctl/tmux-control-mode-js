// src/mobx/registry.ts
// The model's entities: one per id, made when first asked for, and dropped
// once tmux no longer lists the id.

import type { TerminalConnection } from "../window-terminal/engine/pane-stream.js";
import { createAtom, when, type IAtom } from "mobx";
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

  // [LAW:single-enforcer] A saved reference can outlive its membership.
  // Retire its fields without subscribing each field to all listing changes.
  private readonly lifetimes = new WeakMap<object, IAtom>();

  holds(entity: Pane | Window): boolean {
    const entries = entity instanceof Pane ? this.panes : this.windows;
    if (entries.get(entity.id) !== entity) return false;
    let lifetime = this.lifetimes.get(entity);
    if (!lifetime) {
      lifetime = createAtom("tmux resource");
      this.lifetimes.set(entity, lifetime);
    }
    lifetime.reportObserved();
    return true;
  }

  private keepListed<K, T extends object>(
    entries: Map<K, T>,
    listed: { has(key: K): boolean },
    named?: ReadonlySet<K>,
  ): void {
    for (const [key, entity] of entries) {
      if (listed.has(key) || named?.has(key)) continue;
      entries.delete(key);
      this.lifetimes.get(entity)?.reportChanged();
    }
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
        listing?.windows.get(windowId)?.sessionIds?.includes(id)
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
    // [LAW:no-ambient-temporal-coupling] An older read can establish some
    // membership and still lack the child named by a later switch. Keep
    // that entity through the next read without adding it to an ordered list.
    let currentWindows: Set<number> | undefined;
    if (this.model.awaitingListing) {
      for (const { currentWindowId: id } of listing.sessions.values()) {
        if (id !== undefined && !listing.windows.has(id))
          (currentWindows ??= new Set()).add(id);
      }
    }
    this.keepListed(this.sessions, listing.sessions);
    this.keepListed(this.windows, listing.windows, currentWindows);
    this.keepListed(this.panes, listing.panes);
    for (const [id, { screen }] of this.contents) {
      if (!listing.panes.has(id)) screen.stop();
    }
    this.keepListed(this.contents, listing.panes);
  }

  /** Drop every client the clients report no longer lists. */
  pruneClients(listed: ListedClients): void {
    this.keepListed(this.clients, listed);
  }
}

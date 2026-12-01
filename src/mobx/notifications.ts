// src/mobx/notifications.ts
// What each event the model hears writes: its connection, its own session,
// a report, or a fact a notification moves before the next report of it.

import { runInAction } from "mobx";
import type { TmuxClient } from "../client.js";
import type { ConnectionState } from "../connection-state.js";
import type { TmuxEventMap } from "../emitter.js";
import { latin1ToText } from "../protocol/byte-codec.js";
import { paneNumber } from "../window-terminal/ids.js";
import {
  layoutPanes,
  type LaidOut,
  type LayoutPane,
} from "../window-terminal/engine/window-model.js";
import type { Feed } from "./feed.js";
import type { ListedClients, Listing } from "./feeds.js";

/** What the model's events write into. */
export interface Writes {
  connection(state: ConnectionState): void;
  /** The session the model's own client is attached to. */
  ownSession(sessionId: number): void;
  /** A subscription's report, for the feed that holds it. */
  report(name: string, value: string): void;
  readonly listing: Feed<Listing, 0>;
  readonly clients: Feed<ListedClients, 0>;
  readonly windowNames: Feed<string>;
  /** tmux laid a window's panes out again: each pane's cell, or why not. */
  layout(windowId: number, laid: LaidOut): void;
}

// One entry of a map, edited; undefined when the map has none for `key`.
function editEntry<K, V>(
  map: ReadonlyMap<K, V>,
  key: K,
  edit: (entry: V) => V,
): ReadonlyMap<K, V> | undefined {
  const entry = map.get(key);
  return entry === undefined ? undefined : new Map(map).set(key, edit(entry));
}

// Whether `listing` places exactly `panes` in window `windowId`.
function places(
  listing: Listing,
  windowId: number,
  panes: readonly LayoutPane[],
): boolean {
  const listed = listing.windows.get(windowId)?.paneIds ?? [];
  return (
    listed.length === panes.length &&
    panes.every(({ id }) => listed.includes(paneNumber(id)))
  );
}

/**
 * Write every event the model hears, each in an action, until the returned
 * function is called.
 */
// [LAW:one-source-of-truth] A notification writes its fact into the one
//   value whose reports hold it, at the one entry it names. A value it
//   cannot so edit, one that lacks what it names or holds more it moves, is
//   read again whole: a half-edited value is one no report of tmux's could be.
export function listen(client: TmuxClient, writes: Writes): () => void {
  const offs: (() => void)[] = [];
  const on = <K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void => {
    const inAction = (ev: TmuxEventMap[K]): void =>
      runInAction(() => handler(ev));
    client.on(event, inAction);
    offs.push(() => client.off(event, inAction));
  };
  // The listing as a notification leaves it, undefined when it lacks what
  // the notification names.
  const editListing = (
    edit: (listing: Listing) => Listing | undefined,
  ): void => {
    const listing = writes.listing.get(0);
    const edited = listing && edit(listing);
    if (edited === undefined) writes.listing.want([0]);
    else writes.listing.set(0, edited);
  };
  // What a client shows, its session and its view of that session's current
  // window, moved by a notification that names no view.
  const viewsMoved = (): void => writes.clients.want([0]);
  // tmux moves the view of each terminal client showing a window, offset
  // and all, as it lays the window out or changes its active pane (3.8
  // `window_set_active_pane`, `tty_update_window_offset`).
  const windowViewsMoved = (windowId: number): void => {
    const clients = writes.clients.get(0);
    if (
      clients &&
      [...clients.values()].some(
        (client) =>
          client.kind === "terminal" && client.view?.windowId === windowId,
      )
    ) {
      viewsMoved();
    }
  };

  on("connection-state", (ev) => writes.connection(ev.state));
  on("session-changed", (ev) => writes.ownSession(ev.sessionId));
  on("subscription-changed", (ev) => writes.report(ev.name, ev.value));
  on("window-pane-changed", ({ windowId, paneId }) => {
    editListing((listing) => {
      if (listing.panes.get(paneId) !== windowId) return undefined;
      const windows = editEntry(listing.windows, windowId, (window) => ({
        ...window,
        activePaneId: paneId,
      }));
      return windows && { ...listing, windows };
    });
    windowViewsMoved(windowId);
  });
  on("session-window-changed", ({ sessionId, windowId }) => {
    editListing((listing) => {
      const links = listing.sessions.get(sessionId)?.links;
      if (!links?.some((link) => link.windowId === windowId)) return undefined;
      const sessions = editEntry(listing.sessions, sessionId, (session) => ({
        ...session,
        currentWindowId: windowId,
      }));
      return sessions && { ...listing, sessions };
    });
    const clients = writes.clients.get(0);
    if (
      clients &&
      [...clients.values()].some((c) => c.sessionId === sessionId)
    ) {
      viewsMoved();
    }
  });
  on("session-renamed", ({ sessionId, name }) =>
    editListing((listing) => {
      const sessions = editEntry(listing.sessions, sessionId, (session) => ({
        ...session,
        name: latin1ToText(name),
      }));
      return sessions && { ...listing, sessions };
    }),
  );
  const renamed = ({ windowId, name }: { windowId: number; name: string }) =>
    writes.windowNames.set(windowId, latin1ToText(name));
  on("window-renamed", renamed);
  on("unlinked-window-renamed", renamed);
  on("client-session-changed", ({ sessionId }) => {
    if (!writes.listing.get(0)?.sessions.has(sessionId)) {
      writes.listing.want([0]);
    }
    viewsMoved();
  });
  on("layout-change", (ev) => {
    const laid = layoutPanes(ev);
    writes.layout(ev.windowId, laid);
    windowViewsMoved(ev.windowId);
    // A layout names every pane of its window, so a listing that places
    // others there, as after a split that left the active pane alone, is
    // read again whole.
    const listing = writes.listing.get(0);
    if (
      laid.kind === "laid-out" &&
      (listing === undefined || !places(listing, ev.windowId, laid.panes))
    ) {
      writes.listing.want([0]);
    }
  });
  return () => {
    for (const off of offs) off();
  };
}

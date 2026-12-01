// src/mobx/notifications.ts
// What each event the model hears writes: its connection, its own session,
// a report, or a fact a notification moves before the next report of it.

import { runInAction } from "mobx";
import type { TmuxClient } from "../client.js";
import type { ConnectionState } from "../connection-state.js";
import type { TmuxEventMap } from "../emitter.js";
import { latin1ToText } from "../protocol/byte-codec.js";
import {
  layoutPanes,
  type LaidOut,
} from "../window-terminal/engine/window-model.js";
import type { Feed } from "./feed.js";
import type { ListedClients, Listing } from "./feeds.js";
import type { StreamOrder } from "./stream-order.js";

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

/**
 * Write every event the model hears, in the order tmux wrote it, until the
 * returned function is called. All one read of tmux's output delivers is
 * one action, so a reaction sees a moment whole.
 */
// [LAW:one-source-of-truth] A notification writes its fact into the one
//   value whose reports hold it, at the one entry it names. A value it
//   cannot so edit, one that lacks what it names or holds more it moves, is
//   read again whole: a half-edited value is one no report of tmux's could be.
export function listen(
  client: Pick<TmuxClient, "on" | "off" | "wrapBatches">,
  order: StreamOrder,
  writes: Writes,
): () => void {
  const offs: (() => void)[] = [client.wrapBatches((run) => runInAction(run))];
  const on = <K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void => {
    const heard = (ev: TmuxEventMap[K]): void => order.hear(() => handler(ev));
    client.on(event, heard);
    offs.push(() => client.off(event, heard));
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

  on("connection-state", (ev) => writes.connection(ev.state));
  on("session-changed", (ev) => writes.ownSession(ev.sessionId));
  on("subscription-changed", (ev) => writes.report(ev.name, ev.value));
  on("window-pane-changed", ({ windowId, paneId }) =>
    editListing((listing) => {
      if (listing.panes.get(paneId) !== windowId) return undefined;
      const windows = editEntry(listing.windows, windowId, (window) => ({
        ...window,
        activePaneId: paneId,
      }));
      return windows && { ...listing, windows };
    }),
  );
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
  on("layout-change", (ev) => writes.layout(ev.windowId, layoutPanes(ev)));
  return () => {
    for (const off of offs) off();
  };
}

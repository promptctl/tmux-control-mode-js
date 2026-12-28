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
 * Write every event the model hears until the returned function is called.
 * The current chunk wrapper can hide a change and its reversal from
 * reactions when both notifications arrive in the same read.
 */
// [LAW:one-source-of-truth] Write each reported fact where observers read
//   it. A query can fill in missing details, but its answer describes the
//   time of the read. It cannot stand in for the notification.
export function listen(
  client: Pick<TmuxClient, "on" | "off" | "wrapBatches">,
  writes: Writes,
): () => void {
  // [LAW:single-enforcer] This wrapper determines when reactions run.
  // A read boundary says nothing about which facts changed together.
  // See DIRECTION.md, “Prove delivery at the observer”.
  const offs = [client.wrapBatches((run) => runInAction(run))];
  const on = <K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void => {
    client.on(event, handler);
    offs.push(() => client.off(event, handler));
  };
  // The listing as a notification leaves it, undefined when it lacks what
  // the notification names.
  const editListing = (
    edit: (listing: Listing) => Listing | undefined,
  ): void => {
    const listing = writes.listing.get(0);
    const edited = listing && edit(listing);
    if (edited === undefined) writes.listing.invalidate(0);
    else writes.listing.set(0, edited);
  };
  // What a client shows, its session and its view of that session's current
  // window, moved by a notification that names no view: a client's session,
  // a session's current window, or a window's active pane, after which tmux
  // moves the view of each client showing that window, offset and all (3.8
  // `window_set_active_pane`, `tty_update_window_offset`). The read answers
  // whichever clients it moved.
  const viewsMoved = (): void => writes.clients.want([0]);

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
    viewsMoved();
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
    viewsMoved();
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
  on("client-session-changed", ({ clientName, sessionId }) => {
    if (!writes.listing.get(0)?.sessions.has(sessionId)) {
      writes.listing.want([0]);
    }
    // A control helper joining a session does not move a terminal.
    const name = latin1ToText(clientName);
    const clients = writes.clients.get(0);
    if (
      clients &&
      [...clients.values()].some(
        (c) =>
          c.kind === "terminal" && c.name === name && c.sessionId !== sessionId,
      )
    )
      writes.clients.invalidate(0);
    else viewsMoved();
  });
  on("client-detached", ({ clientName }) => {
    const clients = writes.clients.get(0);
    if (!clients) return;
    const name = latin1ToText(clientName);
    const remaining = new Map(
      [...clients].filter(([, client]) => client.name !== name),
    );
    if (remaining.size !== clients.size) writes.clients.set(0, remaining);
  });
  on("layout-change", (ev) => writes.layout(ev.windowId, layoutPanes(ev)));
  return () => {
    for (const off of offs) off();
  };
}

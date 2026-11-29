// src/mobx/notifications.ts
// What each event the model hears writes: its connection, its own session,
// a report, or a fact a notification moves before the next report of it.

import { runInAction } from "mobx";
import type { TmuxClient } from "../client.js";
import type { ConnectionState } from "../connection-state.js";
import type { TmuxEventMap } from "../emitter.js";
import { latin1ToText } from "../protocol/byte-codec.js";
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
 * Write every event the model hears, each in an action, until the returned
 * function is called.
 */
// [LAW:one-source-of-truth] A notification writes its fact into the one
//   value whose reports hold it, at the one entry it names. An entry the
//   value does not hold yet is left: the id is new, so the value changed, and
//   tmux's next report of it holds the fact.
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
  const editListing = (
    edit: (listing: Listing) => Listing | undefined,
  ): void => {
    const listing = writes.listing.get(0);
    const edited = listing && edit(listing);
    if (edited !== undefined) writes.listing.set(0, edited);
  };

  on("connection-state", (ev) => writes.connection(ev.state));
  on("session-changed", (ev) => writes.ownSession(ev.sessionId));
  on("subscription-changed", (ev) => writes.report(ev.name, ev.value));
  on("window-pane-changed", ({ windowId, paneId }) =>
    editListing((listing) => {
      const windows = editEntry(listing.windows, windowId, (window) => ({
        ...window,
        activePaneId: paneId,
      }));
      return windows && { ...listing, windows };
    }),
  );
  on("session-window-changed", ({ sessionId, windowId }) =>
    editListing((listing) => {
      const sessions = editEntry(listing.sessions, sessionId, (session) => ({
        ...session,
        currentWindowId: windowId,
      }));
      return sessions && { ...listing, sessions };
    }),
  );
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
  // tmux names the client only by its name, which no two clients share.
  on("client-session-changed", ({ clientName, sessionId }) => {
    const clients = writes.clients.get(0);
    const name = latin1ToText(clientName);
    const key =
      clients && [...clients].find(([, client]) => client.name === name)?.[0];
    const edited =
      clients &&
      key !== undefined &&
      editEntry(clients, key, (listed) => ({ ...listed, sessionId }));
    if (edited) writes.clients.set(0, edited);
  });
  return () => {
    for (const off of offs) off();
  };
}

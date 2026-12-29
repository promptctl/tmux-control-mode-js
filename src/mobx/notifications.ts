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
import {
  clientKey,
  UNSAMPLED_LISTING,
  type ListedClient,
  type ListedClients,
  type Listing,
} from "./feeds.js";

/** What the model's events write into. */
export interface Writes {
  connection(state: ConnectionState): void;
  /** The session the model's own client is attached to. */
  ownSession(sessionId: number, name: string | undefined): void;
  /** A name can change before the first listing arrives. */
  sessionName(sessionId: number, name: string): void;
  /** A subscription's report, for the feed that holds it. */
  report(name: string, value: string): void;
  readonly listing: Feed<Listing, 0>;
  readonly clients: Feed<ListedClients, 0>;
  readonly windowNames: Feed<string>;
  readonly modes: Feed<string | null>;
  movedPane(paneId: number, previousWindowId: number, windowId: number): void;
  /** tmux laid a window's panes out again: each pane's cell, or why not. */
  layout(windowId: number, laid: LaidOut): void;
}

type Terminal = Extract<ListedClient, { kind: "terminal" }>;

// [LAW:one-source-of-truth] An active pane change can move the offset within
// a confirmed window. Changing sessions or windows invalidates both facts.
function moved(client: ListedClient, windowId?: number): ListedClient {
  if (
    client.kind !== "terminal" ||
    !client.view ||
    (client.view.window?.id === windowId && !client.view.window?.offset)
  )
    return client;
  const window =
    windowId === undefined ? undefined : { id: windowId, offset: undefined };
  return { ...client, view: { ...client.view, window } };
}

function namedClient(clients: ListedClients | undefined, name: string) {
  if (!clients) return undefined;
  for (const client of clients.values()) {
    if (client.name === name) return client;
  }
  return undefined;
}

/**
 * Write every event the model hears until the returned function is called.
 */
// [LAW:one-source-of-truth] Write each reported fact where observers read
//   it. A query can fill in missing details, but its answer describes the
//   time of the read. It cannot stand in for the notification.
export function listen(
  client: Pick<TmuxClient, "on" | "off" | "wrapBatches">,
  writes: Writes,
): () => void {
  // [LAW:single-enforcer] One action per delivery step lets reactions
  //   see each notification and keeps all answers due together atomic.
  const offs = [client.wrapBatches((run) => runInAction(run))];
  const on = <K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void => {
    client.on(event, handler);
    offs.push(() => client.off(event, handler));
  };
  // [LAW:single-enforcer] All three notices name a real session. Its
  // windows can follow in a listing even when the client moves again first.
  const sessionNamed = (
    event: TmuxEventMap[
      | "session-changed"
      | "session-renamed"
      | "client-session-changed"],
  ): void => {
    const { sessionId, name } = event;
    const text = latin1ToText(name);
    const known = writes.listing.known(0)?.sessions.get(sessionId);
    writes.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      const session = listing.sessions.get(sessionId);
      if (session && (!text || session.name === text)) return listing;
      const sessions = new Map(listing.sessions).set(
        sessionId,
        session
          ? { ...session, name: text }
          : {
              name: text || known?.name,
              links: undefined,
              currentWindowId: undefined,
            },
      );
      return { ...listing, sessions };
    });
    if (event.type === "session-changed")
      writes.ownSession(sessionId, text || known?.name);
    else if (text) writes.sessionName(sessionId, text);
  };
  // tmux moves the view of each client showing a changed window, offset
  // and all (3.8 `window_set_active_pane`, `tty_update_window_offset`).
  const viewsMoved = (
    affected: (client: Terminal) => boolean,
    windowId?: number,
  ): void => {
    writes.clients.edit(0, (clients) => {
      if (!clients) return undefined;
      let next: Map<string, ListedClient> | undefined;
      for (const [key, client] of clients) {
        if (client.kind !== "terminal" || !affected(client)) continue;
        const updated = moved(client, windowId);
        if (updated === client) continue;
        (next ??= new Map(clients)).set(key, updated);
      }
      return next ?? clients;
    });
    writes.clients.want([0]);
  };

  on("connection-state", (ev) => writes.connection(ev.state));
  on("session-changed", sessionNamed);
  // A membership notice carries neither an id nor the direction of change.
  on("sessions-changed", () => writes.listing.want([0]));
  const windowNamed = (windowId: number) => {
    writes.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      if (listing.windows.has(windowId)) return listing;
      return {
        ...listing,
        windows: new Map(listing.windows).set(windowId, {}),
      };
    });
  };
  // [LAW:one-source-of-truth] A link notice can contradict the addressed
  // window's slots without changing any other window's known links. Keep
  // the rows for display until a fresh listing supplies the changed slots.
  const linksChanged = ({
    windowId,
    type,
  }: TmuxEventMap[
    | "window-add"
    | "unlinked-window-add"
    | "window-close"
    | "unlinked-window-close"]) => {
    const known = writes.listing.known(0)?.windows.has(windowId) === true;
    const added = type === "window-add" || type === "unlinked-window-add";
    writes.listing.edit(0, (listing) => {
      const window = listing?.windows.get(windowId);
      // An older reply can introduce a window that closed before the
      // model saw it. Withhold its slots without inventing any new rows.
      if (!window && (known || !added)) return known ? undefined : listing;
      if (window?.linksUnverified) return listing;
      const base = listing ?? UNSAMPLED_LISTING;
      return {
        ...base,
        windows: new Map(base.windows).set(windowId, {
          ...window,
          linksUnverified: true,
        }),
      };
    });
    if (known || !added) writes.listing.want([0]);
  };
  on("window-add", linksChanged);
  on("unlinked-window-add", linksChanged);
  on("window-close", linksChanged);
  on("unlinked-window-close", linksChanged);
  // tmux identifies the pane, but only a format reports the new mode.
  on("pane-mode-changed", ({ paneId }) => writes.modes.recover([paneId]));
  on("subscription-changed", (ev) => writes.report(ev.name, ev.value));
  on("window-pane-changed", ({ windowId, paneId }) => {
    const previous = writes.listing.known(0)?.panes.get(paneId);
    if (previous !== undefined && previous !== windowId)
      writes.movedPane(paneId, previous, windowId);
    writes.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      const window = listing.windows.get(windowId);
      const placed = listing.panes.get(paneId) === windowId;
      if (window?.activePaneId === paneId && placed) return listing;
      const windows = new Map(listing.windows).set(windowId, {
        ...window,
        activePaneId: paneId,
      });
      const panes = placed
        ? listing.panes
        : new Map(listing.panes).set(paneId, windowId);
      return { ...listing, windows, panes };
    });
    viewsMoved((client) => client.view?.window?.id === windowId, windowId);
  });
  on("session-window-changed", ({ sessionId, windowId }) => {
    writes.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      const session = listing.sessions.get(sessionId);
      if (
        session?.currentWindowId === windowId &&
        listing.windows.has(windowId)
      )
        return listing;
      const sessions = new Map(listing.sessions).set(sessionId, {
        ...(session ?? { name: undefined, links: undefined }),
        currentWindowId: windowId,
      });
      const windows = listing.windows.has(windowId)
        ? listing.windows
        : new Map(listing.windows).set(windowId, {});
      return { ...listing, sessions, windows };
    });
    viewsMoved((client) => client.sessionId === sessionId);
  });
  on("session-renamed", sessionNamed);
  const renamed = ({ windowId, name }: { windowId: number; name: string }) => {
    windowNamed(windowId);
    writes.windowNames.publish(windowId, latin1ToText(name));
  };
  on("window-renamed", renamed);
  on("unlinked-window-renamed", renamed);
  on("client-session-changed", (ev) => {
    sessionNamed(ev);
    const { clientName, sessionId } = ev;
    const name = latin1ToText(clientName);
    const known = namedClient(writes.clients.get(0), name);
    writes.clients.edit(0, (clients) => {
      if (!clients) return undefined;
      const client = known
        ? clients.get(clientKey(known))
        : namedClient(clients, name);
      if (!client) return known ? undefined : clients;
      if (client.sessionId === sessionId) return clients;
      const next = { ...moved(client), sessionId };
      return new Map(clients).set(clientKey(client), next);
    });
    // Only an unknown client needs identifying. A terminal that changed
    // sessions needs a new view, but a control client has none.
    if (!known || (known.kind === "terminal" && known.sessionId !== sessionId))
      writes.clients.want([0]);
  });
  on("client-detached", ({ clientName }) => {
    const name = latin1ToText(clientName);
    writes.clients.edit(
      0,
      (clients) =>
        clients &&
        new Map([...clients].filter(([, client]) => client.name !== name)),
    );
  });
  on("layout-change", (ev) => writes.layout(ev.windowId, layoutPanes(ev)));
  return () => {
    for (const off of offs) off();
  };
}

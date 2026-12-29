// src/connectors/electron/sender-registry.ts
// [LAW:decomposition] The pages that talk to main, the proxies on each, and
// each proxy's lifecycle, extracted from createMainBridge. Owns the pages
// Map, each proxy's ProxyPeer, its byte forwarder, event gating, and the event
// fan-out. The wiring shell holds no sender state.
//
// [LAW:one-source-of-truth] One `Peer` per proxy, registered with the shared
// BridgeConnection helper — the proxy is what a renderer opens and closes,
// as a socket is on the WebSocket connector, so subscriptions, size claims
// and outstanding bytes are each proxy's own. A proxy's peer ends when it
// unregisters or when its page ends: its WebContents is destroyed, navigates
// to a new document, or loses its renderer process. `release` is the only
// path that drops a peer — subscription refcount, size claim, outstanding-byte
// accounting and byte forwarder go together, in one place.
//
// [LAW:one-way-deps] This module knows nothing about the invoke pipeline. It
// defines the per-proxy record — including the `pending` set of in-flight
// invoke abort-flags — and flags them on release; the pipeline populates that
// set through `registered`. The dependency runs one way (pipeline → registry),
// and there is exactly one record per proxy, so nothing can drift.

import type { TmuxClient } from "../../client.js";
import { invoke } from "../../deliver.js";
import type { EmitterMessage } from "../../emitter.js";
import { serverScope } from "../../pane-output.js";
import { readOutputFlow } from "../../topology-router.js";
import type { BridgeConnection, Peer } from "../bridge-connection.js";
import { livePage, type LivePage } from "./page-life.js";
import {
  IPC,
  parseAckMessage,
  parseProxyId,
  type IpcMainEventLike,
  type ProxyId,
  type WebContentsLike,
} from "./types.js";

/**
 * The abort channel for one in-flight invoke. The invoke pipeline creates it,
 * adds it to the calling proxy's `pending` set, and reads `aborted` after its
 * dispatch await resolves. `SenderRegistry` flips it when the proxy's peer is
 * released mid-flight, so the pipeline returns a BRIDGE_ABORTED envelope
 * instead of delivering a result to a proxy that is gone.
 */
export interface PendingDispatch {
  aborted: boolean;
}

/**
 * Main's side of one renderer proxy. Subscription ownership, refcount and
 * outstanding-byte accounting live inside the BridgeConnection helper, keyed
 * by `peer`; this record carries only what is electron-specific.
 */
export interface ProxyPeer {
  /** The WebContents showing the proxy's page. */
  readonly wc: WebContentsLike;
  /** The proxy's address; every message main sends it names this. */
  readonly id: ProxyId;
  /** Token returned by BridgeConnection.registerPeer. */
  readonly peer: Peer;
  /** In-flight invoke dispatches the proxy made. The pipeline adds/removes
   *  entries; release flags them all aborted. */
  readonly pending: Set<PendingDispatch>;
  /** Disposer for the proxy's byte forwarder, attached with its peer. */
  readonly detachBytes: () => void;
}

/** A page a WebContents shows, and the proxies on it. */
interface PageState {
  /** Stops following the page's end, so a page whose last proxy left while
   *  it is still shown is not torn down when it later ends. */
  readonly stopWatching: () => void;
  readonly proxies: Map<ProxyId, ProxyPeer>;
}

export interface SenderRegistryDeps {
  readonly bridge: Pick<
    BridgeConnection,
    | "registerPeer"
    | "removePeer"
    | "accountOutput"
    | "ackOutput"
    | "routeEvent"
    | "deliversTo"
  >;
  readonly client: Pick<
    TmuxClient,
    "attachBytesSink" | "connectionState" | typeof readOutputFlow
  >;
}

export class SenderRegistry {
  private readonly pages = new Map<WebContentsLike, PageState>();

  constructor(private readonly deps: SenderRegistryDeps) {}

  /**
   * The ProxyPeer the page that sent `event` registered as `proxy`.
   *
   * [LAW:types-are-the-program] [LAW:no-silent-failure] Returns `undefined`
   * when the sending page has ended (see `livePage`) — its peers were
   * released with it — or never registered `proxy`. A proxy registers in its
   * constructor, and Electron delivers a frame's `send` and `invoke` in the
   * order it made them, so a live proxy's invoke always finds its peer.
   * Callers abort instead of minting a peer: one is created only by the
   * register that opens it, never by whatever a renderer names.
   */
  registered(event: IpcMainEventLike, proxy: ProxyId): ProxyPeer | undefined {
    const live = livePage(event);
    if (live === undefined) return undefined;
    return this.pages.get(live.sender)?.proxies.get(proxy);
  }

  private openPage(live: LivePage): PageState {
    const wc = live.sender;
    const page: PageState = {
      stopWatching: live.watchEnd(() => this.teardown(wc)),
      proxies: new Map(),
    };
    this.pages.set(wc, page);
    return page;
  }

  /**
   * Handle a proxy's IPC.register: open its peer — registered with the
   * bridge, with its byte forwarder attached — and send it the current
   * connection-state snapshot so a late-joining proxy has the lifecycle state
   * immediately. A repeated register keeps the peer it has.
   */
  register(event: IpcMainEventLike, rawProxy: unknown): void {
    const proxy = parseProxyId(rawProxy);
    // [LAW:no-silent-failure] exception: a register naming no proxy has no
    // one to answer, and neither has one not sent by the page shown (it has
    // ended, or a subframe sent it) — `wc.send` reaches only the main frame's
    // document.
    const live = livePage(event);
    if (proxy === null || live === undefined) return;
    const wc = live.sender;
    const page = this.pages.get(wc) ?? this.openPage(live);
    if (!page.proxies.has(proxy)) {
      page.proxies.set(proxy, this.openPeer(wc, proxy));
    }
    // [LAW:dataflow-not-control-flow] Late-joining proxies need the current
    // lifecycle state immediately, not just when the next transition happens.
    // The snapshot rides the same IPC.event channel the live transitions use,
    // addressed to this proxy alone. Current coverage initializes its router;
    // it is neither a new transition nor an event for other proxies.
    const outputFlow = this.deps.client[readOutputFlow]();
    wc.send(IPC.event, {
      to: proxy,
      msg: {
        type: "connection-state",
        state: this.deps.client.connectionState,
      },
      ...(outputFlow && { outputFlow }),
    });
  }

  private openPeer(wc: WebContentsLike, to: ProxyId): ProxyPeer {
    const peer = this.deps.bridge.registerPeer();
    // [LAW:dataflow-not-control-flow] One forwarder per proxy: the substrate's
    // SinkRegistry fans each chunk out to every proxy's sink; no per-chunk
    // broadcast loop exists in the bridge.
    const detachBytes = this.deps.client.attachBytesSink(
      {
        write: ({ paneId, data, age }): void => {
          // [LAW:no-defensive-null-guards] Trust-boundary guard: never bill
          // or send to a WebContents Electron has already destroyed (a stray
          // account could pause a pane that never acks; a send would throw).
          if (wc.isDestroyed()) return;
          // Account BEFORE the send so a synchronous ack during dispatch
          // subtracts from the right baseline.
          this.deps.bridge.accountOutput(peer, paneId, data.byteLength);
          wc.send(IPC.event, {
            to,
            msg:
              age === undefined
                ? { type: "output", paneId, data }
                : { type: "extended-output", paneId, data, age },
          });
        },
        end: (): void => {
          // No wire-level pane-end frame: pane lifecycle reaches the proxy as
          // tmux notifications on the same channel.
        },
      },
      { scope: serverScope },
    );
    return { wc, id: to, peer, pending: new Set(), detachBytes };
  }

  /**
   * Handle a proxy's IPC.ack: validate at the trust boundary and forward the
   * released byte count to the bridge's backpressure accounting for that
   * proxy's peer.
   */
  ack(event: IpcMainEventLike, rawProxy: unknown, rawAck: unknown): void {
    // An ack from a page that has ended releases nothing: its bytes were
    // released with its peers.
    const proxy = parseProxyId(rawProxy);
    const state = proxy === null ? undefined : this.registered(event, proxy);
    if (state === undefined) return;
    // [LAW:single-enforcer] Validation happens at the IPC trust boundary.
    // Bad acks from a compromised renderer are dropped silently — they can
    // only starve the proxy named, never reach tmux.
    const ack = (() => {
      try {
        return parseAckMessage(rawAck);
      } catch {
        return null;
      }
    })();
    if (ack === null) return;
    this.deps.bridge.ackOutput(state.peer, ack.paneId, ack.bytes);
  }

  /**
   * Handle a proxy's IPC.unregister: release its peer — its subscriptions,
   * size claims, outstanding bytes and in-flight invokes — and leave the
   * page's other proxies theirs. The page's last proxy takes the page with
   * it. An unregister from a page that has ended must not touch the page
   * shown now.
   */
  unregister(event: IpcMainEventLike, rawProxy: unknown): void {
    const live = livePage(event);
    const proxy = parseProxyId(rawProxy);
    if (live === undefined || proxy === null) return;
    const wc = live.sender;
    const page = this.pages.get(wc);
    const state = page?.proxies.get(proxy);
    if (page === undefined || state === undefined) return;
    page.proxies.delete(proxy);
    this.release(state);
    if (page.proxies.size === 0) this.teardown(wc);
  }

  /**
   * End a page: release every proxy's peer on it and detach its listeners.
   * Idempotent: a noop when the page is already gone, so a double-firing
   * page-end event cannot release a peer twice.
   */
  teardown(wc: WebContentsLike): void {
    const page = this.pages.get(wc);
    if (page === undefined) return;
    this.pages.delete(wc);
    page.stopWatching();
    for (const state of page.proxies.values()) this.release(state);
  }

  /** End every page (dispose path). */
  teardownAll(): void {
    for (const wc of [...this.pages.keys()]) this.teardown(wc);
  }

  /** The one path that drops a proxy's peer. */
  private release(state: ProxyPeer): void {
    // (1) Flag the proxy's in-flight invokes aborted. The TmuxClient FIFO
    //     stays intact — the underlying %begin/%end still resolves the pending
    //     entry in order — but the invoke pipeline observes the abort and
    //     returns a BRIDGE_ABORTED envelope instead of replying to a proxy
    //     that is gone.
    for (const p of state.pending) p.aborted = true;
    // (2) Detach the proxy's byte forwarder.
    state.detachBytes();
    // (3) Drop helper-side accounting + subscription refcounts in one call.
    //     bridge.removePeer fires setPaneAction(Continue) for any pane this
    //     peer's outstanding bytes were keeping paused, and unsubscribes from
    //     tmux for any subscription this peer was the last owner of.
    this.deps.bridge.removePeer(state.peer);
  }

  // -------------------------------------------------------------------------
  // Event fan-out.
  //
  // The mechanism: send a message to every proxy on IPC.event.
  // The forwarding *policy* (which messages reach which peer) is the
  // bridge's routeEvent/deliversTo; this method only fans out on its verdict.
  // [LAW:dataflow-not-control-flow]
  // -------------------------------------------------------------------------

  broadcast(msg: EmitterMessage): void {
    // A send can synchronously change registrations on any page.
    const snapshot = [...this.pages.values()].flatMap((page) => [
      ...page.proxies.values(),
    ]);
    // [LAW:single-enforcer] The bridge decides which events reach which peer;
    // the message is classified once, then checked per peer.
    const route = this.deps.bridge.routeEvent(msg);
    for (const state of snapshot) {
      const { wc, id } = state;
      if (this.pages.get(wc)?.proxies.get(id) !== state) continue;
      // [LAW:no-defensive-null-guards] isDestroyed is a trust-boundary check:
      // Electron may fire "destroyed" asynchronously, so a send could race a
      // teardown. Guarding here avoids a native crash inside wc.send.
      if (wc.isDestroyed()) {
        this.teardown(wc);
        continue;
      }
      if (!this.deps.bridge.deliversTo(state.peer, route)) continue;
      invoke(() => wc.send(IPC.event, { to: id, msg }), undefined);
    }
  }
}

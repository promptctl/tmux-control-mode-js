// src/connectors/bridge-connection.ts
// Shared ownership and event routing for Electron and WebSocket bridges.
// [LAW:one-source-of-truth] One roster admits operations, routes events, and
// starts cleanup after removing the departing peer. Resource ledgers record
// only their own claims and transitions.

import type { CommandResponse } from "../protocol/types.js";

import type { TmuxClient } from "../client.js";
import { isCrossSessionLayoutRelayFrame } from "../cross-session-layout-messages.js";
import {
  eventSubject,
  type EmitterMessage,
  type EventSubject,
  type MessageAbout,
} from "../emitter.js";

import { deliver } from "../deliver.js";
import { TmuxCommandError, TmuxProtocolError } from "../errors.js";
import type { Peer } from "./bridge-peer.js";
import { BridgeError, thrownMessage } from "./errors.js";
import { SubscriptionLedger } from "./subscription-ledger.js";
import { PeerSizes } from "./client-size-ledger.js";
import { PeerLayoutCoverage } from "./cross-session-layout-ledger.js";
import {
  BackpressureLedger,
  backpressurePolicy,
  type ResumeFailure,
} from "./backpressure-ledger.js";

export type { Peer } from "./bridge-peer.js";
export type { ResumeFailure } from "./backpressure-ledger.js";
export {
  DEFAULT_OUTPUT_HIGH_WATERMARK,
  DEFAULT_OUTPUT_LOW_WATERMARK,
} from "./backpressure-ledger.js";

export interface BridgeConnectionOptions<L extends boolean = boolean> {
  readonly client: TmuxClient;
  readonly outputHighWatermark?: number;
  readonly outputLowWatermark?: number;
  /**
   * Surface a resume failure that stranded a LIVE pane paused. REQUIRED — a
   * bridge that could silently drop such a failure must not be constructible.
   * [LAW:no-silent-failure] There is deliberately no default no-op: a default
   * would let every caller reintroduce the swallowed strand this seam removes.
   * The transport decides where the report goes (its own observability channel);
   * whether a host observes that channel is the host's informed choice.
   */
  readonly reportResumeFailure: (failure: ResumeFailure) => void;
  /**
   * Surface a departed peer's cross-session layout release that a live tmux
   * refused. REQUIRED for the same reason as `reportResumeFailure`.
   */
  readonly reportCoverageReleaseFailure: (error: BridgeError) => void;
  readonly reportResourceError?: (error: BridgeError) => void;
  /**
   * Whether the client's connection lifecycle ({@link LifecycleMessage})
   * crosses to peers. A transport fact: the Electron renderer mirrors the
   * main client's connection from these events; a WS peer has a connection of
   * its own and learns its state from its own socket and welcome handshake.
   */
  readonly forwardsLifecycle: L;
}

// ---------------------------------------------------------------------------
// BridgeConnection
// ---------------------------------------------------------------------------

export interface BridgeConnection<L extends boolean = boolean> {
  /** Allocate a peer token. Caller stores it and passes it back on every
   *  subsequent call referring to that peer. */
  registerPeer(): Peer;

  /** Refuse dispatch for a peer that no longer belongs to the bridge. */
  assertLive(peer: Peer): void;

  /** Drop every refcount and outstanding-byte slot this peer owned. Resumes
   *  any panes that were paused only because of this peer's lag. Idempotent
   *  — second call against an unknown peer is a no-op. */
  removePeer(peer: Peer): void;

  /**
   * Forward a `subscribeRaw` RPC through the bridge. Every helper-managed peer
   * subscribes through here, never directly through `client.subscribeRaw`.
   *
   * Behavior:
   *   - First peer to claim `name` writes the canonical `(what, format)`
   *     and forwards `client.subscribeRaw(name, what, format)` to tmux.
   *   - Subsequent peers claiming the same name with MATCHING `(what, format)`
   *     just bump the refcount; the helper synthesizes a success response so
   *     tmux is not asked twice.
   *   - A peer claiming an existing name with DIFFERENT `(what, format)`
   *     is rejected with `BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT`. Silently
   *     overwriting tmux's binding would change the wire format observed by
   *     prior subscribers — to update a subscription, unsubscribe first.
   *   - A peer re-subscribing a name it already owns with the same
   *     `(what, format)` is a no-op (refcount already includes it).
   */
  subscribeForPeer(
    peer: Peer,
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse>;

  /**
   * Forward an `unsubscribe` RPC through the bridge.
   *
   * - A peer that does not own `name` is rejected with
   *   `BRIDGE_UNKNOWN_SUBSCRIPTION` — preventing one connection from tearing
   *   down another connection's subscriptions.
   * - When the LAST owner drops the name, `client.unsubscribe(name)` is
   *   forwarded to tmux. Otherwise the helper synthesizes success.
   */
  unsubscribeForPeer(peer: Peer, name: string): Promise<CommandResponse>;

  /**
   * Turn on cross-session layout coverage for this peer: the shared client
   * holds one `enableCrossSessionLayoutChange` reference on the peer's behalf
   * while it has enables outstanding. Counted per call, like `TmuxClient`.
   */
  enableCrossSessionLayoutForPeer(peer: Peer): Promise<void>;

  /** Undo one of this peer's enables. A no-op for a peer with none outstanding. */
  disableCrossSessionLayoutForPeer(peer: Peer): Promise<void>;

  /**
   * The claim this peer's sizes (`setSize`, `setWindowSize`,
   * `clearWindowSize`) go through. The claim is on the client, so every
   * peer sharing it sees the others' sizes, and `removePeer` withdraws this
   * peer's.
   */
  sizeOf(peer: Peer): PeerSizes;

  /**
   * Who `msg` crosses the bridge to. Classify once per event, then ask
   * `deliversTo` per peer. Facts about the shared tmux stream (its messages
   * and the `reply-stream` reports) reach every peer; the decoded
   * `cross-session-layout-*` events reach only peers with coverage enabled;
   * lifecycle events reach peers only on transports built with
   * `forwardsLifecycle`; `topology-error` and the relay's raw
   * `%subscription-changed` frames reach no peer.
   * [LAW:single-enforcer] Both transports route every event through this.
   */
  routeEvent(msg: EmitterMessage): EventRoute;

  /**
   * Whether an event routed `route` reaches `peer`. A `true` answer narrows
   * `route` to what this transport can deliver, so a WS server (built with
   * `forwardsLifecycle: false`) holds only wire-shaped messages afterwards.
   */
  deliversTo(peer: Peer, route: EventRoute): route is DeliveredRoute<L>;

  /**
   * Account `bytes` of pane output sent to `peer` for `paneId`. The transport
   * calls this around the actual send. When the pane's slowest peer
   * reaches `outputHighWatermark`, the helper fires
   * `client.setPaneAction(paneId, Pause)` exactly once.
   */
  accountOutput(peer: Peer, paneId: number, bytes: number): void;

  /**
   * Apply an ack: peer reports it has consumed `bytes` for `paneId`. The
   * helper subtracts from the peer's outstanding tally and, when the pane's
   * slowest peer drops to or below `outputLowWatermark`, fires
   * `client.setPaneAction(paneId, Continue)` exactly once.
   *
   * Negative or oversized acks are clamped to the peer's current outstanding
   * — bad acks can only starve the peer that sent them, never confuse the
   * shared bookkeeping.
   */
  ackOutput(peer: Peer, paneId: number, bytes: number): void;

  /**
   * Zero this peer's outstanding bytes for every pane and resume any pane
   * whose slowest remaining peer is at or below the low watermark. Used by
   * transports whose underlying drain signal is connection-wide rather than
   * per-pane — notably the WebSocket bridge,
   * which observes `ws.bufferedAmount` reaching zero as the only available
   * "everything I sent has been flushed" signal.
   *
   * Per-pane accounting is preserved for other peers; this clears just the
   * caller's slice. The `Peer` token returned by `registerPeer` is the only
   * thing that can identify a peer's slice — defense in depth against a
   * transport bug that would otherwise zero everyone.
   */
  clearPeerOutstanding(peer: Peer): void;

  /** Permanently close admission and release the resources of every peer. */
  dispose(): void;
}

/** Events about the client's one connection (connection-state, reconnected). */
export type LifecycleMessage = MessageAbout<"lifecycle">;

// [LAW:types-are-the-program] A route's kind is what its message is about, and
// it carries the message already narrowed, so a transport encodes `route.msg`
// with no runtime re-check.
export type EventRoute =
  | { readonly kind: "none" }
  | {
      [S in EventSubject]: {
        readonly kind: S;
        readonly msg: MessageAbout<S>;
      };
    }[EventSubject];

/** The routes a bridge built with `forwardsLifecycle: L` can deliver. */
export type DeliveredRoute<L extends boolean> = Extract<
  EventRoute,
  {
    readonly kind:
      | "tmux"
      | "reply-stream"
      | "cross-session-layout"
      | (L extends true ? "lifecycle" : never);
  }
>;

interface PeerEntry {
  readonly coverage: PeerLayoutCoverage;
  readonly sizes: PeerSizes;
}

const NO_ROUTE: EventRoute = { kind: "none" };

export function createBridgeConnection<L extends boolean>(
  opts: BridgeConnectionOptions<L>,
): BridgeConnection<L> {
  const { client, reportResourceError } = opts;
  const policy = backpressurePolicy(opts);
  const backpressure = BackpressureLedger.forClient(client);
  const peers = new Map<Peer, PeerEntry>();
  let nextPeerId = 1;
  let disposed = false;

  function liveEntry(peer: Peer) {
    const entry = peers.get(peer);
    if (disposed || entry === undefined) {
      throw new BridgeError(
        "BRIDGE_CLOSED",
        `peer ${peer.id} is no longer registered`,
      );
    }
    return entry;
  }

  function assertLive(peer: Peer): void {
    liveEntry(peer);
  }

  function reportRelease(
    report: BridgeConnectionOptions["reportResourceError"],
    context: string,
    error: unknown,
  ): void {
    if (report === undefined) return;
    const code =
      error instanceof BridgeError
        ? error.code
        : error instanceof TmuxCommandError
          ? "TMUX_ERROR"
          : error instanceof TmuxProtocolError
            ? "BRIDGE_PROTOCOL_ERROR"
            : "BRIDGE_INTERNAL";
    deliver(
      [report],
      new BridgeError(code, `${context}: ${thrownMessage(error)}`),
    );
  }

  const subscription = new SubscriptionLedger({
    client,
    assertLive,
    reportReleaseFailure: (name, error) =>
      reportRelease(
        reportResourceError,
        `release of subscription "${name}" failed`,
        error,
      ),
  });

  function releaseSizes(peer: Peer, entry: PeerEntry): void {
    void entry.sizes
      .dispose()
      .catch((error: unknown) =>
        reportRelease(
          reportResourceError,
          `size release for peer ${peer.id} failed`,
          error,
        ),
      );
  }

  function releaseCoverage(peer: Peer, entry: PeerEntry): void {
    void entry.coverage
      .dispose()
      .catch((error: unknown) =>
        reportRelease(
          opts.reportCoverageReleaseFailure,
          `cross-session layout release for peer ${peer.id} failed`,
          error,
        ),
      );
  }

  function removePeer(peer: Peer): void {
    const entry = peers.get(peer);
    if (entry === undefined) return;
    peers.delete(peer);
    // [LAW:no-ambient-temporal-coupling] Invalidate stale size handles before
    // cleanup that can synchronously reenter through transport callbacks.
    releaseSizes(peer, entry);
    releaseCoverage(peer, entry);
    subscription.releasePeer(peer);
    backpressure.clearPeers([peer], policy);
  }

  return {
    registerPeer(): Peer {
      if (disposed)
        throw new BridgeError("BRIDGE_CLOSED", "bridge is disposed");
      const peer: Peer = { id: nextPeerId++ };
      peers.set(peer, {
        coverage: new PeerLayoutCoverage({
          client,
          assertLive: () => assertLive(peer),
        }),
        sizes: new PeerSizes(client),
      });
      return peer;
    },

    assertLive,
    removePeer,

    subscribeForPeer(peer, name, what, format) {
      return subscription.subscribe(peer, name, what, format);
    },

    unsubscribeForPeer(peer, name) {
      return subscription.unsubscribe(peer, name);
    },

    async enableCrossSessionLayoutForPeer(peer) {
      return liveEntry(peer).coverage.enable();
    },

    async disableCrossSessionLayoutForPeer(peer) {
      return liveEntry(peer).coverage.disable();
    },

    sizeOf(peer) {
      return liveEntry(peer).sizes;
    },

    routeEvent(msg): EventRoute {
      if (disposed) return NO_ROUTE;
      backpressure.observe(msg, policy);
      if (isCrossSessionLayoutRelayFrame(msg)) return NO_ROUTE;
      // [LAW:types-are-the-program] exception: `eventSubject` is the one
      // classification and `msg` is about the subject it returns, but TS
      // cannot correlate the two, so the pairing is asserted here once.
      return { kind: eventSubject(msg), msg } as EventRoute;
    },

    // [LAW:single-enforcer] The one place a subject meets its delivery rule.
    deliversTo(peer, route): route is DeliveredRoute<L> {
      const entry = peers.get(peer);
      if (disposed || entry === undefined) return false;
      switch (route.kind) {
        case "none":
        case "pane-table":
          return false;
        case "tmux":
        case "reply-stream":
          return true;
        case "cross-session-layout":
          return entry.coverage.receivesEvents;
        case "lifecycle":
          return opts.forwardsLifecycle;
      }
    },

    accountOutput(peer, paneId, bytes) {
      if (!disposed && peers.has(peer))
        backpressure.account(peer, paneId, bytes, policy);
    },

    ackOutput(peer, paneId, bytes) {
      if (!disposed && peers.has(peer))
        backpressure.ack(peer, paneId, bytes, policy);
    },

    clearPeerOutstanding(peer) {
      if (!disposed && peers.has(peer)) backpressure.clearPeers([peer], policy);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      const departing = [...peers];
      peers.clear();
      for (const [peer, entry] of departing) releaseSizes(peer, entry);
      for (const [peer, entry] of departing) {
        releaseCoverage(peer, entry);
        subscription.releasePeer(peer);
      }
      backpressure.clearPeers(
        departing.map(([peer]) => peer),
        policy,
      );
    },
  };
}

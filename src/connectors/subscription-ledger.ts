// src/connectors/subscription-ledger.ts
// [LAW:decomposition] Subscription ownership + per-name refcount, extracted
// from createBridgeConnection. This ledger's ONE invariant is: tmux sees
// `subscribe(name, what, format)` on the first peer that asks and
// `unsubscribe(name)` when the last one drops it. It shares nothing with the
// backpressure ledger except the opaque `Peer` token it indexes on.
//
// [LAW:single-enforcer] The subscription refcount lives in EXACTLY this file.
// Both transports (electron/main.ts, websocket/server.ts) compose the bridge;
// neither re-implements the bookkeeping. The refcount is
// `SubscriptionRecord.owners.size` — one Set per name, defined and mutated only
// here.
// [LAW:one-source-of-truth] Per-peer ownership is a bidirectional index kept in
// lockstep: `subscriptions` maps name → record (whose `owners` set is the
// refcount) and `ownedByPeer` maps peer → the names it holds. Every add/remove
// touches both; there is no third representation.

import { emptyKeysResponse, type CommandResponse } from "../protocol/types.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "../protocol/encoder.js";
import type { TmuxConnection } from "../client.js";

import { BridgeError } from "./errors.js";
import type { Peer } from "./bridge-peer.js";

interface SubscriptionRecord {
  /** Canonical (what, format) for this name — set by the first subscriber. */
  readonly what: string;
  readonly format: string;
  /** Peers currently holding this name (refcount = owners.size). */
  readonly owners: Set<Peer>;
  inflight: Promise<CommandResponse> | undefined;
}

export interface SubscriptionLedgerDeps {
  /** Only `execute` is needed — the weakest sufficient view of the connection. */
  readonly client: Pick<TmuxConnection, "execute">;
}

export class SubscriptionLedger {
  private readonly subscriptions = new Map<string, SubscriptionRecord>();
  private readonly ownedByPeer = new Map<Peer, Set<string>>();

  constructor(private readonly deps: SubscriptionLedgerDeps) {}

  // Fire-and-forget on the genuinely-moot cleanup seam only: last-owner
  // unsubscribe during peer teardown. The subscribe/unsubscribe request paths
  // never swallow — they propagate tmux's rejection to the caller.
  private readonly swallow = (): void => undefined;

  /** Seed this peer's owned-names slot. Called once by the façade's
   *  `registerPeer`; presence of the slot is this ledger's registration truth. */
  register(peer: Peer): void {
    // [LAW:no-silent-failure] The façade mints a fresh `Peer` per registerPeer,
    // so a re-register is unreachable — but if it ever happened, a silent
    // `Map.set` overwrite would drop this peer's owned names without a trace.
    // Fail loud instead of overwriting.
    if (this.ownedByPeer.has(peer)) {
      throw new BridgeError(
        "BRIDGE_INTERNAL",
        `peer ${peer.id} is already registered with the subscription ledger`,
      );
    }
    this.ownedByPeer.set(peer, new Set());
  }

  private releaseName(name: string, peer: Peer): boolean {
    const rec = this.subscriptions.get(name);
    if (rec === undefined) return false;
    rec.owners.delete(peer);
    if (rec.owners.size === 0) {
      this.subscriptions.delete(name);
      return true;
    }
    return false;
  }

  // [LAW:no-ambient-temporal-coupling] Record every owner before yielding.
  // A peer may leave while another still awaits their shared command.
  async subscribe(
    peer: Peer,
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse> {
    const owned = this.ownedByPeer.get(peer);
    if (owned === undefined) {
      throw new BridgeError(
        "BRIDGE_INTERNAL",
        "subscribe called for a peer that is not registered",
      );
    }
    const existing = this.subscriptions.get(name);
    if (existing) {
      const matches = existing.what === what && existing.format === format;
      if (existing.owners.size > 0 && !matches) {
        throw new BridgeError(
          "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
          `subscription "${name}" is already held with a different ` +
            `(what, format) pair; unsubscribe first if you need to update it`,
        );
      }
      if (matches && (existing.owners.size > 0 || existing.inflight)) {
        owned.add(name);
        existing.owners.add(peer);
        return existing.inflight ?? emptyKeysResponse();
      }
    }

    const inflight = this.deps.client.execute(
      refreshClientSubscribe(name, what, format),
    );
    const record: SubscriptionRecord = {
      what,
      format,
      owners: new Set([peer]),
      inflight,
    };
    this.subscriptions.set(name, record);
    owned.add(name);
    try {
      const response = await inflight;
      record.inflight = undefined;
      return response;
    } catch (err) {
      // Rollback: tmux refused to install the subscription. Drop the
      // ENTIRE record (and every owner who optimistically joined while
      // the call was in flight) so the system stays consistent. Any peer
      // still awaiting `inflight` will see the same rejection re-thrown.
      if (this.subscriptions.get(name) !== record) throw err;
      for (const owner of record.owners) {
        this.ownedByPeer.get(owner)?.delete(name);
      }
      record.owners.clear();
      this.subscriptions.delete(name);
      throw err;
    }
  }

  /**
   * Forward an `unsubscribe` RPC through the bridge.
   *
   * - A peer that does not own `name` is rejected with
   *   `BRIDGE_UNKNOWN_SUBSCRIPTION` — preventing one connection from tearing
   *   down another connection's subscriptions.
   * - When the LAST owner drops the name, `client.unsubscribe(name)` is
   *   forwarded to tmux. Otherwise a synthesized success is returned.
   */
  async unsubscribe(peer: Peer, name: string): Promise<CommandResponse> {
    const owned = this.ownedByPeer.get(peer);
    if (owned === undefined) {
      throw new BridgeError(
        "BRIDGE_INTERNAL",
        "unsubscribe called for a peer that is not registered",
      );
    }
    const record = this.subscriptions.get(name);
    if (!owned.has(name) || !record) {
      throw new BridgeError(
        "BRIDGE_UNKNOWN_SUBSCRIPTION",
        `peer does not own subscription "${name}" (this prevents one ` +
          `connection from tearing down another's subscriptions)`,
      );
    }
    // [LAW:no-ambient-temporal-coupling] Commit the release on arrival,
    // before a new claim by this peer. tmux executes commands in send order.
    owned.delete(name);
    record.owners.delete(peer);
    if (record.owners.size > 0) return emptyKeysResponse();
    // A failed install has nothing to remove. A matching new owner may
    // join the pending install before its reply, including this same peer.
    if (record.inflight) {
      try {
        await record.inflight;
      } catch {
        return emptyKeysResponse();
      }
      if (this.subscriptions.get(name) !== record || record.owners.size > 0)
        return emptyKeysResponse();
    }
    // [LAW:one-source-of-truth] Keep identity until the removal settles.
    // A new claim replaces an empty record. A refused removal leaves the
    // original peer able to retry unless its registration was superseded.
    try {
      const reply = await this.deps.client.execute(
        refreshClientUnsubscribe(name),
      );
      if (this.subscriptions.get(name) === record)
        this.subscriptions.delete(name);
      return reply;
    } catch (error) {
      if (this.subscriptions.get(name) === record) {
        if (this.ownedByPeer.get(peer) === owned) {
          owned.add(name);
          record.owners.add(peer);
        } else {
          this.subscriptions.delete(name);
        }
      }
      throw error;
    }
  }

  /**
   * Refcount-decrement every subscription this peer held; last-owner
   * transitions fire `client.unsubscribe`. Idempotent — a peer with no slot
   * (never registered, or already released) is a no-op.
   */
  releasePeer(peer: Peer): void {
    const owned = this.ownedByPeer.get(peer);
    if (owned === undefined) return;
    this.ownedByPeer.delete(peer);
    for (const name of owned) {
      const lastOwner = this.releaseName(name, peer);
      if (lastOwner) {
        void this.deps.client
          .execute(refreshClientUnsubscribe(name))
          .catch(this.swallow);
      }
    }
  }

  /**
   * Tear down every peer this ledger holds (last-owner unsubscribes fire). The
   * ledger owns its own peer roster, so the composing façade fans `dispose`
   * out to here rather than tracking a separate peer set. [LAW:one-source-of-truth]
   */
  dispose(): void {
    for (const peer of [...this.ownedByPeer.keys()]) this.releasePeer(peer);
  }
}

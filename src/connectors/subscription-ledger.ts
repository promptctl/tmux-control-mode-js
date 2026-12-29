import type { TmuxConnection } from "../client.js";
import {
  isConnectionGone,
  isLiveSendRefusal,
  successfulReply,
} from "../errors.js";
import {
  encodeFormatSubscription,
  encodeFormatUnsubscribe,
} from "../protocol/encoder.js";
import type { FormatSubscription } from "../protocol/command-input.js";
import type { CommandResponse, CommandResult } from "../protocol/types.js";

import type { Peer } from "./bridge-peer.js";
import { BridgeError } from "./errors.js";

interface Binding {
  readonly subscription: FormatSubscription;
  readonly peers: Set<Peer>;
}

// [LAW:types-are-the-program] An installing binding has interested peers.
// An installed binding has accepted owners. Removal reserves the name and
// retains any live explicit owner until success.
type NameState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "installing";
      readonly binding: Binding;
      readonly result: Promise<CommandResponse>;
    }
  | { readonly kind: "installed"; readonly binding: Binding }
  | { readonly kind: "removing"; readonly binding: Binding };

type Removable = Extract<NameState, { kind: "installing" | "installed" }>;
type Available = Exclude<NameState, { kind: "removing" }>;

interface SubscriptionRequest {
  readonly peer: Peer;
  readonly admit: (state: Available) => void;
  readonly reject: (error: BridgeError) => void;
}

interface SubscriptionName {
  state: NameState;
  requests: SubscriptionRequest[];
  draining: boolean;
}

const IDLE = { kind: "idle" } as const;

function pendingReply<T>() {
  let resolve!: (reply: T | Promise<T>) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { result, resolve, reject };
}

export interface SubscriptionLedgerDeps {
  readonly client: Pick<TmuxConnection, "execute" | "connectionState">;
  readonly assertLive: (peer: Peer) => void;
  readonly reportReleaseFailure: (name: string, error: unknown) => void;
}

// [LAW:one-source-of-truth] tmux binds each name on the client, including
// when two hosts borrow that client or a host is replaced during cleanup.
// The table owns no host's liveness predicate or reporting callback.
const clientNames = new WeakMap<
  SubscriptionLedgerDeps["client"],
  Map<string, SubscriptionName>
>();

export class SubscriptionLedger {
  private readonly names: Map<string, SubscriptionName>;

  constructor(private readonly deps: SubscriptionLedgerDeps) {
    const existing = clientNames.get(deps.client);
    this.names = existing ?? new Map();
    if (existing === undefined) clientNames.set(deps.client, this.names);
  }

  async subscribe(
    peer: Peer,
    subscription: FormatSubscription,
  ): Promise<CommandResult> {
    const [name] = subscription;
    this.deps.assertLive(peer);
    const result = await this.request(peer, name, (slot, state) =>
      this.acquire(peer, subscription, slot, state),
    );
    this.deps.assertLive(peer);
    return result;
  }

  async unsubscribe(peer: Peer, name: string): Promise<CommandResult> {
    this.deps.assertLive(peer);
    return this.request(peer, name, async (slot, state) => {
      this.deps.assertLive(peer);
      if (state.kind === "idle" || !state.binding.peers.has(peer)) {
        throw new BridgeError(
          "BRIDGE_UNKNOWN_SUBSCRIPTION",
          `peer does not own subscription "${name}"`,
        );
      }
      if (state.binding.peers.size === 1) return this.remove(name, slot, state);
      state.binding.peers.delete(peer);
      return null;
    });
  }

  releasePeer(peer: Peer): void {
    const releases: (() => Promise<CommandResult>)[] = [];
    for (const [name, slot] of this.names) {
      slot.requests = slot.requests.filter((request) => {
        if (request.peer !== peer) return true;
        request.reject(
          new BridgeError(
            "BRIDGE_CLOSED",
            `peer ${peer.id} is no longer registered`,
          ),
        );
        return false;
      });
      const { state } = slot;
      if (state.kind === "idle") continue;
      const { peers } = state.binding;
      if (peers.delete(peer) && peers.size === 0 && state.kind !== "removing") {
        releases.push(this.reserveRemoval(name, slot, state));
      }
    }
    for (const release of releases) {
      // The departure has withdrawn all of its claims before the first
      // write. The operation reports each refusal for an ownerless name.
      void release().catch(() => undefined);
    }
  }

  private request(
    peer: Peer,
    name: string,
    step: (slot: SubscriptionName, state: Available) => Promise<CommandResult>,
  ): Promise<CommandResult> {
    let slot = this.names.get(name);
    if (slot === undefined) {
      slot = { state: IDLE, requests: [], draining: false };
      this.names.set(name, slot);
    }
    const current = slot;
    const reply = pendingReply<CommandResult>();
    current.requests.push({
      peer,
      admit: (state) => reply.resolve(step(current, state)),
      reject: reply.reject,
    });
    this.drain(name, current);
    return reply.result;
  }

  // [LAW:no-ambient-temporal-coupling] Matching installs join immediately.
  // Other work queues behind a pending removal in arrival order, including
  // requests arriving synchronously from inside a write.
  private drain(name: string, slot: SubscriptionName): void {
    if (slot.draining) return;
    slot.draining = true;
    try {
      while (slot.state.kind !== "removing") {
        const next = slot.requests.shift();
        if (next === undefined) break;
        next.admit(slot.state);
      }
      if (slot.state.kind === "idle" && this.names.get(name) === slot)
        this.names.delete(name);
    } finally {
      slot.draining = false;
    }
  }

  private async acquire(
    peer: Peer,
    subscription: FormatSubscription,
    slot: SubscriptionName,
    state: Available,
  ): Promise<CommandResult> {
    const [name, what, format] = subscription;
    this.deps.assertLive(peer);
    if (state.kind === "idle")
      return this.install(name, slot, { subscription, peers: new Set([peer]) });
    const [, installedWhat, installedFormat] = state.binding.subscription;
    if (installedWhat === what && installedFormat === format) {
      state.binding.peers.add(peer);
      return state.kind === "installed" ? null : state.result;
    }
    if (state.kind === "installed" && state.binding.peers.size === 0) {
      // A refused departure left an accepted binding without owners. Keep
      // this replacement ahead of later requests while it retries cleanup.
      const replacement = pendingReply<CommandResult>();
      const removed = this.remove(name, slot, state, () => {
        slot.requests.unshift({
          peer,
          admit: (available) =>
            replacement.resolve(
              this.acquire(peer, subscription, slot, available),
            ),
          reject: replacement.reject,
        });
      });
      void removed.catch(replacement.reject);
      return replacement.result;
    }
    throw new BridgeError(
      "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
      `subscription "${name}" is already held with a different ` +
        "(what, format) pair; unsubscribe first if you need to update it",
    );
  }

  private install(
    name: string,
    slot: SubscriptionName,
    binding: Binding,
  ): Promise<CommandResponse> {
    const reply = pendingReply<CommandResponse>();
    const installing = {
      kind: "installing",
      binding,
      result: reply.result,
    } as const;
    slot.state = installing;
    // Publish before execute, which may synchronously call back into the bridge.
    reply.resolve(this.writeInstall(name, slot, installing));
    return reply.result;
  }

  private async writeInstall(
    name: string,
    slot: SubscriptionName,
    installing: Extract<NameState, { kind: "installing" }>,
  ): Promise<CommandResponse> {
    const { binding } = installing;
    try {
      const result = successfulReply(
        await this.deps.client.execute(
          encodeFormatSubscription(binding.subscription),
        ),
      );
      if (slot.state === installing)
        slot.state = { kind: "installed", binding };
      return result;
    } catch (err) {
      if (slot.state === installing) {
        slot.state = IDLE;
        this.drain(name, slot);
      }
      throw err;
    }
  }

  private remove(
    name: string,
    slot: SubscriptionName,
    current: Removable,
    onRemoved?: () => void,
  ): Promise<CommandResult> {
    return this.reserveRemoval(name, slot, current, onRemoved)();
  }

  private reserveRemoval(
    name: string,
    slot: SubscriptionName,
    current: Removable,
    onRemoved?: () => void,
  ): () => Promise<CommandResult> {
    slot.state = { kind: "removing", binding: current.binding };
    return () => this.finishRemoval(name, slot, current, onRemoved);
  }

  private async finishRemoval(
    name: string,
    slot: SubscriptionName,
    current: Removable,
    onRemoved?: () => void,
  ): Promise<CommandResult> {
    const { binding } = current;
    try {
      if (current.kind === "installing") {
        try {
          await current.result;
        } catch {
          // tmux rejected the install. There is no binding to remove.
          slot.state = IDLE;
          return null;
        }
      }
      const response = successfulReply(
        await this.deps.client.execute(
          encodeFormatUnsubscribe(binding.subscription[0]),
        ),
      );
      slot.state = IDLE;
      onRemoved?.();
      return response;
    } catch (err) {
      const gone =
        isConnectionGone(err) &&
        !isLiveSendRefusal(err, this.deps.client.connectionState);
      if (gone) {
        slot.state = IDLE;
      } else {
        slot.state = { kind: "installed", binding };
        if (binding.peers.size === 0) this.deps.reportReleaseFailure(name, err);
      }
      throw err;
    } finally {
      this.drain(name, slot);
    }
  }
}

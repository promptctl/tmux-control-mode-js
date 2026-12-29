// [LAW:decomposition] One watermark loop per pane, shared by every peer
// that receives its output. Pause when any peer reaches its high watermark.
// Resume when every peer reaches its own low watermark. Each peer's bytes
// belong to its own buffer and its acknowledgments may arrive in batches.

import { PaneAction } from "../protocol/types.js";
import {
  listPaneTopology,
  refreshClientPaneAction,
} from "../protocol/encoder.js";
import {
  TmuxCommandError,
  TmuxProtocolError,
  TmuxReplyFormatError,
  isConnectionGone,
  isLiveSendRefusal,
  successfulReply,
} from "../errors.js";
import type { TmuxConnection } from "../client.js";
import { deliver } from "../deliver.js";
import type { EmitterMessage } from "../emitter.js";
import { parseListReply, parsePaneListLine } from "../pane-output.js";

import { BridgeError } from "./errors.js";
import type { Peer } from "./bridge-peer.js";

/** Default per-pane high watermark (1 MiB outstanding at the slowest peer). */
export const DEFAULT_OUTPUT_HIGH_WATERMARK = 1 << 20;
/** Default per-pane low watermark (256 KiB outstanding at the slowest peer). */
export const DEFAULT_OUTPUT_LOW_WATERMARK = 1 << 18;

/** A live pane's Continue failed while the bridge wanted it flowing. */
export interface ResumeFailure {
  readonly paneId: number;
  readonly error: BridgeError;
}

type FlowAction = PaneAction.Pause | PaneAction.Continue;

interface PaneFlow {
  readonly outstanding: Map<Peer, { bytes: number; readonly low: number }>;
  pendingPolicy?: BackpressurePolicy;
  // [LAW:types-are-the-program] A threshold crossing changes demand. Only a
  // successful response changes accepted state. A new demand can arrive
  // with a command still in flight, including a reversal inside one read.
  desired: FlowAction;
  accepted: FlowAction;
  transition?: FlowAction;
  retriedContinue: boolean;
  windowId?: number;
  check?: "queued" | "in-flight";
}

interface BackpressureOptions {
  readonly outputHighWatermark?: number;
  readonly outputLowWatermark?: number;
  readonly reportResumeFailure: (failure: ResumeFailure) => void;
  readonly reportResourceError?: (error: BridgeError) => void;
}

export function backpressurePolicy(options: BackpressureOptions) {
  const high = options.outputHighWatermark ?? DEFAULT_OUTPUT_HIGH_WATERMARK;
  const low = options.outputLowWatermark ?? DEFAULT_OUTPUT_LOW_WATERMARK;
  // [LAW:single-enforcer] Validate each bridge's own thresholds at construction.
  if (!(high > low && low >= 0)) {
    throw new BridgeError(
      "BRIDGE_INVALID_ARG",
      `outputHighWatermark (${high}) must be > outputLowWatermark (${low}) >= 0`,
    );
  }
  return {
    high,
    low,
    reportResumeFailure: options.reportResumeFailure,
    reportResourceError: options.reportResourceError,
  };
}

type BackpressurePolicy = ReturnType<typeof backpressurePolicy>;
type Client = Pick<TmuxConnection, "execute" | "connectionState">;

function flowFailure(operation: string, err: unknown): BridgeError {
  const code =
    err instanceof BridgeError
      ? err.code
      : err instanceof TmuxCommandError
        ? "TMUX_ERROR"
        : err instanceof TmuxProtocolError ||
            err instanceof TmuxReplyFormatError
          ? "BRIDGE_PROTOCOL_ERROR"
          : "BRIDGE_INTERNAL";
  const detail =
    err instanceof BridgeError
      ? err.toPayload().message
      : err instanceof Error
        ? err.message
        : `non-Error rejection (${typeof err})`;
  return new BridgeError(code, `${operation}: ${detail}`);
}

export class BackpressureLedger {
  // [LAW:one-source-of-truth] A borrowed control client has one accepted
  // flow state across bridge instances, including while a peer is replaced.
  private static readonly clients = new WeakMap<Client, BackpressureLedger>();

  static forClient(client: Client): BackpressureLedger {
    const existing = this.clients.get(client);
    if (existing !== undefined) return existing;
    const ledger = new BackpressureLedger(client);
    this.clients.set(client, ledger);
    return ledger;
  }

  private readonly panes = new Map<number, PaneFlow>();
  private readonly observed = new WeakSet<EmitterMessage>();
  private acceptingOutput = true;
  private checkingPanes = false;
  private checkReporter?: BackpressurePolicy["reportResourceError"];

  private constructor(private readonly client: Client) {}

  account(
    peer: Peer,
    paneId: number,
    bytes: number,
    policy: BackpressurePolicy,
  ): void {
    if (!this.acceptingOutput || bytes <= 0) return;
    let flow = this.panes.get(paneId);
    if (flow === undefined) {
      flow = {
        outstanding: new Map(),
        desired: PaneAction.Continue,
        accepted: PaneAction.Continue,
        retriedContinue: false,
      };
      this.panes.set(paneId, flow);
    }
    // Output proves the pane existed after any pending listing was requested.
    flow.check = undefined;
    const billed = (flow.outstanding.get(peer)?.bytes ?? 0) + bytes;
    flow.outstanding.set(peer, { bytes: billed, low: policy.low });
    if (billed >= policy.high) flow.desired = PaneAction.Pause;
    this.reconcile(paneId, flow, policy);
  }

  ack(
    peer: Peer,
    paneId: number,
    bytes: number,
    policy: BackpressurePolicy,
  ): void {
    if (bytes <= 0) return;
    const flow = this.panes.get(paneId);
    const billed = flow?.outstanding.get(peer);
    if (flow === undefined || billed === undefined) return;
    billed.bytes -= bytes;
    if (billed.bytes <= 0) flow.outstanding.delete(peer);
    if (billed.bytes <= billed.low) this.updateAfterDrain(paneId, flow, policy);
  }

  clearPeers(peers: readonly Peer[], policy: BackpressurePolicy): void {
    for (const [paneId, flow] of this.panes) {
      let removed = false;
      for (const peer of peers) {
        if (flow.outstanding.delete(peer)) removed = true;
      }
      if (removed) this.updateAfterDrain(paneId, flow, policy);
    }
  }

  private updateAfterDrain(
    paneId: number,
    flow: PaneFlow,
    policy: BackpressurePolicy,
  ): void {
    if (flow.desired === PaneAction.Pause) {
      let drained = true;
      for (const hold of flow.outstanding.values()) {
        if (hold.bytes > hold.low) {
          drained = false;
          break;
        }
      }
      if (drained) flow.desired = PaneAction.Continue;
    }
    this.reconcile(paneId, flow, policy);
  }

  private reconcile(
    paneId: number,
    flow: PaneFlow,
    policy: BackpressurePolicy,
  ): void {
    if (flow.transition !== undefined) {
      // Keep a reporter only while the opposite transition is needed after
      // the response. Outstanding byte entries never retain the bridge.
      if (flow.desired === flow.transition) flow.pendingPolicy = undefined;
      else flow.pendingPolicy ??= policy;
      return;
    }
    const reporter = flow.pendingPolicy ?? policy;
    flow.pendingPolicy = undefined;
    if (flow.desired !== flow.accepted) {
      flow.transition = flow.desired;
      void this.apply(paneId, flow, flow.transition, reporter);
    } else if (flow.outstanding.size === 0) {
      this.panes.delete(paneId);
    }
  }

  private async apply(
    paneId: number,
    flow: PaneFlow,
    action: FlowAction,
    policy: BackpressurePolicy,
  ): Promise<void> {
    try {
      successfulReply(
        await this.client.execute(refreshClientPaneAction(paneId, action)),
      );
    } catch (err) {
      if (this.panes.get(paneId) !== flow) return;
      // Keep the transition claimed through reporting, which can call back
      // into the bridge and change demand.
      if (this.connectionEnded(err)) {
        this.retireAll();
        return;
      }
      if (action === PaneAction.Continue) {
        deliver([policy.reportResumeFailure], {
          paneId,
          error: flowFailure(
            `resume (continue) failed for pane %${paneId}`,
            err,
          ),
        });
      } else if (policy.reportResourceError !== undefined) {
        deliver(
          [policy.reportResourceError],
          flowFailure(`pause failed for pane %${paneId}`, err),
        );
      }
      if (this.panes.get(paneId) !== flow) return;
      flow.transition = undefined;
      if (flow.desired === flow.accepted) {
        this.reconcile(paneId, flow, policy);
      } else if (action === PaneAction.Continue && !flow.retriedContinue) {
        flow.retriedContinue = true;
        this.reconcile(paneId, flow, policy);
      }
      return;
    }

    // [LAW:no-ambient-temporal-coupling] A listing or upstream shutdown can
    // retire this episode while its command is in flight.
    if (this.panes.get(paneId) !== flow) return;
    flow.transition = undefined;
    flow.accepted = action;
    flow.retriedContinue = false;
    this.reconcile(paneId, flow, policy);
  }

  observe(msg: EmitterMessage, policy: BackpressurePolicy): void {
    if (this.observed.has(msg)) return;
    this.observed.add(msg);
    if (
      msg.type === "exit" ||
      (msg.type === "connection-state" && msg.state.status === "closed")
    ) {
      this.retireAll();
      return;
    }
    if (this.panes.size === 0) return;
    switch (msg.type) {
      case "layout-change":
      case "cross-session-layout-change": {
        // The full layout includes tiled panes hidden by zoom. Its omission
        // says nothing about floating panes or panes moved to another window.
        const present = new Set(
          msg.layout.kind === "parsed"
            ? msg.layout.panes.map(({ paneId }) => paneId)
            : [],
        );
        for (const [paneId, flow] of this.panes) {
          if (present.has(paneId)) {
            this.markPresent(flow, msg.windowId);
          } else if (
            flow.windowId === undefined ||
            flow.windowId === msg.windowId
          ) {
            this.queueCheck(flow, policy.reportResourceError);
          }
        }
        break;
      }
      case "window-pane-changed": {
        const flow = this.panes.get(msg.paneId);
        if (flow !== undefined) this.markPresent(flow, msg.windowId);
        break;
      }
      case "window-close":
      case "unlinked-window-close":
        for (const flow of this.panes.values()) {
          if (flow.windowId === undefined || flow.windowId === msg.windowId) {
            this.queueCheck(flow, policy.reportResourceError);
          }
        }
        break;
      case "sessions-changed":
        for (const flow of this.panes.values())
          this.queueCheck(flow, policy.reportResourceError);
        break;
    }
  }

  private markPresent(flow: PaneFlow, windowId: number): void {
    flow.windowId = windowId;
    flow.check = undefined;
  }

  private queueCheck(
    flow: PaneFlow,
    reportError: BackpressurePolicy["reportResourceError"],
  ): void {
    flow.check = "queued";
    this.checkReporter ??= reportError;
    if (this.checkingPanes) return;
    this.checkingPanes = true;
    // Coalesce membership notices from the same read. Event routing does
    // not wait for any follow-up command.
    queueMicrotask(() => void this.checkPanes());
  }

  private async checkPanes(): Promise<void> {
    const reportError = this.checkReporter;
    this.checkReporter = undefined;
    const checking = [...this.panes].filter(
      ([, flow]) => flow.check === "queued",
    );
    if (checking.length === 0) {
      this.checkingPanes = false;
      return;
    }
    for (const [, flow] of checking) flow.check = "in-flight";
    const command = listPaneTopology();
    try {
      const reply = successfulReply(await this.client.execute(command));
      const present = new Map(
        parseListReply(command, reply.output, parsePaneListLine).map(
          ({ paneId, windowId }) => [paneId, windowId],
        ),
      );
      for (const [paneId, flow] of checking) {
        // A new flow or newer membership evidence makes this answer stale.
        if (this.panes.get(paneId) !== flow || flow.check !== "in-flight")
          continue;
        const windowId = present.get(paneId);
        if (windowId === undefined) this.panes.delete(paneId);
        else this.markPresent(flow, windowId);
      }
    } catch (err) {
      if (this.connectionEnded(err)) {
        this.retireAll();
      } else {
        for (const [, flow] of checking) {
          if (flow.check === "in-flight") flow.check = undefined;
        }
        if (reportError !== undefined) {
          deliver(
            [reportError],
            flowFailure("check pane existence failed", err),
          );
        }
      }
    } finally {
      // Membership can change while the listing is in flight. Only the panes
      // marked again need another listing; a newer positive report can clear
      // that marker before the command is even sent.
      void this.checkPanes();
    }
  }

  private connectionEnded(err: unknown): boolean {
    const state = this.client.connectionState;
    return (
      state.status === "closed" ||
      (isConnectionGone(err) && !isLiveSendRefusal(err, state))
    );
  }

  private retireAll(): void {
    this.acceptingOutput = false;
    this.panes.clear();
  }
}

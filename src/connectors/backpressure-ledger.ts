import type { TmuxConnection } from "../client.js";
import {
  TmuxCommandError,
  TmuxProtocolError,
  TmuxReplyFormatError,
} from "../errors.js";
import { automaticPaneFlow, type PaneFlowPort } from "../pane-flow.js";
import { refreshClientPaneAction } from "../protocol/encoder.js";
import { PaneAction } from "../protocol/types.js";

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

type Client = Pick<TmuxConnection, "execute" | "connectionState">;

interface BackpressureOptions {
  readonly client: Client;
  readonly outputHighWatermark?: number;
  readonly outputLowWatermark?: number;
  readonly reportResumeFailure: (failure: ResumeFailure) => void;
  readonly reportResourceError?: (error: BridgeError) => void;
}

export function backpressurePolicy(options: BackpressureOptions) {
  const { client, reportResumeFailure, reportResourceError } = options;
  const high = options.outputHighWatermark ?? DEFAULT_OUTPUT_HIGH_WATERMARK;
  const low = options.outputLowWatermark ?? DEFAULT_OUTPUT_LOW_WATERMARK;
  // [LAW:single-enforcer] Validate each bridge's own thresholds at construction.
  if (!(high > low && low >= 0)) {
    throw new BridgeError(
      "BRIDGE_INVALID_ARG",
      `outputHighWatermark (${high}) must be > outputLowWatermark (${low}) >= 0`,
    );
  }
  const port: PaneFlowPort = {
    get connectionState() {
      return client.connectionState;
    },
    send: (paneId, action) =>
      client.execute(refreshClientPaneAction(paneId, action)),
    reportPresenceError:
      reportResourceError &&
      ((cause) =>
        reportResourceError(flowFailure("check pane existence failed", cause))),
    report: (paneId, action, cause) => {
      if (action === PaneAction.Continue) {
        reportResumeFailure({
          paneId,
          error: flowFailure(
            `resume (continue) failed for pane %${paneId}`,
            cause,
          ),
        });
      } else if (reportResourceError !== undefined) {
        reportResourceError(
          flowFailure(`pause failed for pane %${paneId}`, cause),
        );
      }
    },
  };
  return { high, low, port };
}

type BackpressurePolicy = ReturnType<typeof backpressurePolicy>;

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
  return Object.assign(new BridgeError(code, `${operation}: ${detail}`), {
    cause: err,
  });
}

interface PaneBacklog {
  readonly outstanding: Map<Peer, { bytes: number; readonly low: number }>;
  readonly untrack: () => void;
  needsPause: boolean;
}

// [LAW:decomposition] One hysteresis loop per pane, shared by all bridge
// peers. Peers own their own byte counts and drain thresholds. The client
// owns the pause and continue commands, which also serve idle suppression.
export class BackpressureLedger {
  private static readonly clients = new WeakMap<Client, BackpressureLedger>();

  static forClient(client: Client): BackpressureLedger {
    let ledger = this.clients.get(client);
    if (ledger === undefined) {
      ledger = new BackpressureLedger(client);
      this.clients.set(client, ledger);
    }
    return ledger;
  }

  private readonly panes = new Map<number, PaneBacklog>();
  private readonly flow;

  private constructor(private readonly client: Client) {
    this.flow = automaticPaneFlow(client);
  }

  account(
    peer: Peer,
    paneId: number,
    bytes: number,
    policy: BackpressurePolicy,
  ): void {
    if (this.client.connectionState.status !== "ready" || bytes <= 0) return;
    let backlog = this.panes.get(paneId);
    if (backlog === undefined) {
      backlog = {
        outstanding: new Map(),
        untrack: this.flow.track(
          paneId,
          () => this.panes.delete(paneId),
          policy.port,
        ),
        needsPause: false,
      };
      this.panes.set(paneId, backlog);
    }
    const billed = (backlog.outstanding.get(peer)?.bytes ?? 0) + bytes;
    backlog.outstanding.set(peer, { bytes: billed, low: policy.low });
    if (billed >= policy.high) backlog.needsPause = true;
    this.flow.setPressure(paneId, backlog.needsPause, policy.port);
  }

  ack(
    peer: Peer,
    paneId: number,
    bytes: number,
    policy: BackpressurePolicy,
  ): void {
    if (bytes <= 0) return;
    const backlog = this.panes.get(paneId);
    const billed = backlog?.outstanding.get(peer);
    if (backlog === undefined || billed === undefined) return;
    billed.bytes -= bytes;
    if (billed.bytes <= 0) backlog.outstanding.delete(peer);
    if (billed.bytes <= billed.low)
      this.updateAfterDrain(paneId, backlog, policy);
    else this.flow.setPressure(paneId, backlog.needsPause, policy.port);
  }

  clearPeers(peers: readonly Peer[], policy: BackpressurePolicy): void {
    for (const [paneId, backlog] of this.panes) {
      let removed = false;
      for (const peer of peers) {
        if (backlog.outstanding.delete(peer)) removed = true;
      }
      if (removed) this.updateAfterDrain(paneId, backlog, policy);
    }
  }

  private updateAfterDrain(
    paneId: number,
    backlog: PaneBacklog,
    policy: BackpressurePolicy,
  ): void {
    if (backlog.needsPause) {
      for (const { bytes, low } of backlog.outstanding.values()) {
        if (bytes <= low) continue;
        this.flow.setPressure(paneId, true, policy.port);
        return;
      }
      backlog.needsPause = false;
    }
    if (backlog.outstanding.size === 0) {
      this.panes.delete(paneId);
      backlog.untrack();
    }
    this.flow.setPressure(paneId, backlog.needsPause, policy.port);
  }
}

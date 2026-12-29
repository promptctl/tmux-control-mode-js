import type { ConnectionState } from "./connection-state.js";
import { deliver } from "./deliver.js";
import {
  isConnectionGone,
  isLiveSendRefusal,
  successfulReply,
} from "./errors.js";
import { PaneAction, type CommandResponse } from "./protocol/types.js";

type FlowAction = PaneAction.Pause | PaneAction.Continue;

export interface PaneFlowPort {
  readonly connectionState: ConnectionState;
  readonly reportPresenceError?: (cause: unknown) => void;
  send(paneId: number, action: PaneAction): Promise<CommandResponse>;
  report(paneId: number, action: PaneAction, cause: unknown): void;
}

type PauseReason = "idle" | "pressure";

interface Transition {
  readonly action: FlowAction;
  readonly port: PaneFlowPort;
  readonly revision: number;
  readonly retry: boolean;
  observed: boolean;
}

interface PaneFlow {
  idle?: PaneFlowPort;
  pressure?: PaneFlowPort;
  release?: { readonly reason: PauseReason; readonly port: PaneFlowPort };
  // [LAW:types-are-the-program] Demand changes at its source. Accepted state
  // changes on a successful reply or an actual pause/continue notification.
  accepted: FlowAction;
  reported?: FlowAction;
  transition?: Transition;
  refused?: boolean;
  revision: number;
  accounting?: { readonly retire: () => void; readonly port: PaneFlowPort };
}

const owners = new WeakMap<object, AutomaticPaneFlow>();

// [LAW:one-source-of-truth] The direct router and every bridge borrowing its
// client act on the same tmux pane state. A replacement starts with a new owner.
export function automaticPaneFlow(key: object): AutomaticPaneFlow {
  let owner = owners.get(key);
  if (owner === undefined) {
    owner = new AutomaticPaneFlow(() => owners.delete(key));
    owners.set(key, owner);
  }
  return owner;
}

class AutomaticPaneFlow {
  private readonly panes = new Map<number, PaneFlow>();
  private nonIdle = new Set<number>();
  private closed = false;

  constructor(private readonly removeOwner: () => void) {}

  setIdleBatch(
    inputs: Iterable<readonly [paneId: number, idle: boolean]>,
    port: PaneFlowPort,
  ): void {
    if (!this.active(port)) return;
    const previous = this.nonIdle;
    this.nonIdle = new Set();
    const pending = [];
    for (const [paneId, idle] of inputs) {
      const current = this.panes.get(paneId);
      if (!idle) this.nonIdle.add(paneId);
      // An unchanged admission must not undo an explicit pause or continue.
      // Only an automatic refusal leaves the same demand eligible to retry.
      if (
        (idle ? current?.idle !== undefined : previous.has(paneId)) &&
        !(
          current?.refused &&
          (current.idle || current.release?.reason === "idle")
        )
      )
        continue;
      const flow = this.update(paneId, "idle", idle, port);
      if (flow) pending.push({ paneId, flow, revision: flow.revision });
    }
    // [LAW:no-ambient-temporal-coupling] Sending a command can reenter the
    // client. Commit the whole admission change before any command is sent.
    for (const { paneId, flow, revision } of pending) {
      if (this.panes.get(paneId) === flow && flow.revision === revision)
        this.reconcile(paneId, flow);
    }
  }

  setPressure(paneId: number, needed: boolean, port: PaneFlowPort): void {
    if (!this.active(port)) return;
    const flow = this.update(paneId, "pressure", needed, port);
    if (flow)
      this.reconcile(paneId, flow, undefined, needed ? port : undefined);
  }

  private update(
    paneId: number,
    reason: PauseReason,
    needed: boolean,
    port: PaneFlowPort,
  ): PaneFlow | undefined {
    const flow = needed ? this.getOrCreate(paneId) : this.panes.get(paneId);
    if (flow === undefined) return;
    const hadReason = flow[reason] !== undefined;
    // A bridge with nothing to release must not resume a pause reported by
    // tmux. An attached reader, on the other hand, needs a flowing pane.
    if (
      !needed &&
      reason === "pressure" &&
      !hadReason &&
      flow.release?.reason !== reason
    )
      return;

    flow[reason] = needed ? port : undefined;
    flow.revision++;
    if (flow.idle || flow.pressure) flow.release = undefined;
    else if (hadReason || !flow.release || flow.release.reason === reason)
      flow.release = { reason, port };
    return flow;
  }

  observe(paneId: number, action: FlowAction): void {
    if (this.closed) return;
    const flow =
      action === PaneAction.Pause
        ? this.getOrCreate(paneId)
        : this.panes.get(paneId);
    if (flow === undefined) return;
    flow.reported = flow.accepted = action;
    flow.refused = false;
    if (flow.transition) flow.transition.observed = true;
    // A notification may be from an explicit action or tmux's own policy.
    // Preserve it immediately without undoing it from this notification.
    this.forgetRunning(paneId, flow);
  }

  hasPendingPause(paneId: number): boolean {
    const flow = this.panes.get(paneId);
    return (
      flow !== undefined &&
      flow.reported !== PaneAction.Pause &&
      (flow.transition?.action === PaneAction.Pause ||
        flow.accepted === PaneAction.Pause)
    );
  }

  paneIds(): Iterable<number> {
    return this.panes.keys();
  }

  reportPresenceError(paneIds: Iterable<number>, cause: unknown): void {
    for (const paneId of paneIds) {
      const flow = this.panes.get(paneId);
      const port = [
        flow?.pressure,
        flow?.release?.port,
        flow?.transition?.port,
        flow?.accounting?.port,
      ].find((port) => port?.reportPresenceError !== undefined);
      if (port?.reportPresenceError) {
        if (this.active(port)) deliver([port.reportPresenceError], cause);
        return;
      }
    }
  }

  // Bridge byte accounting shares the router's pane lifetime, even when the
  // backlog is below its high watermark. One ledger owns it per client.
  track(paneId: number, retire: () => void, port: PaneFlowPort): () => void {
    if (!this.active(port)) {
      retire();
      return () => undefined;
    }
    const flow = this.getOrCreate(paneId);
    flow.accounting = { retire, port };
    return () => {
      if (this.panes.get(paneId) !== flow) return;
      flow.accounting = undefined;
      this.forgetRunning(paneId, flow);
    };
  }

  retire(paneId: number): void {
    const flow = this.panes.get(paneId);
    this.panes.delete(paneId);
    this.nonIdle.delete(paneId);
    flow?.accounting?.retire();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.removeOwner();
    this.nonIdle.clear();
    for (const paneId of this.panes.keys()) this.retire(paneId);
  }

  private active(port: PaneFlowPort): boolean {
    if (this.closed) return false;
    if (port.connectionState.status === "ready") return true;
    // With wait-exit, tmux can answer a line after it has stopped accepting
    // commands. Its reply still belongs to execute(), while automatic flow
    // and its backlog end with the writable connection.
    this.close();
    return false;
  }

  private getOrCreate(paneId: number): PaneFlow {
    let flow = this.panes.get(paneId);
    if (flow === undefined) {
      flow = { accepted: PaneAction.Continue, revision: 0 };
      this.panes.set(paneId, flow);
    }
    return flow;
  }

  private forgetRunning(paneId: number, flow: PaneFlow): void {
    if (
      flow.accepted === PaneAction.Continue &&
      !flow.transition &&
      !flow.idle &&
      !flow.pressure
    ) {
      flow.release = undefined;
      if (!flow.accounting) this.panes.delete(paneId);
    }
  }

  private reconcile(
    paneId: number,
    flow: PaneFlow,
    failed?: Transition,
    pausePort?: PaneFlowPort,
  ): void {
    if (flow.transition) return;
    const pause = flow.idle ?? flow.pressure;
    const action = pause ? PaneAction.Pause : PaneAction.Continue;
    if (flow.accepted === action) {
      flow.refused = false;
      this.forgetRunning(paneId, flow);
      return;
    }
    const port = pausePort ?? pause ?? flow.release?.port;
    if (!port || !this.active(port)) return;

    // [LAW:no-ambient-temporal-coupling] A refusal is not new demand. A
    // stranded Continue gets one retry, and fresh input can drive it again.
    const retry =
      failed?.action === action && failed.revision === flow.revision;
    if (retry && (failed.retry || action !== PaneAction.Continue)) return;
    const transition: Transition = {
      action,
      port,
      revision: flow.revision,
      retry,
      observed: false,
    };
    flow.refused = false;
    flow.transition = transition;
    void this.apply(paneId, flow, transition);
  }

  private async apply(
    paneId: number,
    flow: PaneFlow,
    transition: Transition,
  ): Promise<void> {
    const { action, port } = transition;
    try {
      const reply = await port.send(paneId, action);
      if (this.panes.get(paneId) !== flow || !this.active(port)) return;
      successfulReply(reply);
    } catch (cause) {
      if (this.panes.get(paneId) !== flow || !this.active(port)) return;
      if (
        isConnectionGone(cause) &&
        !isLiveSendRefusal(cause, port.connectionState)
      ) {
        this.close();
        return;
      }
      // Keep the action claimed while the error is delivered. The host can
      // synchronously change demand or retire the pane from its callback.
      flow.refused = true;
      deliver([() => port.report(paneId, action, cause)], undefined);
      if (this.panes.get(paneId) !== flow) return;
      flow.transition = undefined;
      this.reconcile(paneId, flow, transition);
      return;
    }
    flow.transition = undefined;
    if (!transition.observed) flow.accepted = action;
    this.reconcile(paneId, flow);
  }
}

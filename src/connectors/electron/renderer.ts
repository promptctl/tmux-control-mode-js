import { ProxySizeClaims } from "../proxy-size-claims.js";
import { paneTarget } from "../../protocol/targets.js";
import { wireSplit } from "../rpc.js";
// src/connectors/electron/renderer.ts
// Electron renderer-process bridge: exposes a TmuxClient-shaped proxy that
// forwards method calls and receives events via ipcRenderer.
//
// This module is PURE — no Node-only imports. Safe under contextIsolation
// and sandbox. The renderer's preload (or exposed contextBridge) provides
// `ipcRenderer` as a parameter; we never import 'electron' directly.

// [LAW:one-source-of-truth] TmuxEventMap and TypedEmitter are reused from
// src/emitter.ts so the proxy's event API cannot drift from TmuxClient's.
// Adding an event on the main side surfaces it on the proxy automatically.
//
// [LAW:one-source-of-truth] The bridged-method surface comes from the
// `RpcProxyApi` mapped type in ../rpc.ts (which is itself derived from the
// `RpcRequest` discriminated union). `class TmuxClientProxy implements
// RpcProxyApi` makes drift between the renderer surface and the wire
// protocol a compile error.

import type { ConnectionState } from "../../connection-state.js";
import { DeliveryQueue } from "../../delivery-queue.js";
import {
  TypedEmitter,
  routesPaneOutput,
  type EmitterMessage,
  type TmuxEventMap,
} from "../../emitter.js";
import { TmuxCommandError } from "../../errors.js";
import { type AttachOptions, type BytesSink } from "../../pane-output.js";
import {
  invalidSubscription,
  invalidSubscriptionName,
  parseCommandLine,
  TmuxInvalidCommandError,
} from "../../protocol/command-input.js";
import type { SplitOptions } from "../../protocol/encoder.js";
import {
  isPaneOutput,
  type CommandResponse,
  type PaneAction,
  type OutputMessage,
  type PaneRecord,
  type SessionRecord,
  type WindowRecord,
} from "../../protocol/types.js";
import { TopologyRouter, type RunCommand } from "../../topology-router.js";
import type { RpcProxyApi, RpcResponseMap } from "../rpc.js";
import type {
  ClientSizeClaim,
  ClientSizeSurface,
  SubscriptionSurface,
  TmuxConnection,
} from "../../client.js";
import {
  BridgeError,
  DEFAULT_ACK_BATCH_BYTES,
  IPC,
  type AckMessage,
  type BridgeErrorPayload,
  type InvokeRequest,
  type InvokeResultEnvelope,
  type InvokeReturn,
  type IpcEventMessage,
  type IpcRendererLike,
  type IpcRendererOnListener,
  type ProxyId,
  type RendererBridgeOptions,
} from "./types.js";

// Wire envelope returned by the main-side invoke handler.
//
// [LAW:one-source-of-truth] `InvokeResultEnvelope` is defined in `./types.ts`
// (renderer-safe, shared between main.ts and renderer.ts) — there is exactly
// one declaration of this shape in the codebase. The renderer dispatches on
// `status` and reconstructs typed exceptions:
//   - `ok`            → resolve with response
//   - `tmux-error`    → throw TmuxCommandError(response)
//   - `bridge-error`  → throw BridgeError.fromPayload(error)
//
// Bridge-level failures ride a `BridgeErrorPayload` (not a raw Error) so
// `.code` survives Electron's structured-clone IPC serializer, which would
// otherwise drop subclass properties.

// The reply an invoke's return carries, or null when it rides `IPC.event`.
// [LAW:no-silent-failure] A main of another version returns some other shape:
// the call fails on it rather than wait for a reply that never comes.
function replyInReturn(ret: unknown): InvokeResultEnvelope | null {
  const via = (ret as { via?: unknown } | null | undefined)?.via;
  if (via === "event") return null;
  if (via === "invoke") {
    return (ret as Extract<InvokeReturn, { via: "invoke" }>).result;
  }
  return {
    status: "bridge-error",
    error: new BridgeError(
      "BRIDGE_PROTOCOL_ERROR",
      "main answered the invoke with no InvokeReturn; main and renderer " +
        "must come from the same version",
    ).toPayload(),
  };
}

// A closed proxy answers as a closed WebSocket client does: the connection is
// gone (`isConnectionGone`), so teardown calls made after `close()` are moot.
function proxyClosed(): BridgeErrorPayload {
  return new BridgeError("BRIDGE_CLOSED", "the proxy is closed").toPayload();
}

/**
 * Renderer-side proxy that mirrors the public shape of `TmuxClient`.
 *
 * All methods are 1-line wrappers that send a typed `InvokeRequest` over
 * `ipcRenderer.invoke` and return the `CommandResponse` main replies with,
 * on `IPC.event` (see `InvokeReplyMessage`). Events
 * arrive on `IPC.event` and are dispatched through an internal `TypedEmitter`
 * so `on`/`off` work identically to `TmuxClient`.
 *
 * Backpressure: the proxy counts bytes received from `%output` /
 * `%extended-output` messages and replies with `tmux:ack` once the
 * per-pane unacknowledged total crosses `ackBatchBytes`. This is the credit
 * signal the main bridge uses to decide when to resume a paused pane. A
 * renderer that never drains its event queue (e.g. blocked on heavy DOM
 * work) will starve itself of new output — the same shape as tmux's own
 * `%pause`-when-the-client-falls-behind contract.
 */
export class TmuxClientProxy
  implements RpcProxyApi, TmuxConnection, SubscriptionSurface, ClientSizeSurface
{
  private readonly ipc: IpcRendererLike;
  private readonly emitter: TypedEmitter;
  // [LAW:single-enforcer] When listeners and sinks run: each IPC event and
  //   close() is one step, delivered once it has committed.
  private readonly delivery = new DeliveryQueue();
  private readonly emit = (msg: EmitterMessage): void => this.emitter.emit(msg);
  // [LAW:one-source-of-truth] TopologyRouter is the shared substrate for byte
  //   routing. It owns the topology table, sink registry, and epoch tracker so
  //   none of them are duplicated here. Constructed in the body, after `emitter`,
  //   so its bootstrap-failure seam can perform emission.
  private readonly router: TopologyRouter;
  private readonly eventHandler: IpcRendererOnListener;
  private readonly ackBatchBytes: number;
  /**
   * Positive value enables the per-call timeout in `invoke`. 0 means disabled
   * (the default). The renderer-side promise rejects with
   * `BridgeError("BRIDGE_TIMEOUT")` if main's reply does not arrive in time;
   * the underlying main-side dispatch is NOT
   * cancelled — it will resolve in order against the TmuxClient FIFO and its
   * result is discarded by the renderer.
   */
  private readonly invokeTimeoutMs: number;
  // Per-pane bytes received but not yet acknowledged. The byte count is
  // strictly the wire size of the data payload — which is exactly what main
  // accounted on the way out, so the credit math stays balanced.
  private readonly pendingAck = new Map<number, number>();
  // This proxy's address: main keeps one peer per address, and every message
  // on `IPC.event` names the proxy it is for. See `ProxyId`.
  private readonly address: ProxyId = Math.floor(Math.random() * 2 ** 52);
  // Replies are addressed to this proxy, so its ids need be unique only here.
  private lastInvokeId = 0;
  // Each invoke awaiting its reply, by id.
  private readonly awaitingReply = new Map<
    number,
    (result: InvokeResultEnvelope) => void
  >();
  // [LAW:single-enforcer] One teardown per proxy: `closed` gates `close()`
  // so a second invocation is a true noop (no duplicate IPC.unregister send,
  // no double removeListener). The host renderer-side decision is "tear down
  // exactly once per proxy"; this flag is the single place that's enforced.
  private closed = false;
  // [LAW:one-source-of-truth] Mirrors the main-process client's lifecycle.
  // The proxy starts in `connecting` and updates whenever a connection-state
  // event arrives from main; once `close()` is called, the proxy reports
  // `closed{disposed}` regardless of what main last broadcast.
  private currentConnectionState: ConnectionState = { status: "connecting" };

  constructor(
    ipcRenderer: IpcRendererLike,
    options: RendererBridgeOptions = {},
  ) {
    this.ipc = ipcRenderer;
    this.emitter = new TypedEmitter();
    // [LAW:effects-at-boundaries] The router describes a bootstrap failure; this
    //   adapter owns the emitter and performs the emission.
    this.router = new TopologyRouter(this.delivery, (error) =>
      this.emit({ type: "topology-error", error }),
    );
    this.ackBatchBytes = options.ackBatchBytes ?? DEFAULT_ACK_BATCH_BYTES;
    this.invokeTimeoutMs = options.invokeTimeoutMs ?? 0;

    // [LAW:locality-or-seam] `AddressedEvent` is the boundary type: every
    //   proxy on the page hears `IPC.event`, and each takes the messages
    //   addressed to it. onEvent splits those into bytes and events. Each IPC
    //   event is one step.
    this.eventHandler = (_event, { to, msg }) => {
      if (to === this.address) this.delivery.step(this.onEvent, msg);
    };
    this.ipc.on(IPC.event, this.eventHandler);

    // Ask main for this proxy's peer and its events. Fire-and-forget.
    this.ipc.send(IPC.register, this.address);
  }

  // [LAW:single-enforcer] Pane bytes flow exclusively through the sink
  //   registry; state events flow through the emitter. The IPC.event wire
  //   format carries both — main sends state via `client.on('*', forward)`
  //   and bytes via `client.attachBytesSink(sink)` — and the renderer
  //   narrows here. The local emitter's type surface still excludes
  //   `PaneOutputMessage`, so announcing a byte message is a compile error,
  //   which is what enforces the split on the renderer side.
  // Bound once: an IPC event steps with no closure.
  private readonly onEvent = (msg: IpcEventMessage): void => {
    if (msg.type === "invoke-reply") {
      this.settle(msg.id, msg.result);
      return;
    }
    if (isPaneOutput(msg)) {
      this.account(msg);
      // [LAW:single-enforcer] Byte dispatch routes through the router.
      this.router.dispatchBytes({ paneId: msg.paneId, data: msg.data });
      return;
    }
    // [LAW:no-ambient-temporal-coupling] connection-state drives the router
    //   lifecycle. onTransportReady wires the execute callback;
    //   onTransportClose tears down all attached sinks.
    if (msg.type === "connection-state") {
      this.currentConnectionState = msg.state;
      if (msg.state.status === "ready") {
        // [LAW:no-ambient-temporal-coupling] A BRIDGE_CLOSED reply can beat
        //   main's `closed` event over IPC; it is the renderer's first word
        //   that this connection dropped. The runner names the connection,
        //   so a late reply from an earlier one retires nothing.
        const run: RunCommand = (cmd) =>
          this.execute(cmd).catch((err: unknown) => {
            if (err instanceof BridgeError && err.code === "BRIDGE_CLOSED")
              this.router.onTransportLost(run);
            throw err;
          });
        this.router.onTransportReady(run);
      } else if (msg.state.status === "closed") {
        this.router.onTransportClose();
      }
    } else if (routesPaneOutput(msg)) {
      // [LAW:single-enforcer] All topology mutations route through the router.
      // The host also reports successful output suppression in wire order.
      this.router.handleNotification(msg);
    }
    this.announce(msg);
  };

  private announce(msg: EmitterMessage): void {
    this.delivery.post(this.emit, msg);
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  get connectionState(): ConnectionState {
    return this.currentConnectionState;
  }

  // ---------------------------------------------------------------------------
  // Event delegation — same overload set as TmuxClient.
  //
  // `TmuxEventMap` does not contain `'output'` or `'extended-output'`;
  // pane bytes flow through `attachBytesSink` only.
  // ---------------------------------------------------------------------------

  on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(event: "*", handler: (ev: EmitterMessage) => void): void;
  on(event: string, handler: (ev: never) => void): void {
    this.emitter.on(event as "*", handler as (ev: EmitterMessage) => void);
  }

  off<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(event: "*", handler: (ev: EmitterMessage) => void): void;
  off(event: string, handler: (ev: never) => void): void {
    this.emitter.off(event as "*", handler as (ev: EmitterMessage) => void);
  }

  // ---------------------------------------------------------------------------
  // Command methods — mirror TmuxClient 1:1. Each call sends one InvokeRequest.
  //
  // [LAW:dataflow-not-control-flow] Every method performs the same operation
  // (build InvokeRequest, call ipc.invoke). Variance lives in the request
  // payload, not in control flow.
  // ---------------------------------------------------------------------------

  execute(command: string): Promise<CommandResponse> {
    const line = parseCommandLine(command);
    if (line instanceof TmuxInvalidCommandError) return Promise.reject(line);
    return this.invoke({ method: "execute", args: [line] });
  }

  listWindows(): Promise<readonly WindowRecord[]> {
    return this.invoke({ method: "listWindows", args: [] });
  }

  listPanes(): Promise<readonly PaneRecord[]> {
    return this.invoke({ method: "listPanes", args: [] });
  }

  listSessions(): Promise<readonly SessionRecord[]> {
    return this.invoke({ method: "listSessions", args: [] });
  }

  sendKeys(target: string | number, keys: string): Promise<CommandResponse> {
    return this.invoke({
      method: "sendKeys",
      args: [paneTarget(target), keys],
    });
  }

  splitWindow(options?: SplitOptions): Promise<CommandResponse> {
    return this.invoke({
      method: "splitWindow",
      args: [options && wireSplit(options)],
    });
  }

  private readonly sizeClaims = new ProxySizeClaims(
    () => !this.closed,
    (id, operation) =>
      this.invoke({ method: "sizeClaim", args: [id, ...operation] }),
  );

  claimSize(): ClientSizeClaim {
    return this.sizeClaims.claim();
  }

  setSize(width: number, height: number): Promise<CommandResponse> {
    return this.invoke({ method: "setSize", args: [width, height] });
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse> {
    return this.invoke({
      method: "setWindowSize",
      args: [windowId, width, height],
    });
  }

  clearWindowSize(windowId: number): Promise<CommandResponse> {
    return this.invoke({ method: "clearWindowSize", args: [windowId] });
  }

  setPaneAction(paneId: number, action: PaneAction): Promise<CommandResponse> {
    return this.invoke({ method: "setPaneAction", args: [paneId, action] });
  }

  get subscriptionOwner(): SubscriptionSurface {
    return this;
  }

  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse> {
    const error = invalidSubscription(name, what, format);
    if (error) return Promise.reject(error);
    return this.invoke({ method: "subscribeRaw", args: [name, what, format] });
  }

  unsubscribe(name: string): Promise<CommandResponse> {
    const error = invalidSubscriptionName(name);
    if (error) return Promise.reject(error);
    return this.invoke({ method: "unsubscribe", args: [name] });
  }

  setFlags(flags: readonly string[]): Promise<CommandResponse> {
    return this.invoke({ method: "setFlags", args: [flags] });
  }

  clearFlags(flags: readonly string[]): Promise<CommandResponse> {
    return this.invoke({ method: "clearFlags", args: [flags] });
  }

  requestReport(paneId: number, report: string): Promise<CommandResponse> {
    return this.invoke({ method: "requestReport", args: [paneId, report] });
  }

  queryClipboard(): Promise<CommandResponse> {
    return this.invoke({ method: "queryClipboard", args: [] });
  }

  async enableCrossSessionLayoutChange(): Promise<void> {
    await this.invoke({ method: "enableCrossSessionLayoutChange", args: [] });
  }

  async disableCrossSessionLayoutChange(): Promise<void> {
    await this.invoke({ method: "disableCrossSessionLayoutChange", args: [] });
  }

  // [LAW:single-enforcer] Byte sink registration delegates to the router,
  //   which owns the SinkRegistry, bootstrap trigger, and topology table.
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    return this.router.attachBytesSink(sink, options);
  }

  /**
   * Stop listening locally and release this proxy's peer in main: its
   * subscriptions, size claims and unacked bytes. Other proxies on the page
   * keep theirs.
   * Does NOT close the main-side TmuxClient — the main process owns that
   * lifecycle (closing a renderer shouldn't tear down tmux for other windows).
   *
   * `detach()` is intentionally NOT exposed on the proxy: it tears down the
   * tmux connection for every renderer that shares the bridge, which is an
   * admin operation the host application owns. Renderers that need to walk
   * away can `close()`; the main process is the single party that may invoke
   * `client.detach()` or `client.close()`.
   */
  close(): void {
    this.delivery.step(this.dispose);
  }

  private readonly dispose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.ipc.removeListener(IPC.event, this.eventHandler);
    this.ipc.send(IPC.unregister, this.address);
    this.pendingAck.clear();
    // No reply reaches this proxy now that it has stopped listening.
    for (const id of [...this.awaitingReply.keys()]) {
      this.settle(id, { status: "bridge-error", error: proxyClosed() });
    }
    this.router.onTransportClose();
    // The proxy's lifecycle is over even though main keeps running. Report
    // `closed{disposed}` so consumers know this proxy will not emit again
    // (and emit a final synthetic event so registered listeners observe it).
    // [LAW:one-source-of-truth] close() is the proxy-side terminator: even if
    // main already broadcast closed{exit|transport-error}, the proxy reports
    // closed{disposed} so the proxy's lifecycle reflects *its* termination
    // cause, not main's. The only suppression is when we already reported
    // closed{disposed} (idempotent close()).
    const alreadyDisposed =
      this.currentConnectionState.status === "closed" &&
      this.currentConnectionState.reason === "disposed";
    if (!alreadyDisposed) {
      this.currentConnectionState = { status: "closed", reason: "disposed" };
      this.announce({
        type: "connection-state",
        state: this.currentConnectionState,
      });
    }
  };

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async invoke<R extends InvokeRequest>(
    req: R,
  ): Promise<RpcResponseMap[R["method"]]> {
    // [LAW:dataflow-not-control-flow] Both the timeout and no-timeout cases
    // run the same shape — `await` a single Promise to a settled envelope.
    // The variability lives in which Promise is awaited, not in whether the
    // await happens. The timeout branch races the IPC call against a timer;
    // when timeout is disabled (the default), the IPC promise is awaited
    // directly with no timer overhead.
    const id = ++this.lastInvokeId;
    const reply = new Promise<InvokeResultEnvelope>((resolve, reject) => {
      // A closed proxy hears no reply on IPC.event.
      if (this.closed) {
        resolve({ status: "bridge-error", error: proxyClosed() });
        return;
      }
      this.awaitingReply.set(id, resolve);
      const call = { proxy: this.address, id, request: req };
      this.ipc.invoke(IPC.invoke, call).then((ret) => {
        const result = replyInReturn(ret);
        if (result !== null) this.settle(id, result);
      }, reject);
    });
    const result = await (
      this.invokeTimeoutMs > 0 ? this.withTimeout(reply, req.method) : reply
    ).finally(() => this.awaitingReply.delete(id));
    if (result.status === "ok") {
      return result.response as RpcResponseMap[R["method"]];
    }
    if (result.status === "tmux-error") {
      throw new TmuxCommandError(result.response);
    }
    // [LAW:single-enforcer] BridgeError reconstruction lives at this seam
    // only — `BridgeError.fromPayload` is the single way a renderer-side
    // typed error is rebuilt from a wire payload. Real Electron's
    // structured-clone serializer drops `.code` on Error subclasses, so the
    // payload pair is what keeps the error machine-distinguishable.
    throw BridgeError.fromPayload(result.error);
  }

  // An id this proxy is not awaiting is a call that timed out or was closed
  // out.
  private settle(id: number, result: InvokeResultEnvelope): void {
    const resolve = this.awaitingReply.get(id);
    if (resolve === undefined) return;
    this.awaitingReply.delete(id);
    resolve(result);
  }

  private withTimeout<T>(p: Promise<T>, method: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new BridgeError(
            "BRIDGE_TIMEOUT",
            `proxy.${method} did not settle within ${this.invokeTimeoutMs}ms`,
          ),
        );
      }, this.invokeTimeoutMs);
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e as Error);
        },
      );
    });
  }

  // [LAW:single-enforcer] Called from the byte-only branch of `onEvent`,
  // so `msg` is statically the pane-output arm of `IpcEventMessage`.
  private account(msg: OutputMessage): void {
    const next = (this.pendingAck.get(msg.paneId) ?? 0) + msg.data.byteLength;
    if (next < this.ackBatchBytes) {
      this.pendingAck.set(msg.paneId, next);
      return;
    }
    this.pendingAck.delete(msg.paneId);
    const ack: AckMessage = { paneId: msg.paneId, bytes: next };
    this.ipc.send(IPC.ack, this.address, ack);
  }
}

/**
 * Create a renderer-side proxy for a `TmuxClient` running in the main process.
 *
 * The returned object has the same public shape as `TmuxClient` but proxies
 * all calls over Electron IPC. Safe under `contextIsolation: true` and
 * `sandbox: true` — the caller supplies `ipcRenderer` (typically via a
 * preload-script contextBridge exposure).
 */
export function createRendererBridge(
  ipcRenderer: IpcRendererLike,
  options?: RendererBridgeOptions,
): TmuxClientProxy {
  return new TmuxClientProxy(ipcRenderer, options);
}

// [LAW:one-source-of-truth] The bridge's channel names, as `./types.ts` defines
// them, so a preload can allow its page exactly these.
export { IPC } from "./types.js";

// Re-export the types a renderer consumer might need without a second import.
export type {
  AddressedEvent,
  InvokeCall,
  InvokeReplyMessage,
  InvokeResultEnvelope,
  InvokeReturn,
  IpcEventMessage,
  IpcRendererLike,
  IpcRendererEventLike,
  IpcRendererOnListener,
  ProxyId,
  RendererBridgeOptions,
} from "./types.js";

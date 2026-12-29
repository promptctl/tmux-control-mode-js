import { ProxySizeClaims } from "../proxy-size-claims.js";
import type { OutputChange } from "../../emitter.js";
import { wireKeys, wireSplit } from "../rpc.js";
// src/connectors/websocket/client.ts
// WebSocket bridge — browser side.
//
// `WebSocketTmuxClient` exposes the bridged subset of `TmuxClient` — every
// method on `RpcProxyApi` (derived from `RpcRequest`) is implemented as a
// Promise that rides the bridge. The class declares `implements RpcProxyApi`
// so adding a new RpcRequest variant on the wire is a compile error here
// until the proxy method is added too. The full TmuxClient surface (e.g.
// admin operations like `detach()` and any non-bridged helpers) is NOT
// proxied — those stay server-side by design.
//
// Production-oriented behaviors baked in:
//   - hello/welcome handshake
//   - request timeouts (per-call deadline surfaced as typed BridgeError)
//   - app-level ping/pong heartbeats (complements transport-level WS pings,
//     which browsers hide from userland)
//   - outbound queue during connection setup and reconnection
//   - reconnect with exponential backoff + jitter (opt-in)
//   - typed BridgeError rejections — consumers branch on `error.code`
//   - graceful `draining` handling: no new calls accepted after drain signal
//
// [LAW:decomposition] Three collaborators each own one concern that was
// previously fused into this class: `Outbox` (call correlation + timeout + the
// un-transmitted send queue), `Heartbeat` (ping/pong liveness), and
// `ReconnectController` (retry budget + backoff + retry timer). This class is
// the wiring shell + protocol spine: it owns connection-state authority, frame
// ingress/dispatch, socket open/close, and the RPC-proxy facade.
// [LAW:single-enforcer] `finalizeConnection` is the only cleanup site; every
// close/error/reconnect flows through it. It drains the outbox and stops the
// heartbeat together so callers cannot observe a half-closed client.

import {
  sameConnectionState,
  type ConnectionState,
} from "../../connection-state.js";
import {
  TypedEmitter,
  routesPaneOutput,
  type EmitterMessage,
  type TmuxEventMap,
} from "../../emitter.js";

// Internal structural view of TypedEmitter's untyped implementation signature.
// TypedEmitter's public API uses typed overloads; the WebSocket client deals
// in strings (method name → event name) and needs to invoke the underlying
// implementation signature without re-implementing the overload set.
interface EmitterImpl {
  on(event: string, handler: (ev: never) => void): void;
  off(event: string, handler: (ev: never) => void): void;
}
import {
  isPaneOutput,
  type CommandResponse,
  type CommandResult,
  type OutputMessage,
  type PaneAction,
  type PaneRecord,
  type SessionRecord,
  type TmuxMessage,
  type WindowRecord,
} from "../../protocol/types.js";
import type {
  ClientSizeClaim,
  ClientSizeSurface,
  SplitOptions,
  SubscriptionSurface,
  TmuxConnection,
} from "../../client.js";

import type { RpcProxyApi, RpcResponseMap } from "../rpc.js";
import { type AttachOptions, type BytesSink } from "../../pane-output.js";
import { TopologyRouter, type RunCommand } from "../../topology-router.js";
import { DeliveryQueue } from "../../delivery-queue.js";
import {
  parseCommandLine,
  parseFormatSubscription,
  parseSubscriptionName,
  TmuxInvalidCommandError,
} from "../../protocol/command-input.js";
import {
  BridgeError,
  decodePaneOutput,
  encodeClientFrame,
  isPaneOutputFrame,
  parseServerFrame,
  toBridgeProtocolError,
  truncateCloseReason,
  type ReceivedResultFrame,
  type FrameByKind,
  type ReceivedServerFrame,
  type RpcMethod,
  type WelcomeFrame,
  type WelcomeLimits,
} from "./protocol.js";

import type { BrowserWebSocketLike, ReconnectPolicy } from "./types.js";
import { WEBSOCKET_OPEN } from "./types.js";
import { Heartbeat } from "./heartbeat.js";
import {
  minDurationMs,
  parseDurationMs,
  parseHeartbeatInterval,
  type DurationMs,
  type HeartbeatInterval,
} from "./limits.js";
import { Outbox } from "./outbox.js";
import {
  ReconnectController,
  type ReconnectDecision,
} from "./reconnect-controller.js";
import { isRefusal } from "./close-code.js";

// How a connection the client did not keep ends: closed for good in the
// state it names (the consumer closed it, or the server refused it), or the
// reconnect controller's decision.
type Closed = Extract<ConnectionState, { status: "closed" }>;
type ConnectionEnding =
  | {
      readonly kind: "closed";
      readonly state: Closed;
    }
  | ReconnectDecision;

// [LAW:no-ambient-temporal-coupling] Explicit callers wait for the same
// welcome across retries. Automatic startup has no promise to reject.
class PendingConnect {
  resolve!: () => void;
  reject!: (error: Error) => void;
  readonly promise = new Promise<void>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export { BridgeError, type BridgeErrorCode } from "../errors.js";
export type { BrowserWebSocketLike, ReconnectPolicy } from "./types.js";

export interface WebSocketTmuxClientOptions {
  /** Endpoint URL. */
  readonly url: string;
  /** Custom WebSocket factory. Default: `new WebSocket(url, subprotocol)`. */
  readonly createWebSocket?: (
    url: string,
    subprotocol?: string | string[],
  ) => BrowserWebSocketLike;
  /** Subprotocol for handshake (useful to carry a bearer token). */
  readonly subprotocol?: string | string[];
  /** Reconnect policy; each field's shape is on `ReconnectPolicy`, and one
   *  outside it makes the constructor throw `BRIDGE_INVALID_ARG`. Default: no
   *  reconnect. */
  readonly reconnect?: ReconnectPolicy;
  /** Per-call timeout: an integer number of ms in [1, 2^31-1] or the
   *  constructor throws `BRIDGE_INVALID_ARG`. Default: 30000. The server's
   *  welcome value wins if smaller. */
  readonly requestTimeoutMs?: number;
  /** App-level ping interval ms: `0` disables, otherwise an integer number of
   *  ms in [1, 2^31-1] or the constructor throws `BRIDGE_INVALID_ARG`.
   *  Default: the server's welcome value. */
  readonly heartbeatIntervalMs?: number;
  /** Pong timeout ms: an integer number of ms in [1, 2^31-1] or the
   *  constructor throws `BRIDGE_INVALID_ARG`. Default: 10000. */
  readonly heartbeatTimeoutMs?: number;
  /** Handshake timeout ms, from opening the socket to the server's welcome:
   *  an integer number of ms in [1, 2^31-1] or the constructor throws
   *  `BRIDGE_INVALID_ARG`. Default: 10000. */
  readonly handshakeTimeoutMs?: number;
  /** Connect at construction. Default: true. */
  readonly autoConnect?: boolean;
  readonly onError?: (error: BridgeError) => void;
  readonly onDraining?: (deadlineMs: number) => void;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULTS = Object.freeze({
  requestTimeoutMs: 30_000,
  heartbeatTimeoutMs: 10_000,
  handshakeTimeoutMs: 10_000,
}) satisfies Record<string, number>;

// ---------------------------------------------------------------------------
// WebSocketTmuxClient
// ---------------------------------------------------------------------------

export class WebSocketTmuxClient
  implements RpcProxyApi, TmuxConnection, SubscriptionSurface, ClientSizeSurface
{
  private readonly emitter = new TypedEmitter();
  // [LAW:single-enforcer] When consumer code runs: every entry point — a
  //   public method, a socket event, a timer, a promise's continuation — is
  //   one step, and the listeners, error handlers and sinks it notified hear
  //   of it once the step has committed. No transition here is ordered for
  //   the sake of a callback that re-enters.
  private readonly delivery = new DeliveryQueue();
  private readonly emit = (msg: EmitterMessage): void => this.emitter.emit(msg);
  private readonly notifyError = (err: BridgeError): void =>
    this.opts.onError?.(err);
  private readonly notifyDraining = (deadlineMs: number): void =>
    this.opts.onDraining?.(deadlineMs);
  // [LAW:one-source-of-truth] All byte routing, topology, and bootstrap logic
  //   lives in TopologyRouter. This client injects execute() as the command runner.
  // [LAW:effects-at-boundaries] The router describes a bootstrap failure; this
  //   adapter performs the emission (emitter and queue are declared above, so
  //   their initializers have already run when this one does).
  private readonly router = new TopologyRouter(this.delivery, (error) =>
    this.emit({ type: "topology-error", error }),
  );
  // [LAW:decomposition] Call correlation + timeout + the un-transmitted send
  // queue live in one collaborator; this shell holds no in-flight call state.
  private readonly outbox: Outbox;
  // [LAW:decomposition] Reconnect budget + backoff + retry timer.
  private readonly reconnect: ReconnectController;
  // Enables this client holds; the server-side peer forgets them on reconnect.
  private crossSessionLayoutEnables = 0;
  // [LAW:parse-dont-validate] The consumer's timing choices, stamped once in
  // the constructor so a bad value fails there with its option's name, not
  // at every welcome or every call. `undefined` for the interval means "the
  // server's".
  private readonly heartbeatIntervalMs: HeartbeatInterval | undefined;
  // How long each deadline waits on the peer, keyed by the deadline it bounds.
  private readonly peerTimeoutMs: Readonly<Record<PeerDeadline, DurationMs>>;
  private readonly requestTimeoutMs: DurationMs;

  // [LAW:one-source-of-truth] Everything scoped to one connection is this one
  //   value — its socket, and once welcomed its limits, heartbeat and runner —
  //   so ending the connection drops all of it in one assignment; release()
  //   stops what it lent outside itself (listeners, timers, the router's
  //   runner). Null while there is no connection: closed, or in backoff.
  private connection: Connection | null = null;
  private nextId = 0;
  private userRequestedClose = false;
  // [LAW:one-source-of-truth] The published ConnectionState; setConnectionState()
  //   is the only writer. Decisions about a connection read `connection`; the
  //   client reads this only for what it is between connections — closed for
  //   good, or reconnecting.
  private currentConnectionState: ConnectionState = { status: "connecting" };
  private pendingConnect?: PendingConnect;
  private hasReachedReadyOnce = false;
  private lastError: Error | undefined = undefined;

  constructor(private readonly opts: WebSocketTmuxClientOptions) {
    this.heartbeatIntervalMs =
      opts.heartbeatIntervalMs === undefined
        ? undefined
        : parseHeartbeatInterval(
            "heartbeatIntervalMs",
            opts.heartbeatIntervalMs,
          );
    this.peerTimeoutMs = {
      handshake: parseDurationMs(
        "handshakeTimeoutMs",
        opts.handshakeTimeoutMs ?? DEFAULTS.handshakeTimeoutMs,
      ),
      heartbeat: parseDurationMs(
        "heartbeatTimeoutMs",
        opts.heartbeatTimeoutMs ?? DEFAULTS.heartbeatTimeoutMs,
      ),
    };
    this.requestTimeoutMs = parseDurationMs(
      "requestTimeoutMs",
      opts.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    );
    // [LAW:decomposition] Wire the collaborators: the outbox transmits through
    // the shell's ready/OPEN gate; the reconnect controller reopens the socket
    // when its backoff timer fires. Neither knows connection state directly.
    this.outbox = new Outbox((frame) => this.transmitFrame(frame));
    this.reconnect = new ReconnectController(opts.reconnect, {
      onRetry: () => this.delivery.step(() => this.openSocket()),
    });
    if (opts.autoConnect ?? true) {
      this.delivery.step(() => this.open());
    }
  }

  // -------------------------------------------------------------------------
  // Public state
  // -------------------------------------------------------------------------
  get connectionState(): ConnectionState {
    return this.currentConnectionState;
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------
  /** Open or join the current connection and wait for the server's welcome.
   *  A scheduled retry keeps the wait pending. A permanent failure or close()
   *  rejects it. Calling connect() again after closure starts a new attempt. */
  connect(): Promise<void> {
    const refusal = this.drainRefusal();
    if (refusal) return Promise.reject(refusal);
    if (this.pendingConnect) return this.pendingConnect.promise;
    if (this.connection?.phase.kind === "ready") return Promise.resolve();
    // Register before opening. The socket factory can fail synchronously,
    // and an error listener can already be opening the next connection.
    const pending = new PendingConnect();
    this.pendingConnect = pending;
    this.delivery.step(() => this.open());
    return pending.promise;
  }

  private open(): void {
    // [LAW:one-source-of-truth] Gate on the physical connection facts — a
    // live socket or an armed retry timer — not on connectionState. The
    // initial state is "connecting" before any socket exists (the unified
    // union has no idle variant), so a status guard would make connect() a
    // permanent no-op under autoConnect: false.
    // [LAW:no-ambient-temporal-coupling] During reconnect backoff the timer
    // owns the retry; the timer check keeps a manual connect() from opening
    // a second socket underneath it.
    if (this.connection !== null || this.reconnect.isPending()) {
      return;
    }
    this.userRequestedClose = false;
    // [LAW:no-ambient-temporal-coupling] connect() is the consumer-initiated
    // episode boundary: the retry budget and the episode's error belong to
    // the previous episode and must not leak into this one. openSocket() is
    // NOT the reset point — the reconnect timer also calls it, and resetting
    // there would make maxAttempts unreachable.
    this.reconnect.reset();
    this.lastError = undefined;
    this.openSocket();
  }

  async close(): Promise<void> {
    this.delivery.step(() => this.dispose());
  }

  private dispose(): void {
    // [LAW:one-source-of-truth] Contract: when this resolves, no pending
    // promise remains in flight. The pre-fix bug (M3) left pending alive
    // until the async ws.onclose fired, giving callers a window where
    // `await client.close()` returned but their promises were unsettled.
    // Driving finalize inline closes that window, and removes the socket's
    // listeners, so its later close event never reaches the client.
    this.userRequestedClose = true;
    // [LAW:single-enforcer] The controller is the sole owner of the retry
    // timer's teardown; cancelling here guarantees no scheduled retry fires
    // after this close.
    this.reconnect.cancel();
    // bye ends a running session, so it goes through the ready gate: the
    // server reads one before its handshake ends as a protocol error.
    this.transmitFrame(encodeClientFrame({ k: "bye" }));
    this.end(1000, "client close");
  }

  // [LAW:single-enforcer] The one way the client ends a connection it has
  //   decided is over — closed by the consumer, a failed or overdue
  //   handshake, a missed pong. It ends at the decision, not when the peer
  //   answers the close handshake: the peer may be the one that has stopped
  //   answering.
  // [LAW:no-ambient-temporal-coupling] Finalize first: it removes the
  //   socket's listeners and commits the state, so the close event — fired
  //   inside close() or long after it — reaches nothing. close() on a
  //   CONNECTING socket aborts its opening handshake.
  // [LAW:no-silent-failure] close() throws only for a code outside 1000 and
  //   3000–4999 or a reason over 123 bytes, which CloseCode and the
  //   truncation rule out; a socket that throws anyway is a fault, raised
  //   from a step whose state has already committed.
  private end(code: CloseCode, reason: string): void {
    const conn = this.connection;
    this.finalizeConnection(
      new BridgeError("BRIDGE_CLOSED", reason),
      undefined,
    );
    conn?.ws.close(code, truncateCloseReason(reason));
  }

  // -------------------------------------------------------------------------
  // Event subscription — matches TmuxClient.on / off exactly.
  //
  // `TmuxEventMap` does not contain `'output'` or `'extended-output'`;
  // pane bytes flow through `attachBytesSink` only.
  // -------------------------------------------------------------------------

  on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(event: "*", handler: (ev: EmitterMessage) => void): void;
  on(event: string, handler: (ev: never) => void): void {
    (this.emitter as unknown as EmitterImpl).on(event, handler);
  }

  off<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(event: "*", handler: (ev: EmitterMessage) => void): void;
  off(event: string, handler: (ev: never) => void): void {
    (this.emitter as unknown as EmitterImpl).off(event, handler);
  }

  // -------------------------------------------------------------------------
  // Proxied TmuxClient methods — signatures match exactly
  // -------------------------------------------------------------------------
  execute(command: string): Promise<CommandResponse> {
    const line = parseCommandLine(command);
    if (line instanceof TmuxInvalidCommandError) return Promise.reject(line);
    return this.call("execute", [line]);
  }

  listWindows(): Promise<readonly WindowRecord[]> {
    return this.call("listWindows", []);
  }

  listPanes(): Promise<readonly PaneRecord[]> {
    return this.call("listPanes", []);
  }

  listSessions(): Promise<readonly SessionRecord[]> {
    return this.call("listSessions", []);
  }

  sendKeys(target: string | number, keys: string): Promise<CommandResult> {
    const args = wireKeys(target, keys);
    return args === null ? Promise.resolve(null) : this.call("sendKeys", args);
  }

  splitWindow(options: SplitOptions = {}): Promise<CommandResponse> {
    return this.call("splitWindow", [wireSplit(options)]);
  }

  private readonly sizeClaims = new ProxySizeClaims(
    () => this.currentConnectionState.status !== "closed",
    (id, operation) => this.call("sizeClaim", [id, ...operation]),
  );

  claimSize(): ClientSizeClaim {
    return this.sizeClaims.claim();
  }

  setSize(width: number, height: number): Promise<CommandResult> {
    return this.call("setSize", [width, height]);
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResult> {
    return this.call("setWindowSize", [windowId, width, height]);
  }

  clearWindowSize(windowId: number): Promise<CommandResult> {
    return this.call("clearWindowSize", [windowId]);
  }

  setPaneAction(paneId: number, action: PaneAction): Promise<CommandResponse> {
    return this.call("setPaneAction", [paneId, action]);
  }

  get subscriptionOwner(): SubscriptionSurface {
    return this;
  }

  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResult> {
    const subscription = parseFormatSubscription(name, what, format);
    if (subscription instanceof TmuxInvalidCommandError)
      return Promise.reject(subscription);
    return this.call("subscribeRaw", subscription);
  }

  unsubscribe(name: string): Promise<CommandResult> {
    const parsedName = parseSubscriptionName(name);
    if (parsedName instanceof TmuxInvalidCommandError)
      return Promise.reject(parsedName);
    return this.call("unsubscribe", [parsedName]);
  }

  setFlags(flags: readonly string[]): Promise<CommandResponse> {
    return this.call("setFlags", [flags]);
  }

  clearFlags(flags: readonly string[]): Promise<CommandResponse> {
    return this.call("clearFlags", [flags]);
  }

  requestReport(paneId: number, report: string): Promise<CommandResponse> {
    return this.call("requestReport", [paneId, report]);
  }

  queryClipboard(): Promise<CommandResponse> {
    return this.call("queryClipboard", []);
  }

  // Coverage is held by this connection's server-side peer, which a
  // reconnect replaces with a fresh one holding none. The client owns the
  // count of outstanding enables and replays it on every welcome, so
  // coverage survives a reconnect the way it does on a direct TmuxClient.
  async enableCrossSessionLayoutChange(): Promise<void> {
    await this.call("enableCrossSessionLayoutChange", []);
    this.crossSessionLayoutEnables += 1;
  }

  // Both count changes follow the server's accepted outcome. A refusal
  // before dispatch or from tmux leaves this reference available to replay.
  async disableCrossSessionLayoutChange(): Promise<void> {
    await this.call("disableCrossSessionLayoutChange", []);
    this.crossSessionLayoutEnables = Math.max(
      0,
      this.crossSessionLayoutEnables - 1,
    );
  }

  // [LAW:no-silent-failure] A replay the new server refuses leaves coverage
  // off; the client's error channel says so.
  // [LAW:single-enforcer] A replay belongs to the connection `conn`. One
  //   refused after that connection ended is its end, which `closed` or
  //   `reconnecting` already announced — the router's identity rule for late
  //   evidence about an earlier connection.
  //   An enable sent after it ended would queue for the next connection, whose
  //   welcome replays the full count again.
  private replayCrossSessionLayoutEnables(conn: Connection): void {
    for (
      let i = 0;
      i < this.crossSessionLayoutEnables && this.connection === conn;
      i++
    ) {
      void this.delivery.settle(
        () => this.call("enableCrossSessionLayoutChange", []),
        (replayed) => {
          if (replayed.ok || this.connection !== conn) return;
          const err = replayed.error;
          this.emitError(
            err instanceof BridgeError
              ? err
              : new BridgeError(
                  "BRIDGE_INTERNAL",
                  `re-enabling cross-session layout coverage after reconnect failed: ${err instanceof Error ? err.message : typeof err}`,
                ),
          );
        },
      );
    }
  }

  // [LAW:one-source-of-truth] All sink registration, topology bootstrap,
  //   and scope dispatch is owned by TopologyRouter — no duplication here.
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    return this.router.attachBytesSink(sink, options);
  }

  // detach() is intentionally NOT exposed: it tears down the tmux client for
  // every browser sharing the bridge, which is an admin operation owned by
  // the server-side host. Browsers can `close()` to drop their own session.

  // -------------------------------------------------------------------------
  // Internal: call dispatch
  // -------------------------------------------------------------------------
  private drainRefusal(): BridgeError | undefined {
    // [LAW:one-source-of-truth] A server-announced drain is a fact about the
    //   connection that carried it, not a lifecycle phase — ConnectionState
    //   has no draining variant, and the connection stays "ready" until the
    //   server closes it. It only refuses new calls, and ends with its
    //   connection, so calls made during backoff queue for the next one.
    const phase = this.connection?.phase;
    if (phase?.kind === "ready" && phase.draining)
      return new BridgeError("BRIDGE_CLOSED", "server is draining");
  }

  private call<M extends RpcMethod>(
    method: M,
    args: readonly unknown[],
  ): Promise<RpcResponseMap[M]> {
    if (
      this.currentConnectionState.status === "closed" ||
      this.userRequestedClose
    ) {
      return Promise.reject(
        new BridgeError("BRIDGE_CLOSED", "client is closed"),
      );
    }
    const refusal = this.drainRefusal();
    if (refusal) return Promise.reject(refusal);

    const id = this.id();
    const frame = encodeClientFrame({ k: "call", id, method, args });
    return this.outbox.enqueue(id, method, frame, this.effectiveTimeoutMs());
  }

  private id(): string {
    this.nextId += 1;
    return `r${this.nextId}`;
  }

  // The consumer's bound until a welcome lands (calls queue in the outbox
  // before then), and the connection's, set at its welcome, after.
  private effectiveTimeoutMs(): DurationMs {
    const phase = this.connection?.phase;
    return phase?.kind === "ready"
      ? phase.requestTimeoutMs
      : this.requestTimeoutMs;
  }

  // -------------------------------------------------------------------------
  // Internal: socket lifecycle
  // -------------------------------------------------------------------------
  private openSocket(): void {
    this.setConnectionState({ status: "connecting" });
    const factory =
      this.opts.createWebSocket ??
      ((url: string, subprotocol?: string | string[]) =>
        new (
          globalThis as {
            WebSocket: new (
              url: string,
              protocols?: string | string[],
            ) => BrowserWebSocketLike;
          }
        ).WebSocket(url, subprotocol));
    let ws: BrowserWebSocketLike;
    try {
      ws = factory(this.opts.url, this.opts.subprotocol);
    } catch (err) {
      const error = new BridgeError(
        "BRIDGE_INTERNAL",
        `failed to create WebSocket: ${err instanceof Error ? err.message : String(err)}`,
      );
      // [LAW:no-silent-failure] Reported, and recorded as lastError so the
      //   close reads transport-error rather than a clean exit.
      this.emitError(error);
      this.finalizeConnection(error, undefined);
      return;
    }
    ws.binaryType = "arraybuffer";
    // [LAW:dataflow-not-control-flow] No `if (stale) return` guard in any
    // listener: release() removes them, so a socket the client has let go
    // finds no listener to invoke. The message listener's readyState check
    // below is the WebSocket standard's delivery rule, which holds for the
    // current socket too.
    // Built once per socket, each acting on its own connection; every socket
    // event is one step, and a message allocates no closure.
    const onOpen = (): void => this.delivery.step(this.onOpen, ws);
    const read = (data: unknown): void => this.onMessage(conn, data);
    // [LAW:single-enforcer] WHATWG WebSockets delivers a message only while
    //   the socket is OPEN ("if ready state is not OPEN, then return"); ws
    //   keeps delivering in CLOSING. This is the one place the client holds
    //   every socket to the standard's rule, so a socket it has begun closing
    //   says nothing more to it. A delivery rule, not a staleness check.
    const onMessage = (event: { data: unknown }): void => {
      if (ws.readyState === WEBSOCKET_OPEN)
        this.delivery.step(read, event.data);
    };
    const onClose = (event: { code?: number; reason?: string }): void =>
      this.delivery.step(this.onClose, event);
    const onError = (): void => this.delivery.step(this.onError);
    // [LAW:no-ambient-temporal-coupling] The handshake's deadline is its
    //   phase's, so it cannot outlive it: the welcome and release() clear it,
    //   and it only passes while its connection is current and unwelcomed.
    //   It runs from the socket's creation, since a socket stuck opening
    //   leaves the client as 'connecting' as one that never hears a welcome.
    // No welcome in time: the peer has stopped answering, or never started.
    const deadline = setTimeout(
      () => this.delivery.step(() => this.peerTimedOut("handshake")),
      this.peerTimeoutMs.handshake,
    );
    deadline.unref?.();
    // [LAW:no-ambient-temporal-coupling] The connection is built and current
    //   before any listener is attached, so no event can reach it unbuilt.
    const conn: Connection = {
      ws,
      detach: () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
      },
      phase: { kind: "handshake", deadline },
      fatal: undefined,
    };
    this.connection = conn;
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    // Stays for the socket's life (BrowserWebSocketLike): detach leaves it.
    ws.addEventListener("error", ignoreLateError);
  }

  // Socket listeners, bound once.
  private readonly onOpen = (ws: BrowserWebSocketLike): void => {
    sendOn(ws, encodeClientFrame({ k: "hello" }));
  };

  // Error events in the browser are opaque. Treat as a connection error; the
  // 'close' that follows will drive the actual teardown.
  private readonly onError = (): void => {
    this.emitError(new BridgeError("BRIDGE_INTERNAL", "websocket error"));
  };

  // [LAW:single-enforcer] The one place an inbound frame meets the connection
  //   phase. The welcome is the only frame that moves a connection out of its
  //   handshake, so until it lands the client reads a handshake, and after it
  //   a stream; the phase's reader decides which frames it admits and what a
  //   fault does. `conn` is the connection whose socket delivered the message:
  //   its listeners are removed when it ends, so it is the current one.
  // [LAW:types-are-the-program] Each reader is handed what its phase reads:
  //   a handshake its connection and the Handshake the welcome ends; a
  //   stream its Ready. The phase is narrowed once, here, so no handler
  //   holds a type the welcome could falsify.
  private onMessage(conn: Connection, data: unknown): void {
    const { phase } = conn;
    switch (phase.kind) {
      case "handshake":
        this.read(WebSocketTmuxClient.handshake, { conn, phase }, data);
        return;
      case "ready":
        this.read(WebSocketTmuxClient.stream, phase, data);
        return;
    }
  }

  private read<Ctx>(reader: PhaseReader<Ctx>, ctx: Ctx, data: unknown): void {
    let inbound: Inbound;
    try {
      inbound = decodeInbound(data);
    } catch (err) {
      // [LAW:single-enforcer] Normalization lives in toBridgeProtocolError.
      reader.fault(this, ctx, toBridgeProtocolError(err));
      return;
    }
    // A text frame names its kind; pane output arrives unwrapped, so no chunk
    // on the hottest path allocates a frame around it.
    if ("k" in inbound) readFrame(reader.frames, this, ctx, inbound);
    else reader.output(this, ctx, inbound);
  }

  // A connection the client has found broken — a failed or overdue
  //   handshake, a missed pong. `err` is why it ended, and the close reason
  //   says the same; the calls it drops reject BRIDGE_CLOSED, the connection
  //   having closed under them.
  // [LAW:no-ambient-temporal-coupling] Report first: emitError records
  //   lastError, which the end reads to publish transport-error (or
  //   reconnecting with lastError).
  private failConnection(code: CloseCode, err: BridgeError): void {
    this.emitError(err);
    this.end(code, err.toPayload().message);
  }

  // [LAW:one-source-of-truth] Close code 4000 means one thing, a peer that
  //   did not answer in time; `what` names which deadline passed.
  private peerTimedOut(what: PeerDeadline): void {
    this.failConnection(
      4000,
      new BridgeError(
        "BRIDGE_CLOSED",
        `${what} timeout after ${this.peerTimeoutMs[what]}ms`,
      ),
    );
  }

  // [LAW:dataflow-not-control-flow] One reader per phase, each a mapped table
  //   over every ServerFrame kind plus pane output, so a new kind is a
  //   compile-time error in both phases rather than a runtime "unknown kind"
  //   branch. Declared in the class so the handlers they call stay private:
  //   each runs inside a socket event's step and posts to it.
  // The handshake: the server sends its welcome in the step that starts the
  //   connection and nothing before it but a fatal error (server.ts), so any
  //   other frame is a protocol fault, and a fault fails the connection.
  private static readonly beforeWelcome = (
    self: WebSocketTmuxClient,
    _at: Handshaking,
    f: { readonly k: string },
  ): void => self.failConnection(4002, outOfPhase(f.k, "before welcome"));

  private static readonly handshake: PhaseReader<Handshaking> = {
    fault: (self, _at, err) => self.failConnection(4002, err),
    output: (self, at) =>
      WebSocketTmuxClient.beforeWelcome(self, at, { k: "output" }),
    frames: {
      welcome: (self, at, f) => self.onWelcome(at, f),
      error: (self, at, f) => {
        at.conn.fatal = BridgeError.fromPayload(f.error);
        self.emitError(at.conn.fatal);
      },
      event: WebSocketTmuxClient.beforeWelcome,
      result: WebSocketTmuxClient.beforeWelcome,
      pong: WebSocketTmuxClient.beforeWelcome,
      draining: WebSocketTmuxClient.beforeWelcome,
    },
  };

  // The stream: a bad frame is reported, and the connection stays up.
  private static readonly stream: PhaseReader<Ready> = {
    fault: (self, _ready, err) => self.emitError(err),
    output: (self, _ready, msg) => self.dispatchEvent(msg),
    frames: {
      welcome: (self, _ready, f) =>
        self.emitError(outOfPhase(f.k, "after welcome")),
      error: (self, _ready, f) =>
        self.emitError(BridgeError.fromPayload(f.error)),
      event: (self, _ready, f) =>
        routesPaneOutput(f.msg)
          ? self.dispatchEvent(f.msg)
          : self.announce(f.msg),
      result: (self, _ready, f) => self.onResult(f),
      pong: (_self, ready, f) => ready.heartbeat.onPong(f.id),
      draining: (self, ready, f) => self.onDraining(ready, f.deadlineMs),
    },
  };

  private onWelcome({ conn, phase }: Handshaking, frame: WelcomeFrame): void {
    // Reaching ready is the success point: reset the retry budget for the next
    // episode. This is the single reset that covers both entry paths — it is
    // load-bearing for the retry-timer path (onRetry → openSocket → onWelcome,
    // where connect() never ran) and redundant-but-harmless (reset() is
    // idempotent) for the manual connect() path.
    this.reconnect.reset();
    // [LAW:one-source-of-truth] lastError describes the current reconnecting
    // episode only. Wiping it on entry into ready means any *subsequent* close
    // maps from a clean slate — a clean exit can't be misreported as
    // transport-error because of a stale error from before the last reconnect.
    this.lastError = undefined;
    // The runner is this connection's, for the router to retire with it.
    const ready: Ready = {
      kind: "ready",
      requestTimeoutMs: minDurationMs(
        this.requestTimeoutMs,
        frame.limits.requestTimeoutMs,
      ),
      heartbeat: this.heartbeatFor(conn.ws, frame.limits),
      run: (cmd) => this.execute(cmd),
      draining: false,
    };
    clearTimeout(phase.deadline);
    conn.phase = ready;
    ready.heartbeat.start();
    // [LAW:no-ambient-temporal-coupling] Deliver the old stream's gap
    // before reconnected starts a new picture, even on a quiet pane.
    // A synchronous reply during replay belongs to the new stream.
    this.router.onTransportReady(ready.run, () => {
      this.setConnectionState({ status: "ready" });
      this.replayCrossSessionLayoutEnables(conn);
      this.outbox.flush();
    });
    // [LAW:no-ambient-temporal-coupling] A replay or a ready listener can
    // close this socket synchronously. Only a welcome that survived both
    // leaves an explicit caller a connection it can use.
    this.delivery.post(this.completeWelcome, conn);
  }

  private readonly completeWelcome = (conn: Connection): void => {
    if (this.connection !== conn) return;
    const refusal = this.drainRefusal();
    if (refusal) this.pendingConnect?.reject(refusal);
    else this.pendingConnect?.resolve();
    this.pendingConnect = undefined;
  };

  private onResult(frame: ReceivedResultFrame): void {
    const violation = this.outbox.settle(frame);
    if (violation !== undefined) this.emitError(violation);
  }

  private onDraining(ready: Ready, deadlineMs: number): void {
    // The server keeps serving in-flight calls until the deadline, so the
    // connection stays "ready"; only new calls are refused (see call()).
    ready.draining = true;
    this.delivery.post(this.notifyDraining, deadlineMs);
  }

  private dispatchEvent(msg: TmuxMessage | OutputChange): void {
    // [LAW:single-enforcer] Pane bytes flow exclusively through the router's
    //   byte-dispatch path. ChunkPayload strips wire discriminator fields before
    //   dispatch — sinks receive only {paneId, data}.
    if (isPaneOutput(msg)) {
      this.router.dispatchBytes({ paneId: msg.paneId, data: msg.data });
      return;
    }
    // [LAW:one-source-of-truth] Topology mutations live in TopologyRouter.
    //   This adapter remains unaware of topology update logic.
    this.router.handleNotification(msg);
    this.announce(msg);
  }

  private readonly onClose = (event: {
    code?: number;
    reason?: string;
  }): void => {
    const reason =
      event.reason !== undefined && event.reason.length > 0
        ? event.reason
        : event.code !== undefined
          ? `close ${event.code}`
          : "closed";
    const err = new BridgeError("BRIDGE_CLOSED", reason);
    this.finalizeConnection(err, event.code);
  };

  // `serverCloseCode` is the code of a close the server sent, `undefined`
  //   for an end the client decided itself: only the server refuses.
  private finalizeConnection(
    err: BridgeError,
    serverCloseCode: number | undefined,
  ): void {
    // [LAW:single-enforcer] Idempotency guard: a client already closed has
    // nothing left to end — a close() once the client is closed. A released
    // socket's events never get here: release() removed its listeners.
    // [LAW:one-source-of-truth] The guard derives from the one state field:
    // "closed" is exactly the condition under which a second finalize must
    // be a no-op; openSocket() re-arms by entering "connecting".
    if (this.currentConnectionState.status === "closed") return;

    // [LAW:single-enforcer] The one place a connection ends: its value is
    // dropped, and release() stops what it lent outside itself.
    // [LAW:no-ambient-temporal-coupling] It goes BEFORE draining, so a
    // rejection handler running synchronously inside drain() never observes
    // a connection that has ended.
    const conn = this.connection;
    this.connection = null;
    this.sizeClaims.retire();
    if (conn !== null) this.release(conn);

    // [LAW:one-source-of-truth] The outbox is the only structure holding
    // in-flight calls or queued frames; draining it rejects both. The
    // pre-fix bug (M2) was a separate outbox surviving teardown, then
    // re-sending frames whose caller was already rejected.
    this.outbox.drain(err);

    // [LAW:dataflow-not-control-flow] How the connection ends is one value;
    // this switch maps it onto connection state and does nothing else. A
    // consumer's close and a server's refusal (isRefusal) never retry, so only
    // the remaining ends ask the controller, which arms the retry timer (if
    // any) inside schedule() — its sole owner.
    // [LAW:no-ambient-temporal-coupling] Every end but a scheduled retry is
    //   permanent: it ends all sinks and retires the runner. Sinks survive a
    //   reconnect.
    // A refusal reads the server's own account when its fatal frame arrived,
    //   else the close's reason, which says the same, cut short.
    const ending: ConnectionEnding = this.userRequestedClose
      ? { kind: "closed", state: { status: "closed", reason: "disposed" } }
      : isRefusal(serverCloseCode)
        ? {
            kind: "closed",
            state: {
              status: "closed",
              reason: "refused",
              error: conn?.fatal ?? err,
            },
          }
        : this.reconnect.schedule();
    switch (ending.kind) {
      case "closed":
        this.closePermanently(ending.state, err);
        return;
      case "disabled":
        // [LAW:one-source-of-truth] lastError distinguishes an error-driven
        // close from a clean exit; onWelcome clears it on entry into ready.
        this.closePermanently(
          {
            status: "closed",
            reason: this.lastError !== undefined ? "transport-error" : "exit",
          },
          this.lastError ?? err,
        );
        return;
      case "exhausted": {
        const exhausted = new BridgeError(
          "BRIDGE_CLOSED",
          `reconnect gave up after ${ending.maxAttempts} attempts`,
        );
        this.emitError(exhausted);
        this.closePermanently(
          { status: "closed", reason: "transport-error" },
          exhausted,
        );
        return;
      }
      case "scheduled":
        this.setConnectionState({
          status: "reconnecting",
          attempt: ending.attempt,
          ...(this.lastError !== undefined
            ? { lastError: this.lastError }
            : {}),
        });
        return;
    }
  }

  // [LAW:single-enforcer] A terminal close ends both the sinks and the
  // explicit wait before an observer can start a new connection.
  private closePermanently(state: Closed, error: Error): void {
    this.router.onTransportClose();
    this.setConnectionState(state);
    this.pendingConnect?.reject(
      state.reason === "refused" ? state.error : error,
    );
    this.pendingConnect = undefined;
  }

  // What an ended connection still holds outside itself: its listeners on the
  // socket — removed first, so no late event from it reaches the client — and
  // what its phase lent: a handshake its deadline; a ready connection the
  // heartbeat's timers and the runner the router holds.
  // [LAW:no-ambient-temporal-coupling] The router retires the runner before
  //   finalize drains the outbox, so the rejections read as the drop they are.
  private release(conn: Connection): void {
    conn.detach();
    const { phase } = conn;
    switch (phase.kind) {
      case "handshake":
        clearTimeout(phase.deadline);
        return;
      case "ready":
        phase.heartbeat.stop();
        this.router.onTransportLost(phase.run);
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Internal: send paths
  //
  // Two send paths exist because frames have different lifecycles:
  //   - Call frames carry a pending caller. A call made before "ready" (while
  //     connecting, or during reconnect backoff) waits for the next ready
  //     connection; finalize rejects every call still pending when a
  //     connection ends. The Outbox owns them and transmits through the
  //     `transmitFrame` gate below.
  //   - Hello / ping / bye are connection-scoped fire-and-forget. They
  //     make no sense across a connection boundary (a stale hello on a new
  //     socket would be a protocol error; a stale ping would corrupt the
  //     pong correlation). They are dropped if their socket cannot take them
  //     — the next reconnect emits fresh ones. Hello and ping go through
  //     `sendOn()` on their own connection's socket; bye through the
  //     `transmitFrame` gate, since only a ready connection has a session
  //     to end.
  // -------------------------------------------------------------------------

  // [LAW:effects-at-boundaries] The ready gate for calls and bye, which act on
  //   whichever connection is current. True iff it is ready and its socket
  //   took the frame.
  // [LAW:one-source-of-truth] The gate is the connection's phase, not the
  //   socket's readyState: the socket is OPEN between onOpen and onWelcome,
  //   but the server rejects any non-hello frame before its handshake ends
  //   (server.ts) and would close the connection with a protocol error.
  private transmitFrame(frame: string): boolean {
    const conn = this.connection;
    return conn?.phase.kind === "ready" && sendOn(conn.ws, frame);
  }

  // -------------------------------------------------------------------------
  // Internal: heartbeats
  //
  // [LAW:no-ambient-temporal-coupling] A heartbeat is connection-scoped: its
  // cadence is only known once the server's welcome limits arrive, and its
  // outstanding ping must not survive the socket it was sent on. So a fresh
  // Heartbeat is built per welcome, held by the ready phase, and stopped when
  // the connection is released — no probe state outlives its connection.
  // -------------------------------------------------------------------------
  private heartbeatFor(
    ws: BrowserWebSocketLike,
    limits: WelcomeLimits,
  ): Heartbeat<string> {
    // [LAW:one-type-per-behavior] The client's ping correlates its pong by id
    // (Token = string); ping() emits the frame and returns the id the matching
    // pong will carry, so the shell holds no ping-id state.
    // Cadence policy: the consumer's interval when given, else the server's
    // advertised one — both stamped at their borders (constructor, parseWelcome).
    return new Heartbeat<string>(
      {
        intervalMs: this.heartbeatIntervalMs ?? limits.heartbeatIntervalMs,
        timeoutMs: this.peerTimeoutMs.heartbeat,
      },
      {
        // A timer's callback is an entry point: a socket whose send or close
        // fires its events synchronously settles them inside this step.
        ping: () =>
          this.delivery.step(() => {
            const id = this.id();
            sendOn(ws, encodeClientFrame({ k: "ping", id }));
            return id;
          }),
        // No pong: the peer is gone. Release stops the heartbeat, so its
        // deadline only passes while its own connection is the current one.
        onTimeout: () =>
          this.delivery.step(() => this.peerTimedOut("heartbeat")),
      },
    );
  }

  // -------------------------------------------------------------------------
  // Internal: state + error emitters
  // -------------------------------------------------------------------------

  // [LAW:one-source-of-truth] Sole writer for currentConnectionState. Announces
  // the connection-state event and the reconnected event when transitioning
  // into ready for the second or later time.
  private setConnectionState(next: ConnectionState): void {
    if (sameConnectionState(this.currentConnectionState, next)) return;
    this.currentConnectionState = next;
    this.announce({ type: "connection-state", state: next });
    if (next.status === "ready") {
      // [LAW:one-source-of-truth] 'reconnected' fires on every transition into
      // ready AFTER the first such transition — not just from "reconnecting".
      // Manual close→connect cycles count as a reconnect.
      if (this.hasReachedReadyOnce) {
        this.announce({ type: "reconnected" });
      } else {
        this.hasReachedReadyOnce = true;
      }
    }
  }

  private announce(msg: EmitterMessage): void {
    this.delivery.post(this.emit, msg);
  }

  private emitError(err: BridgeError): void {
    this.lastError = err;
    this.delivery.post(this.notifyError, err);
    // Re-publish so a reconnecting state's lastError reflects the latest error.
    if (this.currentConnectionState.status === "reconnecting") {
      this.setConnectionState({
        status: "reconnecting",
        attempt: this.reconnect.currentAttempt,
        lastError: err,
      });
    }
  }
}

/** One message the socket delivered, decoded: a text frame, or the pane
 *  output a binary frame carries. */
type Inbound = ReceivedServerFrame | OutputMessage;

// [LAW:parse-dont-validate] The one decoder of what the socket delivers, for
//   both phases. Anything that is not a frame throws a BridgeError.
function decodeInbound(data: unknown): Inbound {
  if (typeof data === "string") return parseServerFrame(data);
  const buf =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : undefined;
  if (buf === undefined) {
    throw new BridgeError(
      "BRIDGE_PROTOCOL_ERROR",
      `unexpected frame type: ${Object.prototype.toString.call(data)}`,
    );
  }
  if (!isPaneOutputFrame(buf)) {
    throw new BridgeError(
      "BRIDGE_PROTOCOL_ERROR",
      "unknown binary frame magic",
    );
  }
  return decodePaneOutput(buf);
}

function outOfPhase(kind: string, when: string): BridgeError {
  return new BridgeError("BRIDGE_PROTOCOL_ERROR", `${kind} frame ${when}`);
}

/** One connection: its socket, the removal of the listeners the client added
 *  to it, and the phase it has reached. A connection's phase only moves
 *  forward, from its handshake to ready. */
interface Connection {
  readonly ws: BrowserWebSocketLike;
  readonly detach: () => void;
  phase: Phase;
  /** The fatal error the server sent before its welcome: its own account of
   *  the close that follows, under its code and uncut by the close reason's
   *  123-byte limit. */
  fatal: BridgeError | undefined;
}

/** The close codes the client sends: a normal closure, and two in the
 *  application range — a browser's close() accepts only 1000 and 3000–4999,
 *  so RFC 6455's 1002 (protocol error) is not the client's to send. */
type CloseCode =
  | 1000 // client close
  | 4000 // peer timeout: no welcome, or no pong, in time
  | 4002; // protocol error

/** The deadlines that wait on the peer; missing one closes with 4000. */
type PeerDeadline = "handshake" | "heartbeat";

type Phase = Handshake | Ready;

/** A connection still in its handshake, with that phase narrowed. */
interface Handshaking {
  readonly conn: Connection;
  readonly phase: Handshake;
}

/** Before the welcome: the server's limits are not known yet. */
interface Handshake {
  readonly kind: "handshake";
  /** Fails the connection if the welcome has not landed by then. */
  readonly deadline: ReturnType<typeof setTimeout>;
}

/** After the welcome: what the connection runs on until it ends. */
interface Ready {
  readonly kind: "ready";
  /** The stricter of the consumer's bound and the server's. */
  readonly requestTimeoutMs: DurationMs;
  readonly heartbeat: Heartbeat<string>;
  /** The runner this connection handed the router, retired with it. */
  readonly run: RunCommand;
  draining: boolean;
}

/** How one connection phase reads what the socket delivers: a handler for
 *  every frame kind and for pane output, and what a message that cannot be
 *  decoded does. Each is handed `Ctx`, what its phase reads. */
interface PhaseReader<Ctx> {
  readonly fault: (
    self: WebSocketTmuxClient,
    ctx: Ctx,
    err: BridgeError,
  ) => void;
  readonly output: (
    self: WebSocketTmuxClient,
    ctx: Ctx,
    msg: OutputMessage,
  ) => void;
  readonly frames: FrameHandlers<Ctx>;
}

type ServerFrameByKind = FrameByKind<ReceivedServerFrame>;

type FrameHandlers<Ctx> = {
  readonly [K in keyof ServerFrameByKind]: (
    self: WebSocketTmuxClient,
    ctx: Ctx,
    frame: ServerFrameByKind[K],
  ) => void;
};

// [LAW:types-are-the-program] The handler is looked up by the frame's own
//   kind, and generic over it, so the compiler pairs each handler with its
//   frame (a correlated union) and no cast does it.
function readFrame<Ctx, K extends keyof ServerFrameByKind>(
  frames: FrameHandlers<Ctx>,
  self: WebSocketTmuxClient,
  ctx: Ctx,
  frame: ServerFrameByKind[K] & { readonly k: K },
): void {
  const kind: K = frame.k;
  frames[kind](self, ctx, frame);
}

// [LAW:single-enforcer] The one way a frame reaches a socket. True iff the
//   socket took it: a socket that is not OPEN, or whose send throws, takes
//   nothing, and its connection's end surfaces through its close.
function sendOn(ws: BrowserWebSocketLike, frame: string): boolean {
  if (ws.readyState !== WEBSOCKET_OPEN) return false;
  try {
    ws.send(frame);
    return true;
  } catch {
    return false;
  }
}

const ignoreLateError = (): void => {
  // An 'error' from a socket the client has let go: its connection's end is
  // already announced, and nothing live hears it.
};

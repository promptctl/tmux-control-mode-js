// src/connectors/websocket/server.ts
// WebSocket bridge — server side.
//
// `createWebSocketBridge({createClient, ...hooks})` returns an object whose
// `handleConnection(ws, req)` method plugs an upgraded WebSocket into a
// TmuxClient and speaks the wire protocol defined in `./protocol.ts`.
//
// Library responsibilities:
//   - Run the `hello`/`welcome` handshake (auth + client setup gate).
//   - Route RPC calls from the browser into TmuxClient methods.
//   - Fan out TmuxClient events back to the browser (pane output as binary).
//   - Enforce request timeouts, max in-flight, rate limits, heartbeats.
//   - Call authenticate() and authorize() at the right moments — the hooks
//     are the only place policy lives; the library provides the seam.
//   - Translate TmuxClient failures into structured BridgeError payloads.
//   - Drain on shutdown: stop accepting new calls, let pending complete,
//     then close every live connection.
//   - Close the socket when the upstream TmuxClient closes (tmux died, its
//     transport failed, or it was disposed), so the browser learns of it the
//     way it learns any other disconnect instead of holding a `ready`
//     connection whose every call answers BRIDGE_CLOSED.
//
// What the bridge is NOT responsible for:
//   - Creating the WebSocket server. Consumers bring `ws` (or any impl) and
//     hand us the upgraded socket plus the HTTP request.
//   - Deciding who may connect — that's `authenticate()`.
//   - Deciding which commands are safe — that's `authorize()`.
//   - Closing the TmuxClient — by default the bridge does not close it, so
//     shared TmuxClients just work. Pass `disposeClient` to override.
//
// [LAW:one-source-of-truth] This file owns per-connection state. The
// dispatch table, the pending-call map, the rate-limit window, and the
// heartbeat timers live here and nowhere else.
// [LAW:single-enforcer] Connection owns the close decision and resource release.

import type { TmuxClient } from "../../client.js";
import type { ConnectionState as TmuxConnectionState } from "../../connection-state.js";
import type { EmitterMessage } from "../../emitter.js";
import type { BytesSink, ChunkPayload } from "../../pane-output.js";
import { readOutputFlow } from "../../topology-router.js";

import {
  BridgeError,
  toBridgeProtocolError,
  encodePaneOutput,
  encodeServerFrame,
  parseReceivedClientFrame,
  truncateCloseReason,
  type BridgeErrorCode,
  type CallFrame,
  type ReceivedCallFrame,
  type ReceivedClientFrame,
  type FrameByKind,
  type HelloFrame,
  type ResultErrFrame,
  type ResultFrame,
  type ServerFrame,
} from "./protocol.js";
import { thrownMessage } from "../errors.js";

import {
  mapRpcCode,
  parseRpcRequest,
  RpcError,
  type ParsedRpcRequest,
} from "../rpc.js";
import {
  type BridgeOutcome,
  dispatchBridgeRequest,
} from "../bridge-dispatch.js";
import {
  createBridgeConnection,
  type BridgeConnection,
  type Peer,
} from "../bridge-connection.js";
import {
  parseOutputWatermarks,
  type OutputWatermarks,
} from "../backpressure-ledger.js";
import { waitAtMost } from "../wait-at-most.js";

import type {
  Authenticate,
  AuthorizeRequest,
  AuthorizeResult,
  BridgeObservabilityEvent,
  RateLimitConfig,
  ServerWebSocketLike,
  SocketEnd,
  UpgradeRequest,
} from "./types.js";
import { WEBSOCKET_OPEN } from "./types.js";
import { RateLimiter, parseRateLimit, type RateLimit } from "./rate-limiter.js";
import { Heartbeat, type HeartbeatCadence } from "./heartbeat.js";
import {
  parseDurationMs,
  parseHeartbeatInterval,
  parsePositiveInt,
  type DurationMs,
  type PositiveInt,
} from "./limits.js";
import { CallPump, type CallTicket } from "./call-pump.js";
import { Handshake } from "./handshake.js";
import { OutputDrain } from "./output-drain.js";
import {
  GOING_AWAY,
  INTERNAL_ERROR,
  INVALID_PAYLOAD,
  NORMAL_CLOSURE,
  PROTOCOL_ERROR,
  REFUSED,
  type ServerCloseCode,
} from "./close-code.js";

// A text frame's payload and a close frame's reason are UTF-8 (RFC 6455
// §5.6, §5.5.1); `ws` hands both over as bytes.
const wsText = new TextDecoder();
const wsFrameText = new TextDecoder("utf-8", { fatal: true });

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULTS = Object.freeze({
  heartbeatIntervalMs: 30_000,
  heartbeatTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  helloTimeoutMs: 5_000,
  closeTimeoutMs: 5_000,
  drainMs: 10_000,
  maxInflight: 64,
}) satisfies Record<string, number>;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// [LAW:one-source-of-truth] Host hooks and socket adapters use the bridge's own types.
export { BridgeError, type BridgeErrorCode } from "../errors.js";
export type { ServerCloseCode } from "./close-code.js";
export type {
  Authenticate,
  AuthResult,
  AuthorizeRequest,
  AuthorizeResult,
  BridgeObservabilityEvent,
  RateLimitConfig,
  ServerWebSocketLike,
  SocketEnd,
  UpgradeRequest,
} from "./types.js";

export interface ConnectionContext<Identity = unknown> {
  readonly identity: Identity;
  readonly request?: UpgradeRequest;
}

/** `Identity` is the shape `authenticate()` attaches to a connection. */
export interface WebSocketBridgeOptions<Identity = unknown> {
  /** Pre-handshake auth: whether a connection may proceed, and as whom.
   *  An options object written inline in the `createWebSocketBridge` call
   *  may leave it out; the bridge then accepts every connection, with no
   *  identity. */
  readonly authenticate: Authenticate<Identity>;

  /**
   * Produce (or look up) the TmuxClient backing a new connection. The client
   * must be live: one that has already announced exit or closed is refused
   * at hello with BRIDGE_CLOSED, and when a client closes later (tmux died,
   * its transport failed, or it was disposed) every connection on it is
   * closed with BRIDGE_CLOSED. A shared client therefore has to be replaced
   * by the factory once its tmux is gone.
   *
   * A factory that cannot back the connection, and never will — the target
   * it names does not exist, or the identity may not reach it — throws
   * `new BridgeError("BRIDGE_REFUSED",
   * reason)`: the socket closes with 4403 and a `WebSocketTmuxClient` ends
   * `closed` / `refused` without retrying. So a factory that starts a tmux
   * client should await its readiness and throw `BRIDGE_REFUSED` for a
   * startup tmux refused (`can't find window: @3`). Any other throw is a
   * fault, closed `BRIDGE_INTERNAL` with 1011, which the client retries.
   */
  readonly createClient: (
    ctx: ConnectionContext<Identity>,
  ) => Promise<TmuxClient> | TmuxClient;

  /**
   * Dispose the TmuxClient after the connection closes. Default: no-op, so a
   * shared `TmuxClient` survives connection churn. Override when each
   * connection owns its own `TmuxClient`.
   */
  readonly disposeClient?: (
    client: TmuxClient,
    ctx: ConnectionContext<Identity>,
  ) => Promise<void> | void;

  /** Per-call authorization. Default: allow all. */
  readonly authorize?: (
    req: AuthorizeRequest<Identity>,
  ) => Promise<AuthorizeResult> | AuthorizeResult;

  /** Sliding-window rate limit per connection: `maxCalls` and `windowMs`
   *  each an integer >= 1, or `createWebSocketBridge` throws
   *  `BRIDGE_INVALID_ARG` naming `rateLimit.<field>` and the value.
   *  Default: unlimited. */
  readonly rateLimit?: RateLimitConfig;

  /** Ping period. A missed pong initiates a close. The close handshake has
   *  its own five-second deadline. Use `0` to turn off pings or an integer
   *  number of ms in [1, 2^31-1]. Default 30s. */
  readonly heartbeatIntervalMs?: number;
  /** How long after a ping its pong may arrive: an integer number of ms in
   *  [1, 2^31-1], or `createWebSocketBridge` throws `BRIDGE_INVALID_ARG`.
   *  Default 10s. */
  readonly heartbeatTimeoutMs?: number;
  /** How long a call may spend in authorization and execution before the
   *  bridge answers `BRIDGE_TIMEOUT`. An integer number of ms in [1, 2^31-1],
   *  or `createWebSocketBridge` throws `BRIDGE_INVALID_ARG`. Default 30s. */
  readonly requestTimeoutMs?: number;
  /** Calls a connection may have in flight at once: an integer >= 1, or
   *  `createWebSocketBridge` throws `BRIDGE_INVALID_ARG`. Default 64. */
  readonly maxInflight?: number;

  /**
   * Per-pane outstanding-byte threshold, met when any one peer connected to
   * the same TmuxClient has that many bytes outstanding, at which the bridge
   * issues
   * `setPaneAction(paneId, Pause)`. The threshold is also tripped by the
   * underlying `ws.bufferedAmount` exceeding it for connections whose OS
   * send buffer is filling up — without a per-call ack frame in protocol
   * v1, `bufferedAmount` is the only "in-flight bytes" signal the WS path
   * can read. Default: 1 MiB (see `DEFAULT_OUTPUT_HIGH_WATERMARK`).
   */
  readonly outputHighWatermark?: number;
  /**
   * Per-pane outstanding-byte threshold at which a paused pane is resumed.
   * Must be < `outputHighWatermark`. Also serves as the
   * `ws.bufferedAmount` threshold below which the bridge treats the OS
   * send buffer as drained (and clears that peer's outstanding accounting,
   * triggering resume). Default: 256 KiB.
   */
  readonly outputLowWatermark?: number;

  /** Observability hook fired for every notable event. */
  readonly onEvent?: (ev: BridgeObservabilityEvent<Identity>) => void;
}

export interface WebSocketBridge {
  /**
   * Take ownership of an upgraded WebSocket. The returned promise resolves
   * when the connection closes (normally or with a fatal error).
   */
  handleConnection(
    ws: ServerWebSocketLike,
    request?: UpgradeRequest,
  ): Promise<void>;

  /**
   * Begin graceful shutdown. Every live connection is told to drain;
   * new connections are rejected. Resolves once all connections close or
   * `drainMs` elapses (after which sockets are force-terminated). `drainMs`
   * is an integer number of ms in [1, 2^31-1], or the returned promise
   * rejects with `BRIDGE_INVALID_ARG` and the call changes nothing, whether it
   * is the first call or a later one.
   * Default 10s. The first call owns the drain: a later call settles with it,
   * and its `drainMs` does not move the deadline peers were told. A handshake
   * in flight when the drain starts is welcomed and told the same deadline.
   */
  shutdown(drainMs?: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** Every option but `authenticate`, which the bridge takes on its own: the
 *  caller's object, as passed, so a hook keeps its `this`. */
type ConnectionOptions<Identity> = Omit<
  WebSocketBridgeOptions<Identity>,
  "authenticate"
>;

/** A bridge without `authenticate`: every connection is accepted, with no
 *  identity. */
type UnauthenticatedBridgeOptions = ConnectionOptions<undefined> & {
  readonly authenticate?: undefined;
};

// [LAW:types-are-the-program] Two call shapes, one overload each: with
// `authenticate`, the identity it attaches is the one every other hook
// receives; without it, there is none.
//
// The generic overload must come first. TypeScript gives a zero-parameter
// `authenticate` its contextual type from whichever overload it tries first
// and keeps that type for the overloads after it. Tried first, the
// unauthenticated overload would type the hook's `ok: true` as `boolean`, and
// the generic overload would then refuse the hook.
/**
 * `Identity` is inferred from `authenticate`. An inline `authenticate` whose
 * `req` has no type annotation has to come before the hooks that read the
 * identity (`createClient`, `disposeClient`, `authorize`, `onEvent`):
 * TypeScript infers from such function properties in order, so a hook listed
 * earlier sees `unknown`. Otherwise, annotate `req` or name the type:
 * `createWebSocketBridge<User>({ … })`.
 */
export function createWebSocketBridge<Identity>(
  opts: WebSocketBridgeOptions<Identity>,
): WebSocketBridge;
export function createWebSocketBridge(
  opts: UnauthenticatedBridgeOptions,
): WebSocketBridge;
export function createWebSocketBridge<Identity>(
  opts: WebSocketBridgeOptions<Identity> | UnauthenticatedBridgeOptions,
): WebSocketBridge {
  return opts.authenticate === undefined
    ? startBridge(opts, acceptWithoutIdentity)
    : startBridge(opts, opts.authenticate.bind(opts));
}

const acceptWithoutIdentity: Authenticate<undefined> = () => ({
  ok: true,
  identity: undefined,
});

function startBridge<Identity>(
  opts: ConnectionOptions<Identity>,
  authenticate: Authenticate<Identity>,
): WebSocketBridge {
  const defaults = resolveDefaults(opts);
  const connections = new Set<Connection<Identity>>();
  // [LAW:one-source-of-truth] The drain in flight: recorded once, by the
  // first shutdown, and read by every later call and every welcome.
  let drain:
    | { readonly deadlineMs: number; readonly settled: Promise<void> }
    | undefined;
  const drainDeadlineMs = (): number | undefined => drain?.deadlineMs;

  async function handleConnection(
    ws: ServerWebSocketLike,
    request?: UpgradeRequest,
  ): Promise<void> {
    // A refused socket also enters the bounded connection lifetime.
    const conn = new Connection(
      ws,
      request,
      opts,
      authenticate,
      defaults,
      drainDeadlineMs,
    );
    connections.add(conn);
    try {
      await conn.run();
    } finally {
      connections.delete(conn);
    }
  }

  // [LAW:parse-dont-validate] The drain bound is parsed before any peer is
  // told anything, so a value no timer honors rejects the returned promise —
  // the one failure channel the signature declares — and no connection is
  // left holding a deadline in the past.
  // [LAW:no-ambient-temporal-coupling] Parse, record, emit, tell: the drain is
  // recorded before anything a call reaches synchronously (an onEvent hook, a
  // socket's send) can call shutdown again, so a later call always joins it
  // and the deadline peers were told is the one the bridge enforces. Telling
  // a draining peer again is a no-op, so every call tells them all.
  async function shutdown(drainMs: number = DEFAULTS.drainMs): Promise<void> {
    const bound = parseDurationMs("drainMs", drainMs);
    const joined = drain !== undefined;
    drain ??= { deadlineMs: Date.now() + bound, settled: settleWithin(bound) };
    // [LAW:nothing-unseen] A joined call's bound is set aside; the event says
    // so, beside the deadline that holds.
    emitObservability(opts, {
      kind: "shutdown-requested",
      drainMs: bound,
      deadlineMs: drain.deadlineMs,
      joined,
    });
    for (const conn of connections) conn.beginDrain(drain.deadlineMs);
    return drain.settled;
  }

  async function settleWithin(bound: number): Promise<void> {
    await waitAtMost(allClosed(connections), bound);
    for (const conn of connections) conn.terminate();
  }

  return { handleConnection, shutdown };
}

function createSocketBridge<Identity>(
  client: TmuxClient,
  opts: ConnectionOptions<Identity>,
  identity: Identity,
  defaults: ResolvedDefaults,
): BridgeConnection<false> {
  return createBridgeConnection(
    {
      client,
      forwardsLifecycle: false,
      // [LAW:effects-at-boundaries] Pane actions can reflect the demands of
      // several peers, so their reports carry no socket identity.
      reportResumeFailure: ({ paneId, error }) =>
        emitObservability(opts, {
          kind: "pane-resume-failed",
          identity: undefined,
          paneId,
          code: error.code,
          message: error.message,
        }),
      reportCoverageReleaseFailure: (error) =>
        emitObservability(opts, {
          kind: "cross-session-layout-release-failed",
          identity,
          code: error.code,
          message: error.message,
        }),
      reportResourceError: (error) =>
        emitObservability(opts, {
          kind: "resource-error",
          identity: undefined,
          code: error.code,
          message: error.message,
        }),
    },
    defaults.watermarks,
  );
}

// [LAW:types-are-the-program] Only serving phases carry a usable peer. A
// close decision retains its cause until the socket end arrives.
interface ServingPeer<Identity> {
  readonly client: TmuxClient;
  readonly ctx: ConnectionContext<Identity>;
  readonly bridge: BridgeConnection<false>;
  readonly peer: Peer;
  readonly extendedOutput?: true;
}

type RunningState<Identity> = ServingPeer<Identity> &
  ({ readonly kind: "running" } | { readonly kind: "draining" });

type CloseCause =
  | { readonly error: BridgeError }
  | { readonly reason: string }
  | undefined;

type ConnectionState<Identity> =
  | { readonly kind: "pending-hello" }
  | { readonly kind: "handshaking" }
  | RunningState<Identity>
  | { readonly kind: "closing"; readonly cause: CloseCause }
  | {
      readonly kind: "ending";
      readonly cause: CloseCause;
      readonly socketEnd: SocketEnd;
      readonly force: boolean;
    }
  | { readonly kind: "closed" };

type SocketOperation = Extract<
  BridgeObservabilityEvent,
  { kind: "socket-operation-failed" }
>["operation"];

interface ResolvedDefaults {
  readonly heartbeat: HeartbeatCadence;
  readonly requestTimeoutMs: DurationMs;
  readonly helloTimeoutMs: DurationMs;
  readonly maxInflight: PositiveInt;
  readonly rateLimit: RateLimit | undefined;
  readonly watermarks: OutputWatermarks;
}

// [LAW:parse-dont-validate] The consumer's timing and capacity options cross
// the border once, here, at bridge construction: a timeout no reply could ever
// meet, or a cap no call could ever fit under, fails with the option's name
// and value instead of as a verdict against every peer. The results are in
// the shapes Heartbeat, CallPump, Handshake and RateLimiter take, so no caller
// re-packs them and none checks again.
function resolveDefaults<Identity>(
  opts: ConnectionOptions<Identity>,
): ResolvedDefaults {
  return {
    heartbeat: {
      intervalMs: parseHeartbeatInterval(
        "heartbeatIntervalMs",
        opts.heartbeatIntervalMs === undefined
          ? DEFAULTS.heartbeatIntervalMs
          : opts.heartbeatIntervalMs,
      ),
      timeoutMs: parseDurationMs(
        "heartbeatTimeoutMs",
        opts.heartbeatTimeoutMs === undefined
          ? DEFAULTS.heartbeatTimeoutMs
          : opts.heartbeatTimeoutMs,
      ),
    },
    requestTimeoutMs: parseDurationMs(
      "requestTimeoutMs",
      opts.requestTimeoutMs === undefined
        ? DEFAULTS.requestTimeoutMs
        : opts.requestTimeoutMs,
    ),
    helloTimeoutMs: parseDurationMs("helloTimeoutMs", DEFAULTS.helloTimeoutMs),
    maxInflight: parsePositiveInt(
      "maxInflight",
      opts.maxInflight === undefined ? DEFAULTS.maxInflight : opts.maxInflight,
    ),
    rateLimit: parseRateLimit(opts.rateLimit),
    watermarks: parseOutputWatermarks(opts),
  };
}

function admissionKey(frame: CallFrame): string | undefined {
  switch (frame.method) {
    case "subscribeRaw":
    case "unsubscribe":
      return typeof frame.args[0] === "string"
        ? `subscription:${frame.args[0]}`
        : undefined;
    case "setPaneAction":
    case "requestReport":
      return typeof frame.args[0] === "number"
        ? `pane:%${frame.args[0]}`
        : undefined;
    case "sendKeys":
      return typeof frame.args[0] === "string"
        ? `pane:${frame.args[0]}`
        : undefined;
    case "setFlags":
    case "clearFlags":
      return "flags";
    case "enableCrossSessionLayoutChange":
    case "disableCrossSessionLayoutChange":
      return "cross-session-layout";
    case "setSize":
    case "setWindowSize":
    case "clearWindowSize":
    case "sizeClaim":
      return "size";
  }
  return undefined;
}

function callErrorFrame(
  id: string,
  code: BridgeErrorCode,
  message: string,
): ResultErrFrame {
  return { k: "result", id, ok: false, error: { code, message } };
}

// [LAW:decomposition] The shared dispatcher classifies outcomes. The
// WebSocket connector translates them into result frames.
function callResultFrame(id: string, outcome: BridgeOutcome): ResultFrame {
  switch (outcome.kind) {
    case "ok":
      return { k: "result", id, ok: true, response: outcome.response };
    case "tmux-error":
      return { k: "result", id, ok: false, tmuxError: outcome.response };
    case "bridge-error":
      return callErrorFrame(id, outcome.error.code, outcome.error.message);
  }
}

class Connection<Identity> {
  private state: ConnectionState<Identity> = { kind: "pending-hello" };
  private identity: Identity | undefined;
  private readonly servingReleases: (() => void)[] = [];
  private readonly socketReleases: (() => void)[] = [];
  private holdingResources = false;
  private readonly rateLimiter: RateLimiter;
  private readonly heartbeat: Heartbeat<string>;
  private readonly outputDrain: OutputDrain;

  private readonly callPump: CallPump;
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly handshake: Handshake<Identity>;

  private closed!: () => void;
  readonly whenClosed: Promise<void> = new Promise<void>((resolve) => {
    this.closed = resolve;
  });

  constructor(
    private readonly ws: ServerWebSocketLike,
    private readonly request: UpgradeRequest | undefined,
    private readonly opts: ConnectionOptions<Identity>,
    authenticate: Authenticate<Identity>,
    private readonly defaults: ResolvedDefaults,
    // The bridge's drain deadline, read at the welcome. [LAW:one-source-of-truth]
    private readonly drainDeadlineMs: () => number | undefined,
  ) {
    this.rateLimiter = new RateLimiter(defaults.rateLimit);

    let pingSequence = 0;
    this.heartbeat = new Heartbeat(defaults.heartbeat, {
      nextToken: () => String(++pingSequence),
      ping: (token, reportFailure) => {
        if (!this.socketIsOpen() || this.hasDeparted()) return;
        this.ws.ping(token, undefined, (err) => {
          if (err !== undefined && err !== null) reportFailure(err);
        });
      },
      onPingError: (err) =>
        this.reportSocketFailure("ping", thrownMessage(err)),
      onTimeout: () =>
        this.sendFatalAndClose(
          "BRIDGE_CLOSED",
          `heartbeat timeout after ${defaults.heartbeat.timeoutMs}ms`,
        ),
    });
    this.outputDrain = new OutputDrain(defaults.watermarks.low, {
      readBufferedAmount: () => this.readBufferedAmount(),
      onDrain: () => {
        const peer = this.servingPeer();
        peer?.bridge.clearPeerOutstanding(peer.peer);
      },
      onError: (err) => this.failSocket("read-buffer", err),
    });

    this.callPump = new CallPump(
      defaults.maxInflight,
      defaults.requestTimeoutMs,
      (ticket) => {
        this.replyCall(
          callErrorFrame(
            ticket.id,
            "BRIDGE_TIMEOUT",
            `request timed out after ${defaults.requestTimeoutMs}ms`,
          ),
          ticket.startedAt,
        );
      },
    );

    this.handshake = new Handshake(
      defaults.helloTimeoutMs,
      request,
      authenticate,
    );
  }

  run(): Promise<void> {
    this.handshake.arm(() => {
      const waitingForHello = this.state.kind === "pending-hello";
      this.sendFatalAndClose(
        waitingForHello ? "BRIDGE_PROTOCOL_ERROR" : "BRIDGE_TIMEOUT",
        `no ${waitingForHello ? "hello" : "welcome"} frame within ${this.defaults.helloTimeoutMs}ms`,
      );
    });
    this.retain(this.servingReleases, () => this.handshake.clear());
    try {
      this.holdResources(() => this.installWsListeners());
    } catch (err) {
      this.failSocket("listen", err);
    }
    return this.whenClosed;
  }

  private installWsListeners(): void {
    // An on-only adapter can keep these callbacks after the socket ends.
    // Clearing their target releases the connection and leaves 'error' safe.
    const listener: { owner: Connection<Identity> | undefined } = {
      owner: this,
    };
    this.retain(this.socketReleases, () => {
      listener.owner = undefined;
    });
    this.ws.on("error", (err) => listener.owner?.failSocket(undefined, err));
    if (this.hasDeparted()) return;
    this.ws.on("close", (code, reason) => {
      const owner = listener.owner;
      if (owner === undefined) return;
      let text: string;
      try {
        text = typeof reason === "string" ? reason : wsText.decode(reason);
      } catch (err) {
        owner.failSocket(undefined, err);
        return;
      }
      owner.endSocket({ kind: "close-event", code, reason: text });
    });
    if (this.hasDeparted()) return;
    if (this.drainDeadlineMs() !== undefined) {
      this.sendFatalAndClose(
        "BRIDGE_CLOSED",
        "bridge is shutting down",
        GOING_AWAY,
      );
      return;
    }
    try {
      this.readBufferedAmount();
    } catch (err) {
      const message = thrownMessage(err);
      this.sendFatalAndClose(
        "BRIDGE_INVALID_ARG",
        message,
        INTERNAL_ERROR,
        () => this.reportSocketFailure("read-buffer", message),
      );
      return;
    }
    if (!this.socketIsOpen() || this.hasDeparted()) {
      if (!this.hasDeparted()) {
        this.failSocket(
          "read-state",
          new Error("upgraded WebSocket is not open"),
        );
      }
      return;
    }
    this.ws.on("pong", (data) => {
      if (typeof data === "string" || data instanceof Uint8Array) {
        listener.owner?.heartbeat.onPong(
          typeof data === "string" ? data : wsText.decode(data),
        );
      }
    });
    if (this.hasDeparted()) return;
    this.ws.on("message", (data, isBinary) =>
      listener.owner?.onMessage(data, isBinary),
    );
  }

  private onMessage(data: unknown, isBinary: boolean): void {
    if (this.isTearingDown() || this.handshake.expireIfDue()) return;
    if (isBinary) {
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        "binary frames are not accepted from the client in protocol v1",
      );
      return;
    }
    if (typeof data === "string") {
      this.onFrame(data);
      return;
    }
    if (!(data instanceof Uint8Array)) {
      let shape: string = typeof data;
      try {
        shape = Object.prototype.toString.call(data);
      } catch {
        // A custom Symbol.toStringTag cannot prevent reporting the bad frame.
      }
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        `a text frame's payload must be a string or bytes, got ${shape}`,
      );
      return;
    }
    let text: string;
    try {
      text = wsFrameText.decode(data);
    } catch {
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        "a text frame's payload must be valid UTF-8",
        INVALID_PAYLOAD,
      );
      return;
    }
    this.onFrame(text);
  }

  private onFrame(raw: string): void {
    let frame: ReceivedClientFrame;
    try {
      frame = parseReceivedClientFrame(raw);
    } catch (err) {
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        toBridgeProtocolError(err).message,
      );
      return;
    }
    if (
      frame.k !== "hello" &&
      (this.state.kind === "pending-hello" || this.state.kind === "handshaking")
    ) {
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        `received '${frame.k}' before hello`,
      );
      return;
    }
    readClientFrame(this, frame);
  }

  routeCall(frame: ReceivedCallFrame): void {
    const state = this.servingPeer();
    if (state === undefined) return;
    void this.onCall(frame, state).catch((err: unknown) => {
      this.sendFatalAndClose(
        "BRIDGE_INTERNAL",
        `call failed: ${thrownMessage(err)}`,
      );
    });
  }

  replyPong(id: string): void {
    this.sendFrame({ k: "pong", id });
  }

  closeBye(): void {
    this.closeWith({ reason: "bye" }, NORMAL_CLOSURE, "bye");
  }

  // -------------------------------------------------------------------------
  // Hello / welcome
  // -------------------------------------------------------------------------

  private servingPeer(): RunningState<Identity> | undefined {
    const state = this.state;
    return state.kind === "running" || state.kind === "draining"
      ? state
      : undefined;
  }

  private hasDeparted(): boolean {
    return (
      this.state.kind === "closing" ||
      this.state.kind === "ending" ||
      this.state.kind === "closed"
    );
  }

  private isTearingDown(): boolean {
    if (this.hasDeparted()) return true;
    const open = this.socketIsOpen();
    return !open || this.hasDeparted();
  }

  private failHandshake(
    code: BridgeErrorCode,
    message: string,
    wsCode = INTERNAL_ERROR,
  ): void {
    this.handshake.expireIfDue();
    if (this.sendFatalAndClose(code, message, wsCode)) return;
    this.emit({
      kind: "handshake-failure-unreported",
      identity: this.identity,
      code,
      message,
    });
  }

  onHello(frame: HelloFrame): void {
    if (this.handshake.expireIfDue()) return;
    if (this.state.kind !== "pending-hello") {
      this.sendFatalAndClose("BRIDGE_PROTOCOL_ERROR", "duplicate hello frame");
      return;
    }
    this.state = { kind: "handshaking" };
    void this.completeHandshake(frame).catch((err: unknown) => {
      this.failHandshake(
        "BRIDGE_INTERNAL",
        `handshake failed: ${thrownMessage(err)}`,
      );
    });
  }

  private canContinueHandshake(): boolean {
    return !this.isTearingDown() && !this.handshake.expireIfDue();
  }

  private async completeHandshake({
    extendedOutput,
  }: HelloFrame): Promise<void> {
    const auth = await this.handshake.authenticate();
    if (!auth.ok) {
      this.failHandshake(auth.errorCode, auth.reason, auth.closeCode);
      return;
    }
    if (!this.canContinueHandshake()) return;
    const ctx: ConnectionContext<Identity> = {
      identity: auth.identity,
      request: this.request,
    };
    this.identity = ctx.identity;

    let client: TmuxClient;
    try {
      const createClient = this.opts.createClient;
      if (!this.canContinueHandshake()) return;
      client = await createClient.call(this.opts, ctx);
      if (typeof client !== "object" || client === null) {
        throw new Error("expected a TmuxClient");
      }
    } catch (err) {
      const refused =
        err instanceof BridgeError && err.code === "BRIDGE_REFUSED";
      this.failHandshake(
        refused ? "BRIDGE_REFUSED" : "BRIDGE_INTERNAL",
        `createClient failed: ${thrownMessage(err)}`,
        refused ? REFUSED : INTERNAL_ERROR,
      );
      return;
    }
    const clientReleases = [() => this.disposeClientSafely(client, ctx)];
    const releaseClient = (): void => this.releaseStack(clientReleases);
    this.retain(this.servingReleases, releaseClient);
    if (!this.canContinueHandshake()) return;

    const next = this.holdResources(() =>
      this.preparePeer(client, ctx, extendedOutput, clientReleases),
    );
    if (next === undefined || !this.canContinueHandshake()) return;

    // [LAW:one-source-of-truth] A late peer starts with the router's current
    // output coverage; future transitions arrive on its event stream.
    const outputFlow = client[readOutputFlow]();
    if (!this.canContinueHandshake()) return;
    const remoteAddress = this.request?.remoteAddress;
    if (!this.canContinueHandshake()) return;

    const welcome = encodeServerFrame({
      k: "welcome",
      limits: {
        requestTimeoutMs: this.defaults.requestTimeoutMs,
        heartbeatIntervalMs: this.defaults.heartbeat.intervalMs,
        maxInflight: this.defaults.maxInflight,
      },
      ...(outputFlow && { outputFlow }),
    });
    if (!this.canContinueHandshake()) return;

    // Setup can reenter tmux delivery and observe %exit before the
    // transport closes. Read startup after setup and before promotion.
    const startup = client.startupState;
    if (!this.canContinueHandshake()) return;
    if (startup.status === "ended") {
      this.sendFatalAndClose(
        "BRIDGE_CLOSED",
        startup.reason ?? "upstream tmux connection ended",
      );
      return;
    }
    // From admission onward, the upstream watch survives a bridge-initiated
    // departure until the actual socket end. Unadmitted clients release early.
    this.servingReleases.splice(this.servingReleases.indexOf(releaseClient), 1);
    this.retain(this.socketReleases, releaseClient);
    // A transport can deliver welcome and a client's first call synchronously.
    const deadlineMs = this.drainDeadlineMs();
    this.state =
      deadlineMs === undefined ? next : { ...next, kind: "draining" };
    this.retain(this.servingReleases, () => this.heartbeat.stop());
    this.retain(this.servingReleases, () => this.outputDrain.stop());
    const welcomed = this.wsSend(welcome, { completingHandshake: true });
    if (!welcomed || this.hasDeparted() || this.handshake.expireIfDue()) return;
    this.handshake.clear();
    this.heartbeat.start();
    this.emit({
      kind: "connection-opened",
      identity: this.identity,
      remoteAddress,
    });

    // A handshake already in flight joins the server's existing drain.
    if (deadlineMs !== undefined) this.sendFrame({ k: "draining", deadlineMs });
  }

  private preparePeer(
    client: TmuxClient,
    ctx: ConnectionContext<Identity>,
    extendedOutput: true | undefined,
    clientReleases: (() => void)[],
  ): RunningState<Identity> | undefined {
    const listener: { owner: Connection<Identity> | undefined } = {
      owner: this,
    };
    const onAnyEvent = (msg: EmitterMessage): void =>
      listener.owner?.onUpstreamEvent(msg);
    clientReleases.push(() => {
      listener.owner = undefined;
      return client.off("*", onAnyEvent);
    });
    client.on("*", onAnyEvent);
    if (!this.canContinueHandshake()) return undefined;

    // Read after installing the listener, so earlier closures and later
    // closures both reach the connection's upstream reporting path.
    const upstream = client.connectionState;
    if (upstream.status === "closed") {
      this.handshake.expireIfDue();
      this.closeForUpstream(upstream);
      return undefined;
    }
    if (!this.canContinueHandshake()) return undefined;
    const bridge = createSocketBridge(
      client,
      this.opts,
      ctx.identity,
      this.defaults,
    );
    this.retain(this.servingReleases, () => bridge.dispose());
    if (!this.canContinueHandshake()) return undefined;
    const peer = bridge.registerPeer();
    if (!this.canContinueHandshake()) return undefined;

    const sink: { owner: Connection<Identity> | undefined } = { owner: this };
    const byteForwarder: BytesSink = {
      write: (msg) => sink.owner?.onByteOutput(msg),
      end() {
        /* stateless sink */
      },
    };
    let detach: (() => void) | undefined;
    this.retain(this.servingReleases, () => {
      sink.owner = undefined;
      return detach?.();
    });
    detach = client.attachBytesSink(byteForwarder);
    if (typeof detach !== "function") {
      detach = undefined;
      throw new Error("expected a byte sink disposer");
    }
    return { kind: "running", client, ctx, bridge, peer, extendedOutput };
  }

  // -------------------------------------------------------------------------
  // Call dispatch
  // -------------------------------------------------------------------------
  private async onCall(
    frame: ReceivedCallFrame,
    state: RunningState<Identity>,
  ): Promise<void> {
    // A duplicate would make even a refusal ambiguous. Test it before
    // draining, capacity, rate or argument rejection can produce a reply.
    if (this.callPump.has(frame.id)) {
      this.sendFatalAndClose(
        "BRIDGE_PROTOCOL_ERROR",
        `duplicate in-flight call id ${JSON.stringify(frame.id)}`,
      );
      return;
    }

    const startedAt = performance.now();
    if (this.drainDeadlineMs() !== undefined) {
      this.replyCall(
        callErrorFrame(frame.id, "BRIDGE_CLOSED", "bridge is draining"),
        startedAt,
      );
      return;
    }
    if (frame.args === undefined) {
      this.replyCall(
        callErrorFrame(
          frame.id,
          "BRIDGE_INVALID_ARG",
          "call.args must be an array",
        ),
        startedAt,
      );
      return;
    }

    const admission = this.callPump.admit(frame.id, () =>
      this.rateLimiter.check(),
    );
    if (admission.kind === "capacity") {
      this.replyCall(
        callErrorFrame(
          frame.id,
          "BRIDGE_INFLIGHT_LIMIT",
          `max in-flight exceeded (${this.defaults.maxInflight})`,
        ),
        startedAt,
      );
      return;
    }
    if (admission.kind === "rate") {
      this.replyCall(
        callErrorFrame(
          frame.id,
          "BRIDGE_RATE_LIMITED",
          `rate limit exceeded${this.rateLimiter.describe()}`,
        ),
        startedAt,
      );
      return;
    }

    const { ticket } = admission;
    // Defer the hook until this call's turn is installed so a reentrant
    // frame sees both its ticket and its place in the resource's order.
    const approval = Promise.race([
      Promise.resolve()
        .then(() => this.safeAuthorize(ticket, frame, state.ctx.identity))
        .catch(
          (err: unknown) =>
            new BridgeError(
              "BRIDGE_INTERNAL",
              `authorize failed: ${thrownMessage(err)}`,
            ),
        ),
      ticket.ended,
    ]);
    const start = async () => {
      const decision = await approval;
      if (decision === undefined || !this.callIsActive(ticket)) return;
      if (decision instanceof BridgeError) {
        this.replyCall(
          callErrorFrame(frame.id, decision.code, decision.toPayload().message),
          ticket.startedAt,
          ticket,
        );
        return;
      }
      this.emit({
        kind: "call",
        identity: this.identity,
        id: frame.id,
        method: frame.method,
        allowed: decision.allow,
        denyReason: decision.allow ? undefined : decision.reason,
      });
      if (!this.callIsActive(ticket)) return;
      if (!decision.allow) {
        this.replyCall(
          callErrorFrame(frame.id, "BRIDGE_COMMAND_DENIED", decision.reason),
          ticket.startedAt,
          ticket,
        );
        return;
      }

      let req: ParsedRpcRequest;
      try {
        req = parseRpcRequest({
          method: frame.method,
          args: decision.args ?? frame.args,
        });
      } catch (err: unknown) {
        if (!(err instanceof RpcError)) throw err;
        this.replyCall(
          callErrorFrame(frame.id, mapRpcCode(err.code), err.message),
          ticket.startedAt,
          ticket,
        );
        return;
      }

      // Validation may touch values supplied by the host's authorization
      // hook. Recheck ownership before entering either dispatch surface.
      if (!this.callIsActive(ticket)) return;
      return {
        outcome: dispatchBridgeRequest(
          state.bridge,
          state.client,
          state.peer,
          req,
        ),
      };
    };

    // [LAW:no-ambient-temporal-coupling] Calls for the same resource start
    // in admission order, even when their authorization hooks settle out
    // of order. The next call can start once this one hands off to dispatch.
    try {
      const key = admissionKey(frame);
      const prior = key === undefined ? undefined : this.admissions.get(key);
      const work = prior === undefined ? start() : prior.then(start);
      if (key !== undefined) {
        const turn = work.then(
          () => undefined,
          () => undefined,
        );
        this.admissions.set(key, turn);
        void turn.then(() => {
          if (this.admissions.get(key) === turn) this.admissions.delete(key);
        });
      }
      const dispatched = await work;
      if (dispatched === undefined) return;
      const outcome = await Promise.race([dispatched.outcome, ticket.ended]);
      if (outcome !== undefined && this.callIsActive(ticket)) {
        this.replyCall(
          callResultFrame(frame.id, outcome),
          ticket.startedAt,
          ticket,
        );
      }
    } catch (err: unknown) {
      this.replyCall(
        callErrorFrame(frame.id, "BRIDGE_INTERNAL", thrownMessage(err)),
        ticket.startedAt,
        ticket,
      );
    }
  }

  private callIsActive(ticket: CallTicket): boolean {
    return !this.isTearingDown() && this.callPump.isActive(ticket);
  }

  private replyCall(
    frame: ResultFrame,
    startedAt: number,
    ticket?: CallTicket,
  ): void {
    if (ticket !== undefined && !this.callIsActive(ticket)) return;

    let encoded: string;
    try {
      encoded = encodeServerFrame(frame);
    } catch (err: unknown) {
      frame = callErrorFrame(
        frame.id,
        "BRIDGE_INTERNAL",
        `could not encode result: ${thrownMessage(err)}`,
      );
      encoded = encodeServerFrame(frame);
    }

    // Serialization can run host code. Claim the terminal result only after
    // encoding, and before the transport or an observer can reenter.
    if (this.isTearingDown()) {
      if (ticket === undefined) this.reportCallResult(frame, startedAt, false);
      return;
    }
    if (ticket !== undefined && !this.callPump.complete(ticket)) return;
    const sent = this.wsSend(encoded);
    this.reportCallResult(frame, startedAt, sent);
  }

  private reportCallResult(
    frame: ResultFrame,
    startedAt: number,
    sent: boolean,
  ): void {
    const detail = frame.ok
      ? {}
      : "error" in frame
        ? { code: frame.error.code, message: frame.error.message }
        : { code: "TMUX_ERROR" };
    this.emit({
      kind: "result",
      identity: this.identity,
      id: frame.id,
      ok: frame.ok,
      ...detail,
      sent,
      durationMs: performance.now() - startedAt,
    });
  }

  private retireCalls(reason: string): void {
    this.admissions.clear();
    // [LAW:single-enforcer] Retire every ticket before invoking observers
    // during departure. The connection close settles the remote calls.
    for (const ticket of this.callPump.drain()) {
      this.reportCallResult(
        callErrorFrame(ticket.id, "BRIDGE_CLOSED", reason),
        ticket.startedAt,
        false,
      );
    }
  }

  private async safeAuthorize(
    ticket: CallTicket,
    frame: CallFrame,
    identity: Identity,
  ): Promise<AuthorizeResult | undefined> {
    if (!this.callIsActive(ticket)) return;
    const hook = this.opts.authorize;
    if (hook === undefined) return { allow: true };
    if (!this.callIsActive(ticket)) return;
    const req: AuthorizeRequest<Identity> = {
      identity,
      method: frame.method,
      args: frame.args,
    };
    const result: unknown = await hook.call(this.opts, req);
    if (!this.callIsActive(ticket)) return;

    // [LAW:parse-dont-validate] Snapshot the host's decision at its boundary.
    // Missing or malformed decisions are host failures, with no dispatch.
    if (
      typeof result === "object" &&
      result !== null &&
      !Array.isArray(result)
    ) {
      const decision = result as {
        allow?: unknown;
        args?: unknown;
        reason?: unknown;
      };
      const allow = decision.allow;
      if (!this.callIsActive(ticket)) return;
      if (allow === true) {
        const args = decision.args;
        if (args === undefined) return { allow };
        if (Array.isArray(args)) return { allow, args };
      }
      if (allow === false) {
        const reason = decision.reason;
        if (typeof reason === "string") return { allow, reason };
      }
    }
    throw new Error("authorize returned an invalid decision");
  }

  // -------------------------------------------------------------------------
  // Event fan-out
  // -------------------------------------------------------------------------
  private onUpstreamEvent(msg: EmitterMessage): void {
    if (msg.type === "connection-state" && msg.state.status === "closed") {
      this.closeForUpstream(msg.state);
      return;
    }
    const state = this.servingPeer();
    if (state === undefined) return;
    const route = state.bridge.routeEvent(msg);
    if (!state.bridge.deliversTo(state.peer, route)) return;
    this.sendEvent(msg.type, () =>
      encodeServerFrame({ k: "event", msg: route.msg }),
    );
  }

  private closeForUpstream(
    state: Extract<TmuxConnectionState, { status: "closed" }>,
  ): void {
    const diagnostic =
      state.reason === "refused" ? state.error.message : state.detail;
    this.sendFatalAndClose(
      "BRIDGE_CLOSED",
      `upstream tmux connection closed (${state.reason})` +
        (diagnostic === undefined ? "" : `: ${diagnostic}`),
      INTERNAL_ERROR,
      () =>
        this.emit({
          kind: "upstream-closed",
          identity: this.identity,
          reason: state.reason,
        }),
    );
  }

  private onByteOutput(msg: ChunkPayload): void {
    const state = this.servingPeer();
    this.sendEvent(
      "output",
      () =>
        encodePaneOutput(
          msg.age === undefined || state?.extendedOutput
            ? msg
            : { paneId: msg.paneId, data: msg.data },
        ),
      () => {
        if (state === undefined || this.servingPeer()?.peer !== state.peer)
          return;
        if (msg.data.byteLength === 0) return;
        this.outputDrain.account();
        state.bridge.accountOutput(state.peer, msg.paneId, msg.data.byteLength);
      },
    );
  }

  private sendEvent(
    type: string,
    encode: () => string | Uint8Array,
    account?: () => void,
  ): void {
    const report = (
      kind: "event-out-failed" | "event-out-skipped",
      message: string,
    ): void => this.emit({ kind, identity: this.identity, type, message });
    if (this.servingPeer() === undefined) {
      report("event-out-skipped", "connection is not serving events");
      return;
    }
    let payload: string | Uint8Array;
    try {
      payload = encode();
    } catch (err) {
      report("event-out-failed", thrownMessage(err));
      return;
    }
    let failed = false;
    if (
      !this.wsSend(payload, {
        account,
        notifyFailure: (message) => {
          failed = true;
          report("event-out-failed", message);
        },
      })
    ) {
      if (!failed) report("event-out-skipped", "socket cannot send");
      return;
    }
    this.emit({
      kind: "event-out",
      identity: this.identity,
      type,
      bytes: payload.length,
    });
  }

  private readBufferedAmount(): number {
    const buffered = this.ws.bufferedAmount;
    if (!Number.isFinite(buffered) || buffered < 0) {
      throw new BridgeError(
        "BRIDGE_INVALID_ARG",
        "WebSocket bufferedAmount must be a finite, non-negative number",
      );
    }
    return buffered;
  }

  private socketIsOpen(): boolean {
    try {
      return this.ws.readyState === WEBSOCKET_OPEN;
    } catch (err) {
      this.failSocket("read-state", err);
      return false;
    }
  }

  // [LAW:single-enforcer] Every write samples the transport's flow signal.
  // A fatal can send while closing; normal work can send only while serving.
  private wsSend(
    payload: string | Uint8Array,
    options?: {
      readonly closing?: Extract<
        ConnectionState<Identity>,
        { kind: "closing" }
      >;
      readonly account?: () => void;
      readonly notifyFailure?: (message: string) => void;
      readonly completingHandshake?: true;
    },
  ): boolean {
    const canSend = (): boolean =>
      options?.closing === undefined
        ? this.servingPeer() !== undefined
        : this.state === options.closing;
    if (!canSend() || !this.socketIsOpen() || !canSend()) return false;
    if (options?.completingHandshake && this.handshake.expireIfDue())
      return false;
    let failed = false;
    const failure = (err: unknown): void => {
      if (failed) return;
      failed = true;
      const message = thrownMessage(err);
      if (options?.closing !== undefined) {
        this.reportSocketFailure("send", message);
        return;
      }
      this.failSocket("send", err, () => options?.notifyFailure?.(message));
    };
    try {
      this.ws.send(payload, (err) => {
        if (err !== undefined && err !== null) failure(err);
      });
      if (failed) return false;
      if (this.servingPeer() !== undefined) {
        options?.account?.();
        this.outputDrain.sample();
      }
      return true;
    } catch (err) {
      failure(err);
      return false;
    }
  }

  beginDrain(deadlineMs: number): void {
    if (this.state.kind !== "running") return;
    this.state = { ...this.state, kind: "draining" };
    this.sendFrame({ k: "draining", deadlineMs });
  }

  terminate(): void {
    this.endSocket(
      { kind: "terminated", by: "shutdown" },
      {
        error: new BridgeError(
          "BRIDGE_CLOSED",
          "terminated by server shutdown",
        ),
      },
      true,
    );
  }

  private sendFrame(frame: ServerFrame): boolean {
    let encoded: string;
    try {
      encoded = encodeServerFrame(frame);
    } catch (err) {
      this.sendFatalAndClose(
        "BRIDGE_INTERNAL",
        `could not encode ${frame.k}: ${thrownMessage(err)}`,
      );
      return false;
    }
    return this.wsSend(encoded);
  }

  private sendFatalAndClose(
    code: BridgeErrorCode,
    message: string,
    wsCode: ServerCloseCode = code === "BRIDGE_PROTOCOL_ERROR"
      ? PROTOCOL_ERROR
      : INTERNAL_ERROR,
    announce?: () => void,
  ): boolean {
    return this.closeWith(
      { error: new BridgeError(code, message) },
      wsCode,
      message,
      () => {
        if (code === "BRIDGE_PROTOCOL_ERROR") {
          this.emit({
            kind: "protocol-error",
            identity: this.identity,
            message,
          });
        }
        announce?.();
      },
    );
  }

  // [LAW:no-ambient-temporal-coupling] Commit the cause and close deadline
  // before callbacks. Reentry may supply a socket end but keeps that cause.
  private closeWith(
    cause: Exclude<CloseCause, undefined>,
    code: ServerCloseCode,
    reason: string,
    announce?: () => void,
  ): boolean {
    if (this.hasDeparted()) {
      // A shared upstream may close during a pending socket close handshake.
      if (this.state.kind === "closing") announce?.();
      return false;
    }
    const closing = { kind: "closing", cause } as const;
    this.holdResources(() => {
      const deadline = setTimeout(() => {
        this.endSocket(
          { kind: "terminated", by: "close-timeout" },
          undefined,
          true,
        );
      }, DEFAULTS.closeTimeoutMs);
      deadline.unref?.();
      this.retain(this.socketReleases, () => clearTimeout(deadline));
      this.commitDeparture(closing);
      announce?.();
    });
    if (this.state !== closing) return true;
    if ("error" in cause) {
      this.wsSend(
        encodeServerFrame({
          k: "error",
          fatal: true,
          error: { code: cause.error.code, message: reason },
        }),
        { closing },
      );
    }
    if (this.state === closing) {
      try {
        this.ws.close(code, truncateCloseReason(reason));
      } catch (err) {
        this.failSocket("close", err);
      }
    }
    return true;
  }

  private commitDeparture(
    state: Extract<ConnectionState<Identity>, { kind: "closing" | "ending" }>,
  ): void {
    const firstDeparture = !this.hasDeparted();
    this.state = state;
    if (firstDeparture) {
      const { cause } = state;
      this.retireCalls(
        cause === undefined
          ? "connection closed"
          : "error" in cause
            ? cause.error.message
            : cause.reason,
      );
    }
  }

  private failSocket(
    operation: SocketOperation | undefined,
    error: unknown,
    announce?: () => void,
  ): void {
    const message = thrownMessage(error);
    const notify = (): void => {
      if (operation !== undefined) this.reportSocketFailure(operation, message);
      announce?.();
    };
    this.endSocket(
      { kind: "error", message },
      { error: new BridgeError("BRIDGE_INTERNAL", `socket error: ${message}`) },
      true,
      notify,
    );
  }

  private reportSocketFailure(
    operation: SocketOperation,
    message: string,
  ): void {
    this.emit({
      kind: "socket-operation-failed",
      identity: this.identity,
      operation,
      message,
    });
  }

  private endSocket(
    socketEnd: SocketEnd,
    cause?: CloseCause,
    force = false,
    announce?: () => void,
  ): void {
    const state = this.state;
    if (state.kind === "ending" || state.kind === "closed") {
      announce?.();
      return;
    }
    this.holdResources(() => {
      this.commitDeparture({
        kind: "ending",
        cause: state.kind === "closing" ? state.cause : cause,
        socketEnd,
        force,
      });
      announce?.();
    });
  }

  // [LAW:single-enforcer] Both handshake and serving acquisitions enter
  // these stacks. Leaving stops serving immediately; the upstream observer
  // and borrowed client remain until the socket actually ends.
  private retain(stack: (() => void)[], release: () => void): void {
    stack.push(release);
    this.releaseResources();
  }

  // An acquire/release callback can close synchronously. Keep it in a
  // single release turn so a child is released before its owner's disposer.
  private holdResources<T>(work: () => T): T {
    if (this.holdingResources) return work();
    this.holdingResources = true;
    try {
      return work();
    } finally {
      this.holdingResources = false;
      this.releaseResources();
    }
  }

  private releaseResources(): void {
    if (this.holdingResources || !this.hasDeparted()) return;
    this.holdingResources = true;
    try {
      this.releaseStack(this.servingReleases);
      const end = this.state;
      if (end.kind === "ending") {
        this.state = { kind: "closed" };
        if (end.force) {
          try {
            this.ws.terminate();
          } catch (err) {
            this.reportSocketFailure("terminate", thrownMessage(err));
          }
        }
        this.releaseStack(this.socketReleases);
        this.reportClosed(end.cause, end.socketEnd);
      } else if (end.kind === "closed") {
        this.releaseStack(this.socketReleases);
      }
    } finally {
      this.holdingResources = false;
    }
  }

  private releaseStack(stack: (() => void)[]): void {
    const reportFailure = (err: unknown): void => {
      this.emit({
        kind: "release-failed",
        identity: this.identity,
        message: thrownMessage(err),
      });
    };
    let release: (() => void) | undefined;
    while ((release = stack.pop()) !== undefined) {
      try {
        const result: unknown = release();
        if (result !== undefined)
          void Promise.resolve(result).catch(reportFailure);
      } catch (err) {
        reportFailure(err);
      }
    }
  }

  private reportClosed(cause: CloseCause, socketEnd: SocketEnd): void {
    const frame = socketEnd.kind === "close-event" ? socketEnd : undefined;
    const error =
      cause !== undefined && "error" in cause ? cause.error : undefined;
    const reason =
      cause !== undefined && "reason" in cause ? cause.reason : undefined;
    this.emit({
      kind: "connection-closed",
      identity: this.identity,
      code: frame?.code,
      reason: error?.message ?? reason ?? frame?.reason,
      errorCode: error?.code,
      socketEnd,
    });
    this.closed();
  }

  private emit(ev: BridgeObservabilityEvent<Identity>): void {
    emitObservability(this.opts, ev);
  }

  // [LAW:composability] [LAW:carrying-cost] Single place for "dispose the
  // client if the caller configured a hook" — every call site (orphaned
  // mid-handshake-race, orphaned by a bridge-construction failure, and the
  // normal finalize teardown) needs the same guard. disposeClient is
  // caller-supplied, arbitrary code: a throw or rejection here must not
  // propagate into the caller of this method (same rule as emit()), but
  // swallowing it outright would be the exact silent failure this method
  // exists to prevent — so a failing hook is surfaced as
  // client-dispose-failed instead. [LAW:no-silent-failure]
  private disposeClientSafely(
    client: TmuxClient,
    ctx: ConnectionContext<Identity>,
  ): void {
    const onFailure = (err: unknown): void => {
      this.emit({
        kind: "client-dispose-failed",
        identity: this.identity,
        message: thrownMessage(err),
      });
    };
    try {
      const result = this.opts.disposeClient?.(client, ctx);
      if (result !== undefined) void Promise.resolve(result).catch(onFailure);
    } catch (err) {
      onFailure(err);
    }
  }
}

// ---------------------------------------------------------------------------
// Per-kind ClientFrame handlers.
//
// [LAW:dataflow-not-control-flow] One entry per ClientFrame variant;
// readClientFrame does a single indexed lookup. The mapped
// type forces exhaustiveness — adding a new ClientFrame kind without a
// handler is a compile-time error, not a runtime "unknown kind" branch.
// [LAW:single-enforcer] readClientFrame is the table's only lookup. Its frame
// is a decoded frame, so parseReceivedClientFrame keeps a peer's kind to
// the table's own keys — never one Object.prototype names.
// ---------------------------------------------------------------------------

type ClientFrameByKind = FrameByKind<ReceivedClientFrame>;

type ClientFrameHandlers = {
  readonly [K in keyof ClientFrameByKind]: <Identity>(
    self: Connection<Identity>,
    frame: ClientFrameByKind[K],
  ) => void;
};

const CLIENT_FRAME_HANDLERS: ClientFrameHandlers = {
  hello: (self, f) => self.onHello(f),
  call: (self, f) => self.routeCall(f),
  ping: (self, f) => self.replyPong(f.id),
  bye: (self) => self.closeBye(),
};

// [LAW:types-are-the-program] The handler is looked up by the frame's own
//   kind, and generic over it, so the compiler pairs each handler with its
//   frame (a correlated union) and no cast does it.
function readClientFrame<Identity, K extends keyof ClientFrameByKind>(
  self: Connection<Identity>,
  frame: ClientFrameByKind[K] & { readonly k: K },
): void {
  const kind: K = frame.k;
  CLIENT_FRAME_HANDLERS[kind](self, frame);
}

// ---------------------------------------------------------------------------
// Helpers visible to the factory
// ---------------------------------------------------------------------------

// [LAW:single-enforcer] The one place an onEvent hook is called, for the
// bridge's own events and every connection's.
function emitObservability<Identity>(
  opts: ConnectionOptions<Identity>,
  ev: BridgeObservabilityEvent<Identity>,
): void {
  try {
    const result: unknown = opts.onEvent?.(ev);
    if (result !== undefined)
      void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Swallow — observability hooks must never break the bridge.
  }
}

// [LAW:one-source-of-truth] The drain waits on the live set, not a snapshot
// taken when it began: a socket refused mid-drain joins the set, and its
// close handshake holds the drain open like any other until the deadline.
async function allClosed<Identity>(
  conns: Set<Connection<Identity>>,
): Promise<void> {
  while (conns.size > 0) {
    await Promise.all([...conns].map((c) => c.whenClosed));
  }
}

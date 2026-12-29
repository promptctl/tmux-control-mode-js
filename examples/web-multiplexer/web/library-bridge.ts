// examples/web-multiplexer/web/library-bridge.ts
// The demo's one `TmuxBridge`: adapts a library connection — the WebSocket
// connector's `WebSocketTmuxClient` or the Electron connector's
// `TmuxClientProxy` — to the push-subscription surface the page consumes.
//
// [LAW:single-enforcer] One adapter for both transports. Each entry point
//   hands it a `BridgeTransport`; everything the page sees — calls, the wire
//   log, events, failures, pane bytes, connection state, the firehose — is
//   shaped here, once.
// [LAW:dataflow-not-control-flow] Every call runs the same pipeline: log
//   `out`, invoke the connection (or the closed bridge's refusal), then log
//   `in-response` (a tmux %error included) or `in-error` (a bridge failure).
//   Events and pane bytes each have one path: log, then fan out.

// [LAW:one-way-deps] Browser-safe core only — the `/browser` subpath carries
// no Node transport coupling (see pane-stream-bridge.ts).
import {
  TmuxCommandError,
  isTmuxMessage,
  serverScope,
} from "@promptctl/tmux-control-mode-js/protocol";
import type {
  ChunkPayload,
  ClientSizeClaim,
  ClientSizeSurface,
  ConnectionState,
  SubscriptionSurface,
  EmitterMessage,
  EmitterTmuxMessage,
  TmuxConnection,
} from "@promptctl/tmux-control-mode-js/protocol";
import { BridgeError } from "@promptctl/tmux-control-mode-js/websocket/protocol";
import type {
  CommandResponse,
  CommandResult,
} from "@promptctl/tmux-control-mode-js/protocol";
import type {
  BridgeCall,
  BridgeRequest,
  ErrorHandler,
  EventHandler,
  FirehoseHandler,
  FirehoseStatusHandler,
  PaneOutputHandler,
  StateHandler,
  TmuxBridge,
  WireEntry,
  WireHandler,
} from "./bridge.ts";
import {
  StateChannel,
  notifyEach,
  subscribe,
  type Subscriber,
  type Subscribers,
} from "./fan-out.ts";
import { FirehoseFeed, type OpenFirehose } from "./firehose-feed.ts";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.ts";
import { describeError } from "../shared/describe-error.ts";

/** What both library connections offer the page. */
export interface BridgeConnection
  extends TmuxConnection, ClientSizeSurface, SubscriptionSurface {
  claimSize(): ClientSizeClaim;
  sendKeys(target: string, keys: string): Promise<CommandResult>;
  close(): void | Promise<void>;
}

/** Open a connection; `reportError` hears the failures it reports itself. */
export type OpenConnection = (
  reportError: (message: string) => void,
) => BridgeConnection;

/**
 * What the keymap's detach does on this transport: let go of the connection,
 * when that detaches the page's tmux client, or report why it cannot.
 */
export type Detach =
  | { readonly kind: "disconnect" }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Everything an entry point decides about its transport. */
export interface BridgeTransport {
  readonly openConnection: OpenConnection;
  readonly openFirehose: OpenFirehose;
  readonly detach: Detach;
}

export interface LibraryBridgeOptions {
  /** Time for the wire log's timestamps and latencies, and the timer that
   *  reopens a firehose that ended without being asked. */
  readonly clock?: Clock;
  /** Hears a page handler's throw; by default it is logged to the console. */
  readonly onObserverError?: (err: unknown) => void;
}

/**
 * The state before the first `connect()`: the library's own spelling for a
 * connection not yet opened (a `WebSocketTmuxClient` built with
 * `autoConnect: false` reports it).
 */
const NOT_YET_CONNECTED: ConnectionState = { status: "connecting" };

/** The state after `disconnect()`: the page closed the connection. */
const DISPOSED: ConnectionState = { status: "closed", reason: "disposed" };

// [LAW:types-are-the-program] A connection and its byte sink exist together
//   or not at all.
interface OpenLink {
  readonly kind: "open";
  readonly connection: BridgeConnection;
  readonly detachBytes: () => void;
}

type Link = { readonly kind: "none" } | OpenLink;

/** A fact the connection reports beside tmux's own messages and its state. */
type ConnectionFact = Exclude<
  EmitterMessage,
  EmitterTmuxMessage | { readonly type: "connection-state" }
>;

export class LibraryBridge implements TmuxBridge {
  private link: Link = { kind: "none" };
  private nextId = 0;
  private readonly eventHandlers: Subscribers<EventHandler> = new Set();
  private readonly paneOutputHandlers: Subscribers<PaneOutputHandler> =
    new Set();
  private readonly errorHandlers: Subscribers<ErrorHandler> = new Set();
  private readonly wireHandlers: Subscribers<WireHandler> = new Set();
  private readonly firehose: FirehoseFeed;
  // A handler that reconnects on `closed` queues its `connecting` behind the
  //   `closed` the handlers after it have yet to hear.
  private readonly states: StateChannel<ConnectionState>;
  private readonly clock: Clock;
  private readonly onObserverError: (err: unknown) => void;

  constructor(
    private readonly transport: BridgeTransport,
    options: LibraryBridgeOptions = {},
  ) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.onObserverError =
      options.onObserverError ??
      ((err) => console.error("[bridge] a handler threw:", err));
    this.states = new StateChannel(NOT_YET_CONNECTED, this.onObserverError);
    this.firehose = new FirehoseFeed(
      transport.openFirehose,
      this.clock,
      (message) => this.reportError(message),
      this.onObserverError,
    );
    this.states.subscribe((state) => {
      if (state.status === "ready" && state === this.states.current)
        this.firehose.resume();
    });
  }

  // ---------------------------------------------------------------------------
  // Calls
  // ---------------------------------------------------------------------------

  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResult> {
    return this.call({ kind: "subscribeRaw", name, what, format }, (c) =>
      c.subscribeRaw(name, what, format),
    );
  }
  unsubscribe(name: string): Promise<CommandResult> {
    return this.call({ kind: "unsubscribe", name }, (c) => c.unsubscribe(name));
  }

  execute(command: string): Promise<CommandResponse> {
    return this.call({ kind: "execute", command }, (c) => c.execute(command));
  }

  sendKeys(target: string, keys: string): Promise<CommandResult> {
    return this.call({ kind: "sendKeys", target, keys }, (c) =>
      c.sendKeys(target, keys),
    );
  }

  claimSize(): ClientSizeClaim {
    const link = this.link;
    if (link.kind === "none") {
      throw new BridgeError("BRIDGE_CLOSED", "bridge has no connection");
    }
    return link.connection.claimSize();
  }

  // [LAW:one-source-of-truth] A size call goes through the connection's own
  //   size surface, which settles what tmux is sent across every claim, so
  //   the log shows the call the page made rather than a command it guesses.
  setSize(width: number, height: number): Promise<CommandResult> {
    return this.call({ kind: "setSize", width, height }, (c) =>
      c.setSize(width, height),
    );
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResult> {
    return this.call({ kind: "setWindowSize", windowId, width, height }, (c) =>
      c.setWindowSize(windowId, width, height),
    );
  }

  clearWindowSize(windowId: number): Promise<CommandResult> {
    return this.call({ kind: "clearWindowSize", windowId }, (c) =>
      c.clearWindowSize(windowId),
    );
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  connect(): void {
    const previous = this.link;
    if (
      previous.kind === "open" &&
      previous.connection.connectionState.status !== "closed"
    ) {
      return;
    }
    const connection = this.transport.openConnection((message) =>
      this.reportError(message),
    );
    connection.on("*", this.onMessage);
    // [LAW:dataflow-not-control-flow] Pane bytes arrive only through the byte
    //   sink, never on `on("*")`; they stay a channel of their own.
    // [LAW:one-source-of-truth] Nothing routes by this connection's topology:
    //   the router tracks it from notifications, but with only this
    //   server-scope sink it sends no query. The page routes by
    //   BridgePaneStreamClient's router, which outlives the connection a
    //   reconnect replaces.
    const detachBytes = connection.attachBytesSink(
      {
        write: (chunk) => this.deliverPaneOutput(chunk),
        end: () => undefined,
      },
      { scope: serverScope },
    );
    this.link = { kind: "open", connection, detachBytes };
    // The connection this one replaces has closed, and its handlers heard
    //   why: letting it go announces nothing, so they hear the new
    //   connection's state next.
    if (previous.kind === "open") this.letGo(previous);
    // [LAW:no-ambient-temporal-coupling] The connection delivers its own
    //   transitions at the end of a step, never during this call: read its
    //   state now, and follow its transitions after.
    this.states.announce(connection.connectionState);
  }

  disconnect(): void {
    const previous = this.link;
    if (previous.kind === "none" && this.states.current === DISPOSED) return;
    this.link = { kind: "none" };
    // [LAW:no-ambient-temporal-coupling] A reader can predate connect().
    // Stop capture here, even when state notifications are queued.
    this.firehose.suspend();
    if (previous.kind === "open") this.letGo(previous);
    this.states.announce(DISPOSED);
  }

  detach(): void {
    const detach = this.transport.detach;
    // [LAW:one-type-per-behavior] The transport says what detach is; the
    //   page sends the same request on both.
    if (detach.kind === "disconnect") this.disconnect();
    else this.reportError(`detach is unavailable: ${detach.reason}`);
  }

  // ---------------------------------------------------------------------------
  // Subscriptions
  // ---------------------------------------------------------------------------

  onEvent(h: EventHandler): () => void {
    return subscribe(this.eventHandlers, h);
  }

  onPaneOutput(h: PaneOutputHandler): () => void {
    return subscribe(this.paneOutputHandlers, h);
  }

  onError(h: ErrorHandler): () => void {
    return subscribe(this.errorHandlers, h);
  }

  onState(h: StateHandler): () => void {
    return this.states.subscribe(h);
  }

  onWire(h: WireHandler): () => void {
    return subscribe(this.wireHandlers, h);
  }

  onFirehose(h: FirehoseHandler): () => void {
    return this.firehose.subscribe(h);
  }

  onFirehoseStatus(h: FirehoseStatusHandler): () => void {
    return this.firehose.onStatus(h);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private readonly onMessage = (msg: EmitterMessage): void => {
    if (isTmuxMessage(msg)) return this.deliverEvent(msg);
    if (msg.type === "connection-state") return this.states.announce(msg.state);
    // [LAW:nothing-unseen] The connection is the page's own, so a failure it
    //   reports beside tmux's messages reaches the page's error log.
    const failure = describeFailure(msg);
    if (failure !== null) this.reportError(failure);
  };

  /** Stop following `link`'s connection and close it. */
  private letGo(link: OpenLink): void {
    link.detachBytes();
    link.connection.off("*", this.onMessage);
    Promise.resolve(link.connection.close()).catch((err: unknown) =>
      this.reportError(`closing the connection failed: ${describeError(err)}`),
    );
  }

  private call<T extends CommandResult>(
    request: BridgeRequest,
    invoke: (connection: BridgeConnection) => Promise<T>,
  ): Promise<T> {
    this.nextId += 1;
    const call: BridgeCall = { ...request, id: `e${this.nextId}` };
    const sentAt = this.clock.now();
    this.emitWire({ dir: "out", ts: sentAt, call });
    const reply =
      this.link.kind === "open"
        ? invoke(this.link.connection)
        : Promise.reject(
            new BridgeError(
              "BRIDGE_CLOSED",
              `cannot ${call.kind}: bridge is not connected`,
            ),
          );
    // The log hangs off a side branch; the caller gets `reply` untouched.
    // A tmux %error is tmux's reply, so the log shows it as the response it
    // is, and only a bridge failure reaches onError.
    reply.then(
      (response) => this.logResponse(call, sentAt, response),
      (err: unknown) =>
        err instanceof TmuxCommandError
          ? this.logResponse(call, sentAt, err.response)
          : this.logFailure(call, err),
    );
    return reply;
  }

  private logResponse(
    call: BridgeCall,
    sentAt: number,
    response: CommandResult,
  ): void {
    const now = this.clock.now();
    this.emitWire({
      dir: "in-response",
      ts: now,
      call,
      response,
      latencyMs: now - sentAt,
    });
  }

  private logFailure(call: BridgeCall, err: unknown): void {
    const message = describeError(err);
    this.emitWire({
      dir: "in-error",
      ts: this.clock.now(),
      id: call.id,
      message,
    });
    this.notifyAll(this.errorHandlers, message, call.id);
  }

  private reportError(message: string): void {
    this.emitWire({ dir: "in-error", ts: this.clock.now(), id: null, message });
    this.notifyAll(this.errorHandlers, message);
  }

  private deliverEvent(ev: EmitterTmuxMessage): void {
    this.emitWire({ dir: "in-event", ts: this.clock.now(), event: ev });
    this.notifyAll(this.eventHandlers, ev);
  }

  private deliverPaneOutput(chunk: ChunkPayload): void {
    this.emitWire({ dir: "in-output", ts: this.clock.now(), chunk });
    this.notifyAll(this.paneOutputHandlers, chunk);
  }

  private emitWire(entry: WireEntry): void {
    this.notifyAll(this.wireHandlers, entry);
  }

  // These run inside the library's own delivery, where one page handler's
  // throw would otherwise stop the rest and surface in the connector.
  private notifyAll<A extends unknown[]>(
    handlers: ReadonlySet<Subscriber<(...args: A) => void>>,
    ...args: A
  ): void {
    notifyEach(handlers, this.onObserverError, ...args);
  }
}

/**
 * What a connection fact tells the page has failed, or null for a fact that
 * reports no failure.
 */
function describeFailure(fact: ConnectionFact): string | null {
  switch (fact.type) {
    // The state transitions around a reconnect already told it.
    case "reconnected":
      return null;
    // Intentional flow control, accounted for by the pane readers.
    case "output-disabled":
    case "output-enabled":
      return null;
    case "protocol-error":
      return fact.kind === "terminator"
        ? `tmux reply stream: command ${fact.commandNumber}'s reply ended on an unreadable line: ${fact.line}`
        : `tmux reply stream: unreadable ${fact.kind === "begin" ? "%begin" : "line"}: ${fact.line}`;
    case "unsolicited-response":
      return fact.response.success
        ? null
        : `tmux: a command this page did not send failed: ${fact.response.output.join("\n")}`;
    case "unguarded-line":
      return `tmux wrote outside any reply: ${fact.line}`;
    case "topology-error":
      return `pane table: ${fact.error.message}`;
    // A layout and a restored hook are news, not failures.
    case "cross-session-layout-change":
    case "cross-session-layout-hook-restored":
      return null;
    case "cross-session-layout-decode-error":
      return `cross-session layout: skipped ${fact.skippedBytes} undecodable bytes`;
    case "cross-session-layout-overrun":
      return `cross-session layout: lost ${fact.lostEntries} entries to an overrun`;
    case "cross-session-layout-fetch-failed":
      return `cross-session layout: fetching window @${fact.windowId} failed: ${fact.reason}`;
    case "cross-session-layout-repair-failed":
      return `cross-session layout: repairing the hook failed: ${fact.reason}`;
    case "cross-session-layout-uncovered":
      return `cross-session layout: windows not covered: ${fact.windowIds.map((id) => `@${id}`).join(", ")}`;
  }
}

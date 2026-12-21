// src/client.ts
// TmuxClient — local tmux connection. One class, all three transports.
//
// [LAW:types-are-the-program] TmuxConnection is the 5-method slim interface.
//   TmuxClient implements it. All tmux commands are free functions over execute
//   in src/commands/.
// [LAW:one-source-of-truth] Command correlation state lives exclusively here.
// [LAW:single-enforcer] The FIFO of written lines, each ended by its
//   numbered sentinel (SPEC §5.6), is the sole mechanism for matching
//   responses.

import {
  sameConnectionState,
  type ConnectionState,
} from "./connection-state.js";
import { DeliveryQueue, type BatchWrapper } from "./delivery-queue.js";
import {
  CountedLine,
  OpaqueLine,
  type BlockReply,
  type LineRefusal,
  type LineRequests,
  type WrittenLine,
} from "./command-line.js";
import { TmuxParser } from "./protocol/parser.js";
import {
  commandLine,
  flowReplies,
  detachClient,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  sentinelLineNumber,
} from "./protocol/encoder.js";
import type {
  BeginMessage,
  CommandResponse,
  EndMessage,
  ErrorMessage,
  ExitMessage,
  ProtocolErrorMessage,
  TmuxMessage,
} from "./protocol/types.js";
import { TypedEmitter } from "./emitter.js";
import type { EmitterMessage, TmuxEventMap } from "./emitter.js";
import {
  type AttachOptions,
  type BytesSink,
  type ChunkPayload,
} from "./pane-output.js";
import { TopologyRouter } from "./topology-router.js";
import type { TopologyRouterOptions } from "./topology-router.js";
import { CrossSessionLayoutRelay } from "./cross-session-layout.js";
import {
  ClientSizeClaims,
  type ClientSizeClaim,
  type ClientSizeSurface,
} from "./client-size.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import { CONTROL_FLAGS, isPaneOutput } from "./protocol/types.js";
import type { TmuxTransport, SendResult } from "./transport/types.js";
import {
  TmuxCommandError,
  TmuxProtocolError,
  invalidCommand,
  TransportClosedError,
  TransportSendError,
  TransportThrewError,
} from "./errors.js";

// Re-export for consumers that need it
export type { SplitOptions } from "./protocol/encoder.js";
export type { ClientSizeClaim, ClientSizeSurface } from "./client-size.js";

// [LAW:one-source-of-truth] The router owns its option's meaning and default;
//   the client's public option type extends that same shape, not a copy.
export interface TmuxClientOptions extends TopologyRouterOptions {
  /**
   * The client was spawned with the `ignore-size` flag, as
   * `watchServerArgs` does (`watchServerOptions` sets this). Its sizes never
   * count toward window sizing: they are sent, and the flag is never
   * cleared. Default off: the client's size claims clear the flag to put the
   * client into window sizing.
   */
  readonly ignoreSize?: boolean;
}

// ---------------------------------------------------------------------------
// TmuxConnection — the minimal 5-method interface
//
// All tmux command free functions (src/commands/) accept this. Consumers
// that only need to send commands and receive bytes should type against this,
// not the full TmuxClient class.
//
// [LAW:types-are-the-program] The strongest true theorem about what a consumer
// needs from a tmux connection is these five capabilities.
// ---------------------------------------------------------------------------

// [LAW:composability] Command helpers need no connection or event lifecycle.
export type Executor = Pick<TmuxConnection, "execute">;
export interface TmuxConnection {
  /** A peer-aware dispatch path for both raw helpers on a shared transport.
   * [LAW:composability] Explicit so an adapter may implement its public
   * subscription methods in terms of the free helpers without recursion. */
  readonly subscriptionOwner?: SubscriptionSurface;
  execute(command: string): Promise<CommandResponse>;
  on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(event: "*", handler: (ev: EmitterMessage) => void): void;
  off<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(event: "*", handler: (ev: EmitterMessage) => void): void;
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void;
  readonly connectionState: ConnectionState;
}

/**
 * Format subscriptions (`refresh-client -B`) as methods of the connection, so
 * a connection that shares one tmux client between many consumers can track
 * each consumer's subscriptions and end them when that consumer goes away.
 * `TmuxClient`, `WebSocketTmuxClient` and the Electron renderer client all
 * implement it.
 *
 * [LAW:single-enforcer] Through a bridge, the bridge's per-peer subscription
 *   ledger is the one owner of a subscription's lifetime; a `refresh-client -B`
 *   sent with `execute()` bypasses it and outlives the page that sent it.
 */
export interface SubscriptionSurface {
  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse>;
  unsubscribe(name: string): Promise<CommandResponse>;
}

// ---------------------------------------------------------------------------
// Internal correlation state
// ---------------------------------------------------------------------------

// The reply block tmux is writing: its %begin, announced when it closes, and
// its lines so far.
interface OpenBlock {
  readonly begin: BeginMessage;
  readonly output: string[];
}

type TerminatorError = Extract<ProtocolErrorMessage, { kind: "terminator" }>;

/** Whether a host can hand out this client after its startup command.
 * A protocol-ready connection can have a failed command or an early %exit. */
export type StartupState =
  | { readonly status: "pending" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "ended"; readonly reason: string | undefined };

function blockReply(
  block: OpenBlock,
  terminator: EndMessage | ErrorMessage | TerminatorError,
): BlockReply {
  const response: CommandResponse = {
    commandNumber: block.begin.commandNumber,
    timestamp: block.begin.timestamp,
    output: block.output,
    success: terminator.type === "end",
  };
  switch (terminator.type) {
    case "end":
      return response;
    case "error":
      return new TmuxCommandError(response);
    case "protocol-error":
      return new TmuxProtocolError(
        terminator.commandNumber,
        terminator.line,
        block.output,
      );
  }
}

function answeringWhat(line: WrittenLine | null): string {
  return line === null
    ? "while no line was awaiting a reply"
    : `while line ${line.lineNumber} was awaiting its reply`;
}

// ---------------------------------------------------------------------------
// TmuxClient
// ---------------------------------------------------------------------------

export class TmuxClient
  implements TmuxConnection, SubscriptionSurface, ClientSizeSurface
{
  private readonly transport: TmuxTransport;
  private readonly parser: TmuxParser;
  private readonly emitter: TypedEmitter;
  // [LAW:single-enforcer] When listeners and sinks run: each message tmux
  //   sends, each transport close and each close() is one step, and what it
  //   announced is delivered once the step has committed. Each chunk the
  //   transport delivers is one batch.
  private readonly delivery = new DeliveryQueue();
  private readonly emit = (msg: EmitterMessage): void => this.emitter.emit(msg);

  // [LAW:single-enforcer] The FIFO, the line being answered and the open
  // block are the sole correlation state. The FIFO holds each line sent
  // whose first block tmux has not yet begun.
  private readonly pending: WrittenLine[] = [];
  private answering: WrittenLine | null = null;
  private openBlock: OpenBlock | null = null;
  // How many command lines this client has numbered.
  private linesNumbered = 0;
  // Lines a closing transport refused: never sent, so outside the FIFO —
  // no reply can claim one, whatever the transport sends next — and settled
  // by the close, with the connection's true end.
  private readonly awaitingClose: WrittenLine[] = [];

  // [LAW:one-source-of-truth] connectionState is the single lifecycle field.
  private currentConnectionState: ConnectionState = { status: "connecting" };
  private userClosed = false;

  // [LAW:types-are-the-program] A startup reply replaces any earlier text.
  // Keep the diagnostic itself, never an Error a listener could edit.
  private startup:
    | { status: "pending"; diagnostic?: string }
    | { status: "ready" }
    | { status: "failed"; reason: string; protocol: boolean } = {
    status: "pending",
  };

  private readonly startupWaiters = new Set<() => void>();

  /** [LAW:one-source-of-truth] The latest known outcome, including exits
   * that preceded listener registration or followed a successful wait. */
  get startupState(): StartupState {
    const start = this.startup;
    if (this.announcedExit || this.userClosed) {
      return {
        status: "ended",
        reason:
          start.status === "failed" ? start.reason : this.announcedExit?.reason,
      };
    }
    return start.status === "failed"
      ? { status: "failed", reason: start.reason }
      : { status: start.status };
  }

  /**
   * Wait for the startup command to succeed. Reject on refusal, malformed
   * reply or a known end of the connection. Aborting cancels only this wait.
   * Check startupState again if handing off after further asynchronous work.
   */
  async waitForStartup(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      if (this.startupState.status !== "pending") return resolve();
      const wake = (): void => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = (): void => {
        this.startupWaiters.delete(wake);
        reject(signal?.reason);
      };
      this.startupWaiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });

    // [LAW:no-ambient-temporal-coupling] A reply and %exit can share a
    // delivery. Read the outcome when resuming, never from the wakeup.
    const state = this.startupState;
    switch (state.status) {
      case "ready":
        return;
      case "failed":
      case "ended":
        throw new Error(
          state.reason ?? "tmux ended the connection with no reason given",
        );
      case "pending":
        throw new Error("tmux startup has not settled");
    }
  }

  private wakeStartupWaiters(): void {
    for (const wake of this.startupWaiters) wake();
    this.startupWaiters.clear();
  }

  // A malformed reply explains a failed attach, but isn't tmux's exit text.
  private get startupFailure(): string | undefined {
    const start = this.startup;
    if (start.status === "pending") return start.diagnostic;
    return start.status === "failed" && !start.protocol
      ? start.reason
      : undefined;
  }

  // [LAW:single-enforcer] The 'exit' this connection announced, once: tmux's
  // own %exit, or the transport's close when tmux never sent one. Whatever
  // rejects because the connection ended carries this reason.
  private announcedExit: ExitMessage | undefined;

  // [LAW:one-source-of-truth] All byte routing, topology, and bootstrap logic
  //   lives in TopologyRouter. TmuxClient injects execute() as the command runner.
  private readonly router: TopologyRouter;

  // [LAW:effects-at-boundaries] The relay describes cross-session layout
  // events via this callback; TmuxClient performs the actual emission,
  // mirroring how TopologyRouter's bootstrap-failure callback works above.
  private readonly crossSessionLayoutRelay: CrossSessionLayoutRelay;

  // [LAW:single-enforcer] Every size this client sends goes through a claim:
  //   its own methods hold one, and a bridge takes one per peer.
  private readonly sizes: ClientSizeClaims;
  private readonly ownSize: ClientSizeClaim;

  constructor(transport: TmuxTransport, options?: TmuxClientOptions) {
    this.transport = transport;
    this.emitter = new TypedEmitter();
    this.sizes = new ClientSizeClaims(
      (command) => this.execute(command),
      options?.ignoreSize === true,
    );
    this.ownSize = this.sizes.claim();
    // The relay and the router post what they report to this client's queue.
    this.crossSessionLayoutRelay = new CrossSessionLayoutRelay(
      this,
      this.delivery,
      this.emit,
    );
    // [LAW:effects-at-boundaries] The router describes a bootstrap failure; this
    //   adapter owns the emitter and performs the emission.
    this.router = new TopologyRouter(
      this.delivery,
      (error) => this.emit({ type: "topology-error", error }),
      options,
    );
    // [LAW:no-ambient-temporal-coupling] Each message tmux sends is one step,
    //   heard before the next commits, so what a listener does about a
    //   message — attach a sink, dispose one, close — holds from the next
    //   message on, however the transport split its reads.
    // [LAW:single-enforcer] 'closed' is terminal (see endConnection): nothing
    //   tmux writes once it is committed is handled. The rest of the chunk
    //   whose line ended the connection, or a chunk delivered after the
    //   transport closed under delayed delivery, is read and dropped; the
    //   correlation state is already cleared and settled.
    const receive = <A>(handle: (arg: A) => void): ((arg: A) => void) => {
      const open = (arg: A): void => {
        if (this.currentConnectionState.status !== "closed") handle(arg);
      };
      return (arg) => this.delivery.step(open, arg);
    };
    const message = receive(this.handleMessage.bind(this));
    this.parser = new TmuxParser(
      (msg) => {
        // [LAW:no-ambient-temporal-coupling] An answer can attach or remove
        // a sink. Commit it before the next notification chooses its sinks.
        if (
          this.answering &&
          msg.type !== "begin" &&
          msg.type !== "end" &&
          msg.type !== "error"
        )
          this.delivery.step(() => this.answering?.deliverDue());
        message(msg);
      },
      receive(this.handleProtocolError.bind(this)),
    );

    // [LAW:no-ambient-temporal-coupling] A reply lacking its beginning
    // cannot let a later hook's reply stand in for the handshake.
    this.parser.onOrphanGuard = receive((line: string) => {
      if (this.startupState.status === "pending")
        this.lostLine(`missing %begin before ${JSON.stringify(line)}`);
    });
    this.parser.onOutputLine = (_commandNumber, line) => {
      this.openBlock?.output.push(line);
    };
    // [LAW:no-silent-failure] Before the connection is up such lines are why
    //   tmux refused its start, every one kept in the reason, unless tmux's
    //   reply to its start says why (see startupReplied); after, each is
    //   announced.
    this.parser.onUnguardedLine = receive((line: string) => {
      if (this.startup.status !== "pending") {
        this.answering?.deliverDue();
        this.announce({ type: "unguarded-line", line });
      } else if (line !== "") {
        const previous = this.startup.diagnostic;
        line = latin1ToText(line);
        this.startup.diagnostic =
          previous === undefined ? line : `${previous}\n${line}`;
      }
    });

    // [LAW:no-ambient-temporal-coupling] A chunk is all of tmux's output one
    //   read brings, so its messages are one batch: what its listeners
    //   change, a wrapper sees changed together.
    const feed = (chunk: string): void => this.parser.feed(chunk);
    // A listener may send a request whose transport answers inside send.
    // Finish this chunk's deliveries before parsing that next chunk.
    const closed = (reason?: string) => {
      // [LAW:one-source-of-truth] This classifies the TRANSPORT's own close
      // signal (`reason`, the raw parameter above) — independent of, and
      // free to disagree with, whichever reason the 'exit' event carried.
      // See ConnectionState's doc comment in connection-state.ts for why.
      this.delivery.step(() =>
        this.endConnection(
          this.startupFailure ?? reason,
          this.userClosed
            ? "disposed"
            : reason === undefined
              ? "exit"
              : "transport-error",
        ),
      );
    };
    // [LAW:no-ambient-temporal-coupling] A transport close follows the
    // chunks it delivered, even if they arrived inside a listener's send.
    type Input = string | { readonly reason: string | undefined };
    const pending: Input[] = [];
    const accept = (input: Input): void => {
      if (pending.push(input) > 1) return;
      try {
        for (const next of pending) {
          if (typeof next === "string") this.delivery.batch(feed, next);
          else closed(next.reason);
        }
      } finally {
        pending.length = 0;
      }
    };
    transport.onData(accept);
    transport.onClose((reason) => accept({ reason }));
  }

  // ---------------------------------------------------------------------------
  // TmuxConnection implementation
  // ---------------------------------------------------------------------------

  get connectionState(): ConnectionState {
    return this.currentConnectionState;
  }

  // Plain command string in → response out, however many commands tmux runs
  // for it. No sendRaw escape hatch for callers.
  execute(command: string): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      this.writeLine(
        command,
        (lineNumber) =>
          new OpaqueLine(lineNumber, resolve, reject, flowReplies(command)),
      );
    });
  }

  /**
   * Send every request's commands in one line, and settle each request
   * once, in a step, with what became of it (`RequestOutcome`). tmux runs a
   * line's commands in order and writes nothing between their replies
   * unless one of them waits, so a line's answers are delivered together, at
   * its last reply. What tmux does write between two replies is delivered
   * after the answers due before it, and before those due after. Never
   * throws.
   */
  request(requests: LineRequests): void {
    // [LAW:no-ambient-temporal-coupling] The caller may reuse its arrays
    // while tmux replies. Freeze the command boundaries and recipients at send.
    const sent = requests.map((request) => ({
      commands: [...request.commands] as const,
      settle: request.settle.bind(request),
    }));
    this.writeLine(
      sent.flatMap((request) => request.commands).join(" ; "),
      (lineNumber) => new CountedLine(lineNumber, sent, this.delivery),
    );
  }

  /**
   * Run each batch of this client's deliveries inside `wrapper` until the
   * returned function is called, which removes this registration alone. A
   * batch is all that one chunk from the transport brings: each message it
   * carries, heard by every listener and sink before the next is handled,
   * and each request answer it places. Wrappers registered earlier run
   * outside later ones.
   */
  wrapBatches(wrapper: BatchWrapper): () => void {
    return this.delivery.wrapBatches(wrapper);
  }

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

  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    return this.router.attachBytesSink(sink, options);
  }

  // async: a name the encoder refuses rejects, as execute() does.
  async subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse> {
    return this.execute(refreshClientSubscribe(name, what, format));
  }

  async unsubscribe(name: string): Promise<CommandResponse> {
    return this.execute(refreshClientUnsubscribe(name));
  }

  // ---------------------------------------------------------------------------
  // Client size (`refresh-client -C`). This client's own methods are one claim
  // among those a bridge takes for its peers; see src/client-size.ts.
  // ---------------------------------------------------------------------------

  /** A share of this client's size for one consumer, withdrawn by `release()`. */
  claimSize(): ClientSizeClaim {
    return this.sizes.claim();
  }

  setSize(width: number, height: number): Promise<CommandResponse> {
    return this.ownSize.setSize(width, height);
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse> {
    return this.ownSize.setWindowSize(windowId, width, height);
  }

  clearWindowSize(windowId: number): Promise<CommandResponse> {
    return this.ownSize.clearWindowSize(windowId);
  }

  // ---------------------------------------------------------------------------
  // Cross-session layout coverage (not on TmuxConnection — opt-in, like
  // attachBytesSink). Ref-counted: each `enableCrossSessionLayoutChange` call
  // pairs with one `disableCrossSessionLayoutChange` call. See
  // src/cross-session-layout.ts for the mechanism.
  // ---------------------------------------------------------------------------

  enableCrossSessionLayoutChange(): Promise<void> {
    return this.crossSessionLayoutRelay.enable();
  }

  disableCrossSessionLayoutChange(): Promise<void> {
    return this.crossSessionLayoutRelay.disable();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle (not on TmuxConnection — callers that attach sinks don't need it)
  // ---------------------------------------------------------------------------

  close(): void {
    this.delivery.step(() => {
      this.userClosed = true;
      this.wakeStartupWaiters();
      this.transport.close();
    });
  }

  // Detach is NOT in TmuxConnection and NOT a free function — it sends a bare
  // newline which has no %begin/%end correlation and cannot use execute().
  // [LAW:no-silent-failure] The refusal is representable, not swallowed: a
  // transport may refuse because it is dead (detach moot; the death reports
  // through onClose) or because it is not yet open (detach did nothing) —
  // the returned result lets the caller tell which, while the actual close
  // still announces itself only through onClose, the canonical exit path.
  detach(): SendResult {
    return this.transport.send(detachClient());
  }

  // ---------------------------------------------------------------------------
  // Internal — lifecycle state
  // ---------------------------------------------------------------------------

  // [LAW:single-enforcer] The one writer of command lines, execute()'s and
  // request()'s: it numbers the line, judges it, queues it for tmux's answer
  // and sends it. A line it cannot send is refused at once, but a closing
  // transport's refusal waits for the close, like a line tmux took and never
  // answered: the close settles it after the router has retired, so a dying
  // connection never reads as one refused line.
  private writeLine(
    text: string,
    written: (lineNumber: number) => WrittenLine,
  ): void {
    const line = written(++this.linesNumbered);
    const refusal = this.send(text, line);
    // A transport can answer synchronously. Each received message must
    // finish delivery before the next, even while send is on the stack.
    if (refusal !== undefined) this.delivery.step(() => line.refuse(refusal));
  }

  private send(text: string, line: WrittenLine): LineRefusal | undefined {
    // The line is judged before the connection, as the WebSocket client and
    // the Electron renderer do, so a bad command gets one error type on
    // every TmuxConnection, open or closed.
    const invalid = invalidCommand(text);
    if (invalid !== null) return invalid;
    // [LAW:no-silent-failure] 'closed' is terminal (see endConnection) and
    // settlePendingOnClose already ran, for good. A transport that wrongly
    // still reports {ok: true} after its own close would otherwise leave the
    // line unanswered forever: it gets the answer a line held at the close
    // got.
    if (this.currentConnectionState.status === "closed") {
      return new TransportClosedError(this.announcedExit?.reason);
    }
    // Queued BEFORE send: a synchronous transport (the mock's trampoline)
    // may deliver its %begin within send() and must find it in the FIFO.
    this.pending.push(line);
    // A refusal or throw after tmux began answering the line is moot: tmux
    // took it, and its replies answer it.
    try {
      // The `.ok` access stays inside this try: a transport returning a
      // non-SendResult value throws here too.
      const sent = this.transport.send(commandLine(text, line.lineNumber));
      if (sent.ok || !this.dropPending(line)) return undefined;
      if (!sent.closing) return new TransportSendError(sent.reason);
      this.awaitingClose.push(line);
      return undefined;
    } catch (thrown) {
      // [LAW:no-defensive-null-guards] exception: TmuxTransport is a public
      // seam consumers implement — a trust boundary. A throwing send breaks
      // the SendResult contract, but the FIFO's correlation integrity
      // [LAW:one-source-of-truth] must not depend on outside code keeping
      // promises: the line leaves the FIFO, refused with what was thrown.
      return this.dropPending(line)
        ? new TransportThrewError(thrown)
        : undefined;
    }
  }

  // Takes a line back out of the FIFO after a send that did not reach tmux;
  // false when tmux has begun answering it.
  private dropPending(line: WrittenLine): boolean {
    const at = this.pending.lastIndexOf(line);
    if (at === -1) return false;
    this.pending.splice(at, 1);
    return true;
  }

  // [LAW:single-enforcer] The one way a connection ends: the transport's
  // close, or a reply stream that can no longer be matched to its commands
  // (handleProtocolError). It announces, after its caller's own cause, 'exit'
  // when tmux never sent its own %exit (a killed server), the sinks' end, then
  // 'closed'.
  // [LAW:types-are-the-program] 'closed' is documented (connection-state.ts)
  // as terminal for TmuxClient — no automatic transition leaves it. Enforced
  // once, here, the one path into it: the transport's own close arriving
  // after this end changes nothing.
  // [LAW:no-ambient-temporal-coupling] The whole end commits within the
  // caller's step, before any listener hears of it, so a command a listener
  // issues meets execute's 'closed' refusal and never reaches tmux.
  private endConnection(
    reason: string | undefined,
    closedReason: Exclude<
      Extract<ConnectionState, { status: "closed" }>["reason"],
      "refused"
    >,
  ): void {
    if (this.currentConnectionState.status === "closed") return;
    this.answering?.deliverDue();
    const exit = this.recordExit(reason);
    this.router.onTransportClose();
    this.settlePendingOnClose(exit.reason);
    this.transition({ status: "closed", reason: closedReason });
  }

  // [LAW:no-silent-failure] The transport is gone — no %begin/%end/%error will
  // ever arrive for these lines. Each is refused now instead of left
  // unanswered forever; clearing the correlation state first means a
  // message that somehow arrives after close (see endConnection's
  // terminal-state guard) cannot answer a line twice. tmux may have run
  // some commands of the line it was answering, and only its replies say
  // which.
  private settlePendingOnClose(reason: string | undefined): void {
    const line = this.answering;
    this.answering = null;
    this.openBlock = null;
    const queued = [
      ...this.pending.splice(0, this.pending.length),
      ...this.awaitingClose.splice(0, this.awaitingClose.length),
    ];

    line?.refuse(new TransportClosedError(reason));
    for (const written of queued) {
      written.refuse(new TransportClosedError(reason));
    }
  }

  // [LAW:single-enforcer] The one place this connection's 'exit' is recorded
  // and announced, once: a second exit (the transport's close after a %exit,
  // or a second %exit from a misbehaving transport) changes nothing.
  private recordExit(reason: string | undefined): ExitMessage {
    if (this.announcedExit !== undefined) return this.announcedExit;
    this.announcedExit = Object.freeze({ type: "exit", reason });
    this.wakeStartupWaiters();
    this.announce(this.announcedExit);
    return this.announcedExit;
  }

  // [LAW:no-ambient-temporal-coupling] The first reply tmux sends answers the
  // command it was started with, so the unsolicited reply that closes while
  // the state is still 'connecting' is that one. It is the one place readiness
  // is asserted (when that guard block closes, not on first byte) and it alone
  // names the startup failure: a line that came before a reply tmux did send
  // is not its failure, and a later unsolicited reply finds 'ready' and
  // changes neither.
  private startupReplied(reply: BlockReply): void {
    if (this.startupState.status !== "pending") return;
    this.startup =
      reply instanceof Error
        ? {
            status: "failed",
            reason: reply.message,
            protocol: reply instanceof TmuxProtocolError,
          }
        : { status: "ready" };
    this.wakeStartupWaiters();
    this.transition({ status: "ready" });
    this.router.onTransportReady((cmd) => this.execute(cmd));
  }

  // [LAW:single-enforcer] The one writer of connectionState, and the one
  // announcer of its changes.
  private transition(next: ConnectionState): void {
    if (sameConnectionState(this.currentConnectionState, next)) return;
    this.currentConnectionState = next;
    this.announce({ type: "connection-state", state: next });
  }

  private announce(msg: EmitterMessage): void {
    this.delivery.post(this.emit, msg);
  }

  // ---------------------------------------------------------------------------
  // Internal message handler
  // ---------------------------------------------------------------------------

  // [LAW:single-enforcer] All FIFO correlation transitions happen here only.
  // [LAW:no-ambient-temporal-coupling] Whatever tmux writes but a block of
  //   the line it is answering is delivered after the answers due so far:
  //   tmux wrote it after their replies.
  private handleMessage(msg: TmuxMessage): void {
    if (msg.type === "begin") {
      // The first block of a line this client wrote claims the line.
      if (msg.flags !== CONTROL_FLAGS) this.answering?.deliverDue();
      else this.answering ??= this.pending.shift() ?? null;
      this.openBlock = { begin: msg, output: [] };
      return;
    }
    if (msg.type === "end" || msg.type === "error") {
      this.closeBlock(msg);
      return;
    }
    this.answering?.deliverDue();
    if (msg.type === "exit") {
      // %exit is announced when tmux says it (SPEC §23 requires it observable
      // on its own), not when the transport later closes. A failed startup
      // command explains the end better than tmux's bare %exit; the same
      // holds for the transport's close (constructor).
      this.recordExit(
        this.startupFailure ??
          (msg.reason === undefined ? undefined : latin1ToText(msg.reason)),
      );
      return;
    }

    // [LAW:single-enforcer] Native notifications and terminal readers
    // share one delivery order and the same output demand.
    if (isPaneOutput(msg)) {
      const chunk: ChunkPayload =
        msg.type === "extended-output"
          ? { paneId: msg.paneId, data: msg.data, age: msg.age }
          : { paneId: msg.paneId, data: msg.data };
      this.router.dispatchBytes(chunk);
      return;
    }

    // [LAW:one-source-of-truth] Topology mutations live in TopologyRouter.
    //   The router handles window-close, window-add, layout-change, sessions-changed;
    //   this adapter remains unaware of topology update logic.
    // [LAW:effects-at-boundaries] The router does NOT call the emitter. This adapter
    //   is responsible for emitting non-byte messages to event listeners.
    this.router.handleNotification(msg);
    this.announce(msg);
  }

  // [LAW:single-enforcer] Every block closes here, however it ended.
  // [LAW:dataflow-not-control-flow] tmux says on the guard whether the block
  // answers a line this client wrote, and its output whether it is a line's
  // sentinel; the two pick its owner. A reply to a command no caller wrote
  // never reaches a caller.
  // A block's %begin is announced with its close, so a sentinel's, which
  // frames execute()'s line as its newline does, is never announced: no
  // notification falls inside a block, so the order of events is tmux's.
  // A protocol error is always announced.
  private closeBlock(
    terminator: EndMessage | ErrorMessage | TerminatorError,
  ): void {
    const block = this.openBlock;
    this.openBlock = null;
    // A guard tmux wrote with no block open closes nothing.
    if (block === null) {
      this.announce(terminator);
      return;
    }
    if (block.begin.flags !== CONTROL_FLAGS) {
      this.announce(block.begin);
      this.settleUnsolicited(blockReply(block, terminator));
      this.announce(terminator);
      return;
    }
    const line = this.answering;
    // tmux fails a sentinel's line, so a block closed by %end is a command's
    // reply even when its output reads as a sentinel's: a pane title can.
    const ended =
      terminator.type === "end" ? null : sentinelLineNumber(block.output);
    if (ended !== null) {
      if (terminator.type === "protocol-error") this.announce(terminator);
      if (line?.lineNumber !== ended) {
        this.lostLine(
          `tmux ended command line ${ended} ${answeringWhat(line)}`,
        );
        return;
      }
      line.end(block.begin);
      this.answering = null;
      return;
    }
    this.announce(block.begin);
    this.announce(terminator);
    if (line === null) {
      this.lostLine(
        "tmux answered a command line while no line was awaiting a reply",
      );
      return;
    }
    // A block beyond the line's commands answers one tmux expanded the line
    // into, which no caller sent; the sentinel still ends the line.
    const reply = blockReply(block, terminator);
    if (!line.take(reply)) this.announceUnsolicited(reply);
    const flow = line.flow?.next().value;
    if (flow && !(reply instanceof Error)) {
      // [LAW:single-enforcer] Normalize the inline notification before the
      // next wire message. Keep execute()'s original response intact.
      if (flow.changes.length) line.deliverDue();
      for (const change of flow.changes) {
        this.router.handleNotification(change);
        this.announce(change);
      }
      for (const row of reply.output) {
        const event = flow.notices.get(row.replace(/\r+$/, ""));
        if (event) this.handleMessage(event);
      }
    }
  }

  // [LAW:no-silent-failure] tmux's replies no longer follow the lines this
  // client wrote: a sentinel's reply was lost, damaged or forged. No later
  // reply can be matched to its caller, so none is handed to one: the
  // connection ends, as on a malformed %begin.
  private lostLine(reason: string): void {
    this.endConnection(reason, "transport-error");
    this.transport.close();
  }

  // [LAW:one-type-per-behavior] Every block tmux marks as not answering a
  // line this client wrote — the command line tmux was started with, a hook,
  // a background command — becomes one `unsolicited-response`; whether it
  // failed and what it said are in the response.
  private settleUnsolicited(reply: BlockReply): void {
    this.startupReplied(reply);
    this.announceUnsolicited(reply);
  }

  private announceUnsolicited(reply: BlockReply): void {
    // A malformed terminator leaves no response; 'protocol-error' said so.
    if (reply instanceof TmuxProtocolError) return;
    this.announce({
      type: "unsolicited-response",
      response: reply instanceof TmuxCommandError ? reply.response : reply,
    });
  }

  // [LAW:no-silent-failure] Every line the parser could not read is observable
  // as 'protocol-error'; its kind decides what else it settles (see
  // ProtocolErrorMessage). The parser already recovered its own state before
  // calling this, so this method settles correlation state only.
  private handleProtocolError(error: ProtocolErrorMessage): void {
    if (error.kind === "terminator") {
      // A block that closed on a line the parser could not read.
      this.closeBlock(error);
      return;
    }
    this.answering?.deliverDue();
    switch (error.kind) {
      case "begin": {
        // No later reply can be matched to its command, so none is handed
        // to a caller: the connection ends, and the report is announced
        // first, as its cause. Its reason is this line's, quoted so a
        // trailing \r stays visible — no startup failure explains it better.
        // The transport closes after the end is committed, so its close
        // signal, even a synchronous one, changes nothing.
        this.announce(error);
        this.lostLine(`malformed %begin: ${JSON.stringify(error.line)}`);
        return;
      }
      case "line":
        this.announce(error);
        return;
    }
  }
}

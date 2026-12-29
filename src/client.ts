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

import type { ConnectionState } from "./connection-state.js";
import { DeliveryQueue, type BatchWrapper } from "./delivery-queue.js";
import {
  CountedLine,
  OpaqueLine,
  type BlockReply,
  type LineRefusal,
  type LineRequests,
  type WrittenLine,
} from "./command-line.js";
import { TmuxParser, type ReplyBlock } from "./protocol/parser.js";
import { stripTransportCR } from "./protocol/record.js";
import { parseCommandLine } from "./protocol/command-input.js";
import {
  commandLine,
  flowReplies,
  detachClient,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  sentinelOfReply,
} from "./protocol/encoder.js";
import type {
  CommandResponse,
  CommandResult,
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
import {
  CrossSessionLayoutRelay,
  releaseCrossSessionLayout,
} from "./cross-session-layout.js";
import {
  ClientSizeClaims,
  type ClientSizeClaim,
  type ClientSizeSurface,
} from "./client-size.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import { isControlGuard, isPaneOutput } from "./protocol/types.js";
import { uniqueToken } from "./token.js";
import type { TmuxTransport, SendResult } from "./transport/types.js";
import {
  TmuxCommandError,
  TmuxInvalidCommandError,
  TmuxStartupTimeoutError,
  TmuxProtocolError,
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
 * implement it. A shared connection returns null for changes that only
 * update this subscriber’s ownership.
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
  ): Promise<CommandResult>;
  unsubscribe(name: string): Promise<CommandResult>;
}

// ---------------------------------------------------------------------------
// Internal correlation state
// ---------------------------------------------------------------------------

// [LAW:types-are-the-program] Only a connecting client accumulates startup
// diagnostics. A draining client can still read replies, but cannot write.
type End = Exclude<
  Extract<ConnectionState, { status: "closed" }>,
  { reason: "refused" }
>;
type Phase =
  | { status: "connecting"; diagnostic?: string; refusal?: string }
  | Extract<ConnectionState, { status: "ready" | "closing" }>
  | End;

/** Whether a host can still hand out this client after its startup command. */
export type StartupState =
  | { readonly status: "pending" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "ended"; readonly reason: string | undefined };

function blockReply(block: ReplyBlock): BlockReply {
  const { terminator } = block;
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
  //   announced is delivered once the step has committed.
  private readonly delivery = new DeliveryQueue();
  private readonly betweenInputs: <T>(run: () => T) => T;
  private readonly emit = (msg: EmitterMessage): void => this.emitter.emit(msg);

  // [LAW:single-enforcer] Only tmux's first control block takes a line
  // from the FIFO. The parser owns each block until its terminator.
  private readonly pending: WrittenLine[] = [];
  private answering: WrittenLine | null = null;
  private linesNumbered = 0;
  private readonly writes: { text: string; line: WrittenLine }[] = [];

  private phase: Phase = { status: "connecting" };
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly startupWaiters = new Set<() => void>();

  /** [LAW:one-source-of-truth] The latest known outcome, including exits
   * that preceded listener registration or followed a successful wait. */
  get startupState(): StartupState {
    const state = this.phase;
    switch (state.status) {
      case "connecting":
        return { status: "pending" };
      case "ready":
        return state;
      case "closed":
        if (state.reason === "startup-error")
          return {
            status: "failed",
            reason: state.detail ?? "tmux refused startup",
          };
        return { status: "ended", reason: state.detail };
      case "closing":
        return { status: "ended", reason: state.detail };
    }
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
        if (
          this.phase.status === "closed" &&
          this.phase.reason === "startup-timeout"
        )
          throw new TmuxStartupTimeoutError();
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

  // [LAW:one-source-of-truth] All byte routing, topology, and bootstrap logic
  //   lives in TopologyRouter. Listings use request() to follow wire order.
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
      this,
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
        if (this.phase.status !== "closed") handle(arg);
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
      receive(this.closeBlock.bind(this)),
      (row) => sentinelOfReply([row], this.hasSentinelIdentity) !== null,
    );

    // [LAW:no-ambient-temporal-coupling] A reply lacking its beginning
    // can no longer be matched to the handshake or a written line. Commit
    // closure in the same step as the diagnostic before listeners can write.
    const orphanGuard = receive(
      ([line, error]: [string, ProtocolErrorMessage | undefined]) => {
        if (error !== undefined) this.announce(error);
        this.lostLine(`missing %begin before ${JSON.stringify(line)}`);
      },
    );
    this.parser.onOrphanGuard = (line, error) => orphanGuard([line, error]);
    // [LAW:no-silent-failure] Report unknown notifications during startup as
    //   they arrive. Other startup lines can explain why tmux refused its
    //   start, unless its reply already says why (see startupReplied).
    this.parser.onUnguardedLine = receive((line: string) => {
      if (this.phase.status !== "connecting" || line.startsWith("%")) {
        this.answering?.deliverDue();
        this.announce({ type: "unguarded-line", line });
      } else if (line !== "") {
        const previous = this.phase.diagnostic;
        line = latin1ToText(line);
        this.phase.diagnostic =
          previous === undefined ? line : `${previous}\n${line}`;
      }
    });

    const closed = (reason?: string) => {
      this.delivery.step(() =>
        this.endConnection(
          reason === undefined ? "exit" : "transport-error",
          reason,
        ),
      );
    };
    // [LAW:no-ambient-temporal-coupling] Finish parsing this input before
    //   taking more bytes or a close from a listener's synchronous send.
    //   Each parsed message retains its own delivery step.
    type Input = string | { readonly reason: string | undefined };
    const pending: Input[] = [];
    let busy = false;
    const flush = (): void => {
      busy = true;
      try {
        for (const next of pending) {
          if (typeof next !== "string") closed(next.reason);
          else if (this.phase.status !== "closed") this.parser.feed(next);
        }
      } finally {
        pending.length = 0;
        busy = false;
      }
    };
    const accept = (input: Input): void => {
      pending.push(input);
      if (!busy) flush();
    };
    // [LAW:no-ambient-temporal-coupling] Attaching or removing a sink
    //   can send a pane action. A synchronous reply must reach the
    //   parser after the attachment step commits, like any other read.
    this.betweenInputs = <T>(run: () => T): T => {
      if (busy) return run();
      busy = true;
      try {
        return run();
      } finally {
        busy = false;
        if (pending.length) flush();
      }
    };
    // [LAW:no-ambient-temporal-coupling] Register before a transport
    // can replay data or a close. All waiters share the same startup.
    this.deadline = setTimeout(() => {
      if (this.phase.status === "connecting")
        this.delivery.step(() =>
          this.stop("startup-timeout", new TmuxStartupTimeoutError().message),
        );
    }, TmuxStartupTimeoutError.timeoutMs);
    transport.onData(accept);
    transport.onClose((reason) => accept({ reason }));
  }

  // ---------------------------------------------------------------------------
  // TmuxConnection implementation
  // ---------------------------------------------------------------------------

  get connectionState(): ConnectionState {
    return this.phase.status === "connecting"
      ? { status: "connecting" }
      : this.phase;
  }

  // Plain command string in → response out, however many commands tmux runs
  // for it. No sendRaw escape hatch for callers.
  execute(command: string): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      this.writeLine(
        command,
        (lineNumber, identity) =>
          new OpaqueLine(
            lineNumber,
            identity,
            resolve,
            reject,
            flowReplies(command),
          ),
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
      (lineNumber, identity) =>
        new CountedLine(lineNumber, identity, sent, this.delivery),
    );
  }

  /**
   * Run each batch of this client's deliveries inside `wrapper` until the
   * returned function is called, which removes this registration alone.
   * Each step delivers its effects together. Separate notifications get
   * separate batches even in one read. Request answers due together share
   * a batch even when their replies span reads. Wrappers registered earlier
   * run outside later ones.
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
    const detach = this.betweenInputs(() =>
      this.router.attachBytesSink(sink, options),
    );
    return () => this.betweenInputs(detach);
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

  setSize(width: number, height: number): Promise<CommandResult> {
    return this.ownSize.setSize(width, height);
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResult> {
    return this.ownSize.setWindowSize(windowId, width, height);
  }

  clearWindowSize(windowId: number): Promise<CommandResult> {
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

  [releaseCrossSessionLayout](): Promise<void> {
    return this.crossSessionLayoutRelay.release();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle (not on TmuxConnection — callers that attach sinks don't need it)
  // ---------------------------------------------------------------------------

  close(): void {
    this.delivery.step(() => this.stop("disposed"));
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
  // and sends it. A refused line can never receive a reply.
  private writeLine(
    text: string,
    written: (lineNumber: number, identity: string) => WrittenLine,
  ): void {
    // [LAW:no-ambient-temporal-coupling] A listener may write again
    // inside send. Resolve the first send's admission before a nested
    // send can synchronously answer and take the first caller's place.
    // [LAW:no-ambient-temporal-coupling] A later command may contain the
    // previous line's word. Each new line has its own fresh identity.
    const identity = `${uniqueToken()}_${Math.random().toString(36).slice(2)}`;
    const next = { text, line: written(++this.linesNumbered, identity) };
    if (this.writes.push(next) > 1) return;
    try {
      for (const { text, line } of this.writes) {
        const refusal = this.send(text, line);
        if (refusal !== undefined)
          this.delivery.step(() => line.refuse(refusal));
      }
    } finally {
      this.writes.length = 0;
    }
  }

  private send(text: string, line: WrittenLine): LineRefusal | undefined {
    // The line is judged before the connection, as the WebSocket client and
    // the Electron renderer do, so a bad command gets one error type on
    // every TmuxConnection, open or closed.
    const command = parseCommandLine(text);
    if (command instanceof TmuxInvalidCommandError) return command;
    if (this.phase.status === "closed" || this.phase.status === "closing")
      return new TransportClosedError(this.phase.detail);
    if (this.phase.status === "connecting" && this.phase.refusal !== undefined)
      return new TransportClosedError(this.phase.refusal);
    // Queued BEFORE send: a synchronous transport (the mock's trampoline)
    // may deliver its %begin within send() and must find it in the FIFO.
    this.pending.push(line);
    // A refusal or throw after tmux began answering the line is moot: tmux
    // took it, and its replies answer it.
    try {
      // The `.ok` access stays inside this try: a transport returning a
      // non-SendResult value throws here too.
      const sent = this.transport.send(
        commandLine(command, line.lineNumber, line.sentinelIdentity),
      );
      if (sent.ok || !this.dropPending(line)) return undefined;
      if (!sent.closing) return new TransportSendError(sent.reason);
      // Before startup, the attach reply may still explain the refusal.
      if (this.phase.status === "connecting") this.phase.refusal = sent.reason;
      else this.delivery.step(() => this.drain("transport-error", sent.reason));
      return new TransportClosedError(sent.reason);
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

  // [LAW:one-source-of-truth] Terminal transitions settle the queue even
  // when transport.close() never reports back. Its callback can be synchronous.
  private stop(reason: End["reason"], detail?: string): void {
    if (this.phase.status === "closed") return;
    this.endConnection(reason, detail);
    this.transport.close();
  }

  // [LAW:no-ambient-temporal-coupling] tmux with wait-exit can deliver
  // whole reply blocks after %exit. Retire writes without losing those replies.
  private drain(reason: "exit" | "transport-error", detail?: string): void {
    const state = this.phase;
    if (
      state.status === "closed" ||
      (state.status === "closing" &&
        (state.reason === "exit" || reason !== "exit"))
    )
      return;
    const text =
      state.status === "connecting"
        ? (state.diagnostic ?? detail ?? state.refusal)
        : (detail ?? (state.status === "closing" ? state.detail : undefined));
    if (reason === "exit")
      this.announce(Object.freeze({ type: "exit", reason: text }));
    this.transition({ status: "closing", reason, detail: text });
  }

  private endConnection(reason: End["reason"], detail?: string): void {
    const state = this.phase;
    if (state.status === "closed") return;
    this.answering?.deliverDue();
    if (
      state.status === "connecting" &&
      (reason === "transport-error" || reason === "exit")
    )
      detail = state.diagnostic ?? detail ?? state.refusal;
    if (state.status === "closing" && state.reason === "exit") {
      if (reason !== "protocol-error") detail = state.detail;
      if (reason === "disposed") reason = "exit";
    } else {
      if (
        state.status === "closing" &&
        (reason === "exit" || reason === "disposed")
      ) {
        detail ??= state.detail;
        reason = "transport-error";
      }
      this.announce(Object.freeze({ type: "exit", reason: detail }));
    }
    this.parser.reset();
    this.router.onTransportClose();
    this.settlePendingOnClose(detail);
    this.transition({
      status: "closed",
      reason,
      ...(detail === undefined ? {} : { detail }),
    });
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
    const queued = this.pending.splice(0);
    line?.refuse(new TransportClosedError(reason));
    for (const written of queued) {
      written.refuse(new TransportClosedError(reason));
    }
  }

  // The first unsolicited reply belongs to the startup command. Later
  // flags-zero replies can also come from hooks (SPEC §5.5).
  private startupReplied(reply: BlockReply): void {
    if (this.phase.status !== "connecting") return;
    if (reply instanceof Error) {
      this.stop(
        reply instanceof TmuxProtocolError ? "protocol-error" : "startup-error",
        reply.message,
      );
      return;
    }
    if (this.phase.refusal !== undefined) {
      this.drain("transport-error", this.phase.refusal);
      return;
    }
    this.transition({ status: "ready" });
    this.router.onTransportReady((cmd) => this.execute(cmd));
  }

  private transition(next: Exclude<Phase, { status: "connecting" }>): void {
    const starting = this.phase.status === "connecting";
    this.phase = Object.freeze(next);
    if (starting) {
      clearTimeout(this.deadline);
      this.wakeStartupWaiters();
    }
    this.announce({ type: "connection-state", state: this.phase });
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
      if (!isControlGuard(msg)) this.answering?.deliverDue();
      else this.answering ??= this.pending.shift() ?? null;
      return;
    }
    if (msg.type === "end" || msg.type === "error") {
      // The parser reports orphan guards separately, with their raw line.
      return;
    }
    this.answering?.deliverDue();
    if (msg.type === "exit") {
      this.drain(
        "exit",
        msg.reason === undefined ? undefined : latin1ToText(msg.reason),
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
  private closeBlock(block: ReplyBlock): void {
    const { terminator } = block;
    const line = this.answering;
    if (line instanceof OpaqueLine) {
      const ambiguity = line.checkNextBlock(block);
      if (ambiguity !== undefined) {
        if (isControlGuard(block.begin)) line.flow?.next();
        this.announce({
          type: "protocol-error",
          kind: "terminator",
          commandNumber: ambiguity.commandNumber,
          line: ambiguity.line,
        });
        return;
      }
    }
    if (!isControlGuard(block.begin)) {
      const reply = blockReply(block);
      if (
        terminator.type === "protocol-error" &&
        this.phase.status !== "connecting"
      ) {
        this.announce(terminator);
        this.lostLine(
          `malformed unsolicited guard terminator: ${JSON.stringify(terminator.line)}`,
        );
        return;
      }
      this.announce(block.begin);
      this.announceUnsolicited(reply);
      this.announce(terminator);
      this.startupReplied(reply);
      return;
    }
    // tmux fails a sentinel's line, so a block closed by %end is a command's
    // reply even when its output reads as a sentinel's: a pane title can.
    const ended =
      terminator.type === "end"
        ? null
        : sentinelOfReply(block.output, this.hasSentinelIdentity);
    if (ended !== null) {
      if (terminator.type === "protocol-error") this.announce(terminator);
      if (
        line?.sentinelIdentity !== ended.identity ||
        line.lineNumber !== ended.lineNumber
      ) {
        this.lostLine(
          `tmux ended command line ${ended.lineNumber} ${answeringWhat(line)}`,
        );
        return;
      }
      line.end(block.begin);
      this.answering = null;
      return;
    }
    if (line !== null || terminator.type !== "protocol-error")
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
    const reply = blockReply(block);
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
        const event = flow.notices.get(stripTransportCR(row));
        if (event) this.handleMessage(event);
      }
    }
  }

  private readonly hasSentinelIdentity = (identity: string): boolean =>
    this.answering?.sentinelIdentity === identity ||
    this.pending.some((line) => line.sentinelIdentity === identity);

  // [LAW:no-silent-failure] tmux's replies no longer follow the lines this
  // client wrote: a sentinel's reply was lost, damaged or forged. No later
  // reply can be matched to its caller, so none is handed to one: the
  // connection ends, as on a malformed %begin.
  private lostLine(reason: string): void {
    this.stop("protocol-error", reason);
  }

  // [LAW:one-type-per-behavior] Every block tmux marks as not answering a
  // line this client wrote — the command line tmux was started with, a hook,
  // a background command — becomes one `unsolicited-response`; whether it
  // failed and what it said are in the response.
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
      this.announce(error);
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

// tests/helpers/fake-tmux-client.ts
//
// Deterministic stand-in for `TmuxClient` used by benches and unit tests that
// do not need a real tmux process. Structurally satisfies `TmuxConnection` —
// the PaneStream-shaped projection of the library's `TmuxClient` — so a
// `FakeTmuxClient` passes to `new PaneStream({ client })` with no cast.
//
// [LAW:one-source-of-truth] Event/message and CommandResponse shapes come
//   from the library — `OutputMessage`/`CommandResponse`/
//   `SubscriptionChangedMessage` are re-used as-is, never re-declared.
//   PaneStream consuming a real TmuxClient or a FakeTmuxClient sees
//   structurally identical data.
// [LAW:behavior-not-structure] The fake exposes the *behaviors* PaneStream
//   needs (state changes, byte arrivals, capture-pane round-trips,
//   subscribe/unsubscribe round-trips, subscription-changed delivery) — not
//   the internal structure of TmuxClient.
//
// Real TmuxClient surface NOT modeled here — the fake implements only the
// `TmuxConnection` projection PaneStream consumes. If a consumer needs another
// method from TmuxClient's public surface, add it here — never let a bench grow
// its own private fake.

// [LAW:one-way-deps] Browser-safe core only (see pane-stream.ts) — never the
// Node-coupled root entry.
import {
  ClientSizeClaims,
  type ClientSizeClaim,
} from "../../src/client-size.js";
import type { ConnectionState } from "../../src/connection-state.js";
import type { AttachOptions, BytesSink } from "../../src/pane-output.js";
import type { TmuxEventMap } from "../../src/emitter.js";
import {
  liveAdmission,
  SinkRegistry,
  serverScope,
} from "../../src/pane-output.js";
import { seedCaptureFooter } from "./seed-state.js";
import { SEED_STATE_FORMAT } from "../../src/window-terminal/engine/seed-builder.js";
import type {
  BeginMessage,
  OutputMessage,
  SubscriptionChangedMessage,
  CommandResponse,
  CommandResult,
  LayoutChangeMessage,
  WindowPaneChangedMessage,
  WindowAddMessage,
  WindowCloseMessage,
  UnlinkedWindowCloseMessage,
  WindowRenamedMessage,
  UnlinkedWindowRenamedMessage,
  PauseMessage,
  ContinueMessage,
  SessionChangedMessage,
} from "../../src/protocol/index.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  windowLayoutFields,
} from "../../src/protocol/index.js";

// The fake emits the subset of events PaneStream subscribes to. Pane-output
// events use the library's exact shape (paneId + `data: Uint8Array`) so
// PaneStream does not need a real-vs-fake adapter.
export type FakeOutputMessage = OutputMessage;

interface FakeConnectionStateMessage {
  readonly type: "connection-state";
  readonly state: ConnectionState;
}

interface FakeReconnectedMessage {
  readonly type: "reconnected";
}

/** The tmux notifications a window terminal follows, beyond pane bytes and sizes. */
export type FakeNotification =
  | TmuxEventMap["topology-error"]
  | LayoutChangeMessage
  | WindowPaneChangedMessage
  | WindowAddMessage
  | WindowCloseMessage
  | UnlinkedWindowCloseMessage
  | WindowRenamedMessage
  | UnlinkedWindowRenamedMessage
  | SessionChangedMessage
  | TmuxEventMap[
      | "session-window-changed"
      | "session-renamed"
      | "sessions-changed"]
  | PauseMessage
  | ContinueMessage;

export type FakeMessage =
  | FakeOutputMessage
  | FakeConnectionStateMessage
  | FakeReconnectedMessage
  | SubscriptionChangedMessage
  | BeginMessage
  | FakeNotification;

export type FakeMessageType = FakeMessage["type"];

/**
 * Subset of `FakeMessage` that flows through the emitter — pane bytes are
 * excluded, mirroring production's `EmitterMessage` (which `Exclude`s
 * `PaneOutputMessage`). Wildcard `'*'` listeners on a `FakeTmuxClient` see
 * only this type, so test code cannot accidentally exercise a byte-delivery
 * path that production does not have.
 *
 * [LAW:types-are-the-program] If a future bench test wants pane bytes, it
 * must call `attachBytesSink` — the wildcard surface refuses to carry
 * them, same as production.
 */
export type FakeEmitterMessage = Exclude<FakeMessage, FakeOutputMessage>;

type Handler<T> = (ev: T) => void;

/**
 * Synchronous-injection fake. All lifecycle is driven by test code; the fake
 * never runs timers of its own. This is what makes the bench deterministic.
 */
export class FakeTmuxClient {
  // [LAW:one-source-of-truth] connectionState mirrors the library union; no
  // bespoke "fake" lifecycle vocabulary.
  private currentState: ConnectionState = { status: "connecting" };

  // [LAW:single-enforcer] One listener registry; per-event lookups come from
  // here only, so test-only `inject()` and consumer-facing `on/off` cannot
  // diverge.
  private readonly listeners = new Map<
    FakeMessageType | "*",
    Set<Handler<FakeMessage>>
  >();

  // [LAW:single-enforcer] Same SinkRegistry as TmuxClient. `attachBytesSink`
  //   delegates to `sinks.attach`; `dispatch` calls `sinks.dispatch(msg,
  //   undefined)` — tests attach at serverScope so topology-based routing
  //   is not exercised.
  private readonly sinks = new SinkRegistry();
  // For `held()`: a token per sink attachment not since detached (one sink
  //   may be attached more than once), and the subscriptions issued and not
  //   since released.
  private readonly attachments = new Set<object>();
  private readonly subscriptions = new Set<string>();

  // Capture-pane invocation log + scriptable response handler. The log lets a
  // consumer assert re-mount churn on one stream issues exactly one capture;
  // the handler scripts the response payload.
  private readonly captureLog: string[] = [];
  // Every command `execute()` was called with, in order.
  private readonly commandLog: string[] = [];
  // Default: a blank pane, whose state reply is a whole one, as tmux's is.
  private captureHandler: (target: string) => string = (cmd) =>
    cmd.includes(SEED_STATE_FORMAT) ? seedCaptureFooter() : "";
  // Scriptable per-command failure. Returns an Error to REJECT `execute()` with
  // (modelling tmux's `%error`/transport failures), or `null` to resolve
  // normally. Both of PaneStream's tmux seams — the pane-size subscription
  // (`refresh-client -B …`) and the seed (`capture-pane`/`display-message`) —
  // flow through `execute()`, so this one knob drives both failure paths.
  // Default: never fail.
  private executeFailure: (command: string) => Error | null = () => null;
  private commandCounter = 0;
  private executeGate: (command: string) => Promise<void> | undefined = () =>
    undefined;
  private sizes = new ClientSizeClaims(
    (command) => this.execute(command),
    false,
  );
  private ownSize = this.sizes.claim();

  // Round-trip latency injected into `execute()`. A consumer varies this to
  // measure visibility-toggle / reconnect-burst timing against a known
  // simulated tmux response time. Default 0 = next-macrotask resolution.
  private roundTripMs = 0;

  // When the reply's `begin` is announced: with the reply, as `TmuxClient`
  // does; inside `execute()`, as a synchronous connection (the mock server,
  // the chaos transport) does; or never — a connection that breaks the order
  // `TerminalConnection` relies on.
  private beginAnnounced: "with-reply" | "in-execute" | "never" = "with-reply";

  // -------------------------------------------------------------------------
  // Public TmuxClient-shaped surface (subset)
  // -------------------------------------------------------------------------

  get connectionState(): ConnectionState {
    return this.currentState;
  }

  // The `on`/`off` overloads accept any `keyof TmuxEventMap` (matching the
  // library's `TmuxClient.on`/`off`) so a `FakeTmuxClient` structurally
  // satisfies `TmuxConnection`. The fake never dispatches event types outside
  // `FakeMessage`, so listeners registered for unmodeled events simply never
  // fire — a behavior-correct no-op for any test that doesn't `inject*` them.
  //
  // `TmuxEventMap` does not contain `'output'` or `'extended-output'`;
  // pane bytes flow through `attachBytesSink` only.
  // The wildcard `'*'` overload's handler argument is `FakeEmitterMessage`,
  // which excludes byte messages — same shape as production's
  // `EmitterMessage`. Test code cannot accidentally rely on wildcard byte
  // delivery that real clients refuse.
  on<K extends keyof TmuxEventMap>(
    type: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(type: "*", handler: Handler<FakeEmitterMessage>): void;
  on(type: string, handler: Handler<never>): void {
    const set = this.listeners.get(type as FakeMessageType) ?? new Set();
    set.add(handler as Handler<FakeMessage>);
    this.listeners.set(type as FakeMessageType, set);
  }

  off<K extends keyof TmuxEventMap>(
    type: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(type: "*", handler: Handler<FakeEmitterMessage>): void;
  off(type: string, handler: Handler<never>): void {
    this.listeners
      .get(type as FakeMessageType)
      ?.delete(handler as Handler<FakeMessage>);
  }

  /**
   * Mimics `TmuxClient.execute(cmd)` — used by PaneStream for capture-pane.
   * The `captureHandler` is the seam tests use to script payloads (e.g. a
   * fake scrollback dump), called once per command of a `a ; b` command line,
   * whose output is each command's in turn; `display-message` prints exactly
   * one line, as tmux's does. Resolution is scheduled via `setTimeout(...,
   * roundTripMs)` so every value (including 0) yields a single, deterministic
   * macrotask boundary between the call site and the response, and the
   * reply's `begin` is announced in that task before it resolves, as
   * `TmuxClient` does.
   */
  execute(command: string): Promise<CommandResponse> {
    this.commandLog.push(command);
    if (command.includes("capture-pane")) {
      this.captureLog.push(command);
    }
    const failure = this.executeFailure(command);
    const commandNumber = ++this.commandCounter;
    const announceBegin = (when: typeof this.beginAnnounced): void => {
      if (this.beginAnnounced !== when) return;
      this.dispatch({
        type: "begin",
        timestamp: Date.now(),
        commandNumber,
        flags: 1,
      });
    };
    announceBegin("in-execute");
    const reply = () =>
      new Promise<CommandResponse>((resolve, reject) => {
        setTimeout(() => {
          // [LAW:no-silent-failure] A scripted failure rejects — same shape as
          // TmuxClient.execute, which rejects with a typed error on %error /
          // transport loss. Resolution and rejection share the one macrotask
          // boundary so timing stays deterministic across both paths.
          announceBegin("with-reply");
          if (failure !== null) {
            reject(failure);
            return;
          }
          // [LAW:dataflow-not-control-flow] Compute the success payload only on
          // the path that consumes it — the failure path never needs it.
          // [LAW:no-silent-failure] A captureHandler that throws models a command
          // that failed to produce a body; reject (never let the throw escape the
          // timer as an unhandled exception, and never resolve a bogus body). This
          // keeps execute() total: it ALWAYS returns a promise that settles, like
          // the real TmuxClient.execute, which never throws synchronously.
          let output: string[];
          try {
            output = command.split(" ; ").flatMap((cmd) => {
              const payload = this.captureHandler(cmd);
              if (cmd.startsWith("display-message")) return [payload];
              return payload === "" ? [] : payload.split("\n");
            });
          } catch (err) {
            reject(
              err instanceof Error ? err : new Error("capture handler failed"),
            );
            return;
          }
          resolve({
            commandNumber,
            timestamp: Date.now(),
            output,
            success: true,
          });
        }, this.roundTripMs);
      });
    const gate = this.executeGate(command);
    return gate === undefined ? reply() : gate.then(reply);
  }

  // [LAW:single-enforcer] `execute()` is the fake's ONE command path, as it is
  //   `TmuxClient`'s: the subscription methods encode and go through it, so the
  //   command log and `setExecuteFailure` see subscriptions like any command.
  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResult> {
    this.subscriptions.add(name);
    return this.execute(refreshClientSubscribe(name, what, format));
  }

  unsubscribe(name: string): Promise<CommandResult> {
    this.subscriptions.delete(name);
    return this.execute(refreshClientUnsubscribe(name));
  }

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

  // [LAW:locality-or-seam] Pane bytes fan out via `sinks.dispatch` inside
  //   the fake's internal `dispatch` path — same shape as every other
  //   `TmuxConnection` implementation. `attachBytesSink` is the public entry.
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    const detach = this.sinks.attach(sink, options?.scope ?? serverScope);
    const attachment = {};
    this.attachments.add(attachment);
    return () => {
      this.attachments.delete(attachment);
      detach();
    };
  }

  close(): void {
    this.setConnectionState({ status: "closed", reason: "disposed" });
    this.listeners.clear();
    // tmux drops a control client's subscriptions with the client.
    this.subscriptions.clear();
  }

  // -------------------------------------------------------------------------
  // Test-only knobs (intentionally distinct names — the production surface
  // never grows a `setX` for these because they are environmental.)
  // -------------------------------------------------------------------------

  /** Drive a state transition. Idempotent — repeating the same state is a no-op. */
  setConnectionState(next: ConnectionState): void {
    if (sameState(this.currentState, next)) return;
    const previous = this.currentState;
    if (next.status !== "ready") {
      this.subscriptions.clear();
      if (previous.status === "ready") {
        this.sizes = new ClientSizeClaims(
          (command) => this.execute(command),
          false,
        );
        this.ownSize = this.sizes.claim();
      }
    }
    this.currentState = next;
    this.dispatch({ type: "connection-state", state: next });
    if (previous.status === "reconnecting" && next.status === "ready") {
      this.dispatch({ type: "reconnected" });
    }
  }

  /** Deliver the direct reader gap from pane or client-wide output suppression. */
  injectGap(paneId?: number): void {
    this.sinks.directGap(paneId);
  }

  /** Push a byte chunk as if tmux had emitted it for the given pane. */
  injectOutput(paneId: number, data: Uint8Array): void {
    this.dispatch({ type: "output", paneId, data });
  }

  /**
   * Push a `subscription-changed` event matching `SubscriptionChangedMessage`
   * exactly. Test code drives layout/size changes through this path; the fake
   * does not auto-emit on `subscribeRaw`.
   */
  injectSubscriptionChanged(
    name: string,
    paneId: number | null,
    value: string,
    opts: {
      readonly sessionId?: number | null;
      readonly windowId?: number | null;
      readonly windowIndex?: number | null;
    } = {},
  ): void {
    this.dispatch({
      type: "subscription-changed",
      name,
      sessionId: opts.sessionId ?? null,
      windowId: opts.windowId ?? null,
      windowIndex: opts.windowIndex ?? null,
      paneId,
      value,
    });
  }

  /**
   * Persistently script the response body for *all subsequent* capture-pane
   * calls. Callers set this once and call execute() many times — the
   * persistent shape is intentional. To change the response mid-bench, call
   * this method again.
   */
  setExecuteResponse(handler: (target: string) => string): void {
    this.captureHandler = handler;
  }

  /**
   * Script which `execute()` commands REJECT and with what error. The handler
   * receives the full command string and returns an `Error` to reject with, or
   * `null` to resolve normally. Match on the command prefix to target a seam —
   * `refresh-client -B` for the pane-size subscription, `capture-pane` /
   * `display-message` for the seed. Persistent, like `setExecuteResponse`.
   */
  /** Hold a submitted command's reply until the test opens its gate. */
  setExecuteGate(gate: (command: string) => Promise<void> | undefined): void {
    this.executeGate = gate;
  }

  setExecuteFailure(handler: (command: string) => Error | null): void {
    this.executeFailure = handler;
  }

  /** Every command `execute()` has been called with, in call order. */
  commands(): readonly string[] {
    return this.commandLog;
  }

  /** Set when a reply's `begin` is announced (default: with the reply). */
  setBeginAnnounced(when: "with-reply" | "in-execute" | "never"): void {
    this.beginAnnounced = when;
  }

  /** The command whose reply carries `commandNumber` (as its `begin` does). */
  commandNumbered(commandNumber: number): string {
    const command = this.commandLog[commandNumber - 1];
    if (command === undefined) throw new Error(`no command ${commandNumber}`);
    return command;
  }

  /**
   * The name of the most recent `refresh-client -B` subscription on `what`
   * (`%3`, `@1`, `%*`) — so a test can deliver `subscription-changed` under the
   * name the code under test chose, the way tmux matches it.
   */
  subscriptionNamed(what: string): string {
    const re = /^refresh-client -B '([^']*)':'([^']*)':/;
    for (let i = this.commandLog.length - 1; i >= 0; i--) {
      const m = re.exec(this.commandLog[i]);
      if (m !== null && m[2] === what) return m[1];
    }
    throw new Error(`no subscription on ${what} was issued`);
  }

  /**
   * What consumers still claim on this connection: a listener's event type
   * per listener (sorted), the sink attachments, and the subscriptions issued
   * and not since released, in the order issued.
   */
  held(): {
    readonly listeners: readonly string[];
    readonly sinks: number;
    readonly subscriptions: readonly string[];
  } {
    const listeners = [...this.listeners].flatMap(([type, set]) =>
      [...set].map(() => type),
    );
    return {
      listeners: listeners.sort(),
      sinks: this.attachments.size,
      subscriptions: [...this.subscriptions],
    };
  }

  /** Deliver a tmux notification as tmux would. */
  injectNotification(msg: FakeNotification): void {
    this.dispatch(msg);
  }

  /** Deliver `%layout-change` for `windowId`, layout fields derived as the parser derives them. */
  injectLayoutChange(
    windowId: number,
    windowLayout: string,
    windowVisibleLayout: string,
    windowFlags: string,
  ): void {
    this.dispatch({
      type: "layout-change",
      windowId,
      ...windowLayoutFields(windowLayout, windowVisibleLayout, windowFlags),
    });
  }

  capturePaneCount(): number {
    return this.captureLog.length;
  }

  /** Set round-trip latency (ms) for `execute()`. Used by attach + reconnect benches. */
  setRoundTripLatencyMs(ms: number): void {
    this.roundTripMs = ms;
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private dispatch(msg: FakeMessage): void {
    // [LAW:single-enforcer] Pane bytes flow exclusively through the sink
    //   registry — same channel discipline as `TmuxClient.handleMessage`
    //   and every bridge. The wildcard `'*'` listener (typed against
    //   `FakeEmitterMessage`) cannot reach byte messages, matching
    //   production where `EmitterMessage` excludes `PaneOutputMessage`.
    if (msg.type === "output") {
      this.sinks.dispatch(msg, undefined, liveAdmission);
      return;
    }
    this.listeners.get(msg.type)?.forEach((h) => h(msg));
    this.listeners.get("*")?.forEach((h) => h(msg));
  }
}

function sameState(a: ConnectionState, b: ConnectionState): boolean {
  if (a.status !== b.status) return false;
  if (a.status === "reconnecting" && b.status === "reconnecting") {
    return a.attempt === b.attempt && a.lastError === b.lastError;
  }
  if (a.status === "closed" && b.status === "closed") {
    return a.reason === b.reason;
  }
  return true;
}

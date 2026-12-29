import { parseCommandLine, TmuxInvalidCommandError } from "./command-input.js";
import { deliver, invoke, type Listener } from "./deliver.js";
import { parseSentinelWord } from "./encoder.js";

// [LAW:one-source-of-truth] Single interface defines all transport contracts.

/**
 * The outcome of a {@link TmuxTransport.send}.
 *
 * `ok: true` means the transport ACCEPTED the bytes for transmission — it is
 * not a delivery guarantee; a transport that dies after acceptance reports
 * that through `onClose`. `ok: false` means the transport already knows it
 * cannot deliver (invalid framing, closed, dead pipe, socket not open) and
 * `reason` says why.
 *
 * `closing` says whether the refusal is the transport ending. `true`: its
 * `onClose` has fired or will, and every later send is refused the same way —
 * a dead pipe stops only the writes, so output, `%exit` and replies already
 * owed may still arrive before the close. `false`: the transport is not
 * ending, such as when a socket is still connecting.
 *
 * [LAW:types-are-the-program] Send failure is a representable outcome, not an
 * exception convention: the compiler forces every implementation to state a
 * result, and forces no caller to guess whether a silent void succeeded.
 * [LAW:dataflow-not-control-flow] Variability lives in the returned value.
 */
export type SendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly closing: boolean };

/** The evidence reported when a control transport finishes. */
export type TransportClose =
  | { readonly kind: "closed" }
  | { readonly kind: "exit"; readonly code: number; readonly stderr?: string }
  | {
      readonly kind: "signal";
      readonly signal: string;
      readonly stderr?: string;
    }
  | {
      readonly kind: "websocket";
      readonly code?: number;
      readonly reason?: string;
    }
  | {
      readonly kind: "error";
      readonly operation: "spawn" | "read" | "write" | "close" | "transport";
      readonly cause: unknown;
    };

/**
 * Minimal transport interface for tmux control mode communication.
 *
 * Any environment (child_process, WebSocket, IPC) can implement this.
 * Intentionally avoids EventEmitter and Node streams for portability.
 */
export interface TmuxTransport {
  /**
   * Send one command line with optional trailing LF, or a bare LF to detach.
   * Also accepts the client's command and correlation sentinel as one packet.
   * Invalid framing refuses the send without stopping the transport.
   */
  send(command: string): SendResult;

  /** Register for incoming chunks, with buffered startup bytes replayed to the first listener. */
  onData(callback: (chunk: string) => void): void;

  /**
   * Register for termination after delivering pending input to existing data
   * listeners. Late registrations receive the recorded outcome.
   */
  onClose(callback: (end: TransportClose) => void): void;

  /**
   * Request disconnection from tmux. Further sends are refused immediately,
   * even if `onClose` reports the outcome later. Safe to call repeatedly or
   * after the transport has already closed.
   */
  close(): void;
}

type Refusal = Extract<SendResult, { ok: false }>;
type State =
  | { kind: "accepting" }
  | { kind: "draining"; refusal: Refusal }
  | { kind: "closed"; refusal: Refusal; end: TransportClose };

function commandBytes(command: string): string | Refusal {
  if (command === "\n") return command;
  const terminated = command.endsWith("\n");
  const body = terminated ? command.slice(0, -1) : command;
  const newline = body.indexOf("\n");
  const line = parseCommandLine(newline === -1 ? body : body.slice(0, newline));
  if (line instanceof TmuxInvalidCommandError)
    return { ok: false, reason: line.message, closing: false };
  if (
    newline !== -1 &&
    (!terminated || !parseSentinelWord(body.slice(newline + 1)))
  )
    return {
      ok: false,
      reason:
        "command refused: expected one line or a command with its correlation sentinel",
      closing: false,
    };
  return terminated ? command : `${command}\n`;
}

function causeDetail(cause: unknown): string {
  try {
    return cause instanceof Error ? cause.message : String(cause);
  } catch {
    return "unknown cause";
  }
}

// [LAW:types-are-the-program] Text can describe both a normal end and a failure.
export function describeTransportClose(end: TransportClose): {
  reason: "exit" | "transport-error";
  detail?: string;
} {
  switch (end.kind) {
    case "closed":
      return { reason: "exit" };
    case "exit":
      return end.code === 0
        ? { reason: "exit", detail: end.stderr || undefined }
        : {
            reason: "transport-error",
            detail: end.stderr || `tmux exited with code ${end.code}`,
          };
    case "signal":
      return {
        reason: "transport-error",
        detail: end.stderr || `tmux killed by ${end.signal}`,
      };
    case "websocket":
      // RFC 6455 §7.4.1 explicitly classifies code 1000 as normal closure.
      return end.code === 1000
        ? { reason: "exit", detail: end.reason || undefined }
        : {
            reason: "transport-error",
            detail:
              end.reason ||
              (end.code === undefined
                ? "websocket closed"
                : `code ${end.code}`),
          };
    case "error":
      return {
        reason: "transport-error",
        detail: `transport ${end.operation} failed: ${causeDetail(end.cause)}`,
      };
  }
}

function refusal(reason: string): Refusal {
  return { ok: false, reason, closing: true };
}

function refusalFromEnd(end: TransportClose): Refusal {
  const { detail } = describeTransportClose(end);
  return refusal(
    detail === undefined ? "transport closed" : `transport closed: ${detail}`,
  );
}

// [LAW:single-enforcer] Accept, drain and finish control bytes at the same
// boundary on every transport. A stop forbids writes before reads finish.
export function createTransportGate() {
  let state: State = { kind: "accepting" };
  const dataCallbacks: Listener<string>[] = [];
  let closeCallbacks: Listener<TransportClose>[] | undefined = [];
  const pending: string[] = [];
  let earlyCount = 0;
  let draining = false;
  let closeWaiting = false;

  function beginDrain(reason: string): { started: boolean; refusal: Refusal } {
    if (state.kind !== "accepting")
      return { started: false, refusal: state.refusal };
    const denied = refusal(reason);
    state = { kind: "draining", refusal: denied };
    return { started: true, refusal: denied };
  }

  function flush(): void {
    if (draining) return;
    if (dataCallbacks.length > 0) {
      // [LAW:no-ambient-temporal-coupling] Reentrant reads queue behind the
      // current chunk. The first listener alone receives pre-registration data.
      draining = true;
      for (let index = 0; index < pending.length; index++) {
        const chunk = pending[index];
        if (index < earlyCount) invoke(dataCallbacks[0], chunk);
        else deliver(dataCallbacks, chunk);
      }
      pending.length = 0;
      earlyCount = 0;
      draining = false;
    }
    if (state.kind !== "closed" || closeCallbacks === undefined) return;
    if (pending.length > 0) {
      // Preserve startup for a late reader until a close-only consumer
      // needs to be notified. Let paired registrations arrive in one turn.
      if (closeCallbacks.length > 0 && !closeWaiting) {
        closeWaiting = true;
        queueMicrotask(() => {
          if (dataCallbacks.length === 0) pending.length = 0;
          flush();
        });
      }
      return;
    }
    const callbacks = closeCallbacks;
    closeCallbacks = undefined;
    dataCallbacks.length = 0;
    deliver(callbacks, state.end);
  }

  return {
    get closed(): boolean {
      return state.kind === "closed";
    },
    prepare(command: string): string | SendResult {
      return state.kind === "accepting" ? commandBytes(command) : state.refusal;
    },
    beginDrain,
    stop(reason: string): boolean {
      return beginDrain(reason).started;
    },
    refusal(): SendResult | undefined {
      return state.kind === "accepting" ? undefined : state.refusal;
    },
    finish(end: TransportClose): void {
      if (state.kind === "closed") return;
      const priorRefusal =
        state.kind === "draining" ? state.refusal : undefined;
      state = {
        kind: "closed",
        refusal: priorRefusal ?? refusalFromEnd(end),
        end,
      };
      flush();
    },
    data(chunks: string | readonly string[]): void {
      if (state.kind === "closed") return;
      if (typeof chunks === "string") pending.push(chunks);
      else for (const chunk of chunks) pending.push(chunk);
      flush();
    },
    onData(callback: Listener<string>): void {
      if (state.kind === "closed" && pending.length === 0) return;
      if (dataCallbacks.length === 0) earlyCount = pending.length;
      dataCallbacks.push(callback);
      flush();
    },
    onClose(callback: Listener<TransportClose>): void {
      if (closeCallbacks !== undefined) {
        closeCallbacks.push(callback);
        flush();
      } else if (state.kind === "closed") invoke(callback, state.end);
    },
  };
}

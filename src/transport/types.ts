// src/transport/types.ts
// Transport interface for tmux control mode communication.
// Plain object contract — no EventEmitter, no Node streams.

// [LAW:one-source-of-truth] Single interface defines all transport contracts.

/**
 * The outcome of a {@link TmuxTransport.send}.
 *
 * `ok: true` means the transport ACCEPTED the bytes for transmission — it is
 * not a delivery guarantee; a transport that dies after acceptance reports
 * that through `onClose`. `ok: false` means the transport already knows it
 * cannot deliver (closed, dead pipe, socket not open) and `reason` says why.
 *
 * `closing` says whether the refusal is the transport ending. `true`: its
 * `onClose` has fired or will, and every later send is refused the same way —
 * a dead pipe stops only the writes, so output, `%exit` and replies already
 * owed may still arrive before the close. `false`: the transport is not
 * ending (a socket still connecting).
 *
 * [LAW:types-are-the-program] Send failure is a representable outcome, not an
 * exception convention: the compiler forces every implementation to state a
 * result, and forces no caller to guess whether a silent void succeeded.
 * [LAW:dataflow-not-control-flow] Variability lives in the returned value.
 */
export type SendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly closing: boolean };

/**
 * Minimal transport interface for tmux control mode communication.
 *
 * Any environment (child_process, WebSocket, IPC) can implement this.
 * Intentionally avoids EventEmitter and Node streams for portability.
 */
export interface TmuxTransport {
  /** Send a command string to tmux. Never throws; the result is the outcome. */
  send(command: string): SendResult;

  /** Register callback for incoming data chunks. */
  onData(callback: (chunk: string) => void): void;

  /** Register callback for transport close/error. */
  onClose(callback: (reason?: string) => void): void;

  /**
   * Request disconnection from tmux. Further sends are refused immediately,
   * even if `onClose` reports the outcome later. Safe to call repeatedly or
   * after the transport has already closed.
   */
  close(): void;
}

/**
 * Options for spawning a tmux child process.
 */
export interface SpawnOptions {
  /** Path to the tmux binary. */
  readonly tmuxPath?: string;

  /** Socket path — passed as `-L` (name) or `-S` (path) to tmux. */
  readonly socketPath?: string;

  /** Environment variables for the child process. */
  readonly env?: Record<string, string | undefined>;
}

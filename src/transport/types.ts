// src/transport/types.ts
// Transport interface for tmux control mode communication.
// Plain object contract — no EventEmitter, no Node streams.

export type {
  SendResult,
  TmuxTransport,
  TransportClose,
} from "../protocol/transport.js";

/**
 * Options for spawning a tmux child process.
 */
export type SpawnOptions = {
  /** Path to the tmux binary. */
  readonly tmuxPath?: string;

  /** Replacement environment. Defaults to the current process environment. */
  readonly env?: Record<string, string | undefined>;
} & (
  | {
      /** Name in tmux's socket directory, passed with `-L`. */
      readonly socketName: string;
      readonly socketPath?: never;
    }
  | {
      readonly socketName?: never;
      /** Filesystem path (absolute or relative), passed with `-S`. */
      readonly socketPath?: string;
    }
);

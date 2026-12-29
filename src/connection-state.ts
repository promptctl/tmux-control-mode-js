// src/connection-state.ts
// Unified ConnectionState shape — every TmuxClient-shaped class produces values
// of this exact union.

import type { PaneAction } from "./protocol/types.js";

// [LAW:one-source-of-truth] One declaration; transports map their internal
// state machines onto this shape. Consumers never see per-connector dialects.

/**
 * Lifecycle state for any `TmuxClient`-shaped class.
 *
 * - `connecting`    — pre-handshake. For spawn this spans the transport being
 *                     established AND tmux running the command it was
 *                     started with (SPEC.md §5). For the WebSocket connector
 *                     this is "pre-welcome".
 * - `ready`         — the startup command succeeded (or the WebSocket
 *                     bridge welcomed the peer).
 * - `closing`       — writes have ended. With tmux's wait-exit, commands
 *                     already sent may still deliver complete replies.
 * - `reconnecting`  — connector is between attempts (only emitted by
 *                     transports that auto-reconnect, currently WebSocket).
 * - `closed`        — no live connection, and no automatic transition leaves
 *                     this state. The `reason` distinguishes consumer-
 *                     initiated close (`disposed`) from clean transport exit
 *                     (`exit`), from a server's refusal (`refused`, which
 *                     carries the server's account as `error`) and from
 *                     errors during startup, framing or transport.
 *                     A connector with an explicit connect() can start
 *                     another attempt. A native client cannot reopen.
 *
 * For a native client, detail preserves the UTF-8 diagnostic for observers
 * that missed exit. The reason classifies the end independently of this
 * text. For instance a pipe can fail after tmux reported "detached".
 */
export type ConnectionState =
  | { readonly status: "connecting" }
  | { readonly status: "ready" }
  | {
      readonly status: "closing";
      readonly reason: "exit" | "transport-error";
      readonly detail?: string;
    }
  | {
      readonly status: "reconnecting";
      readonly attempt: number;
      readonly lastError?: Error;
    }
  | {
      readonly status: "closed";
      readonly reason:
        | "exit"
        | "transport-error"
        | "disposed"
        | "startup-timeout"
        | "startup-error"
        | "protocol-error";
      readonly detail?: string;
    }
  | {
      readonly status: "closed";
      /** The server refused this connection for good (the WebSocket bridge's
       *  auth denial, or a `createClient` that names a target that does not
       *  exist), so no retry was made: one would be refused again. */
      readonly reason: "refused";
      /** The server's account of the refusal: the WebSocket bridge's fatal
       *  error (`BRIDGE_AUTH_DENIED`, `BRIDGE_REFUSED`), or its close's
       *  reason when no fatal frame arrived. */
      readonly error: Error;
    };

/**
 * Synthetic lifecycle messages emitted through the same `TypedEmitter` that
 * carries parsed tmux notifications. These are NOT parsed from tmux output —
 * client classes synthesize them as their connection state changes.
 *
 * [LAW:locality-or-seam] These live alongside `ConnectionState`, outside the
 * pure `src/protocol/` boundary, because they're a client/transport concern,
 * not a wire-protocol concern.
 */
export interface ConnectionStateMessage {
  readonly type: "connection-state";
  readonly state: ConnectionState;
}

export interface ReconnectedMessage {
  readonly type: "reconnected";
}

/**
 * A failed topology query, automatic flow action or loss of pane output.
 * A failed command preserves its rejection as `cause`. An output-loss
 * error accounts for bytes the router could not deliver.
 */
export type TopologyError = Error &
  (
    | { readonly kind: "bootstrap" }
    | { readonly kind: "window-refresh"; readonly windowId: number }
    | { readonly kind: "pane-lookup"; readonly paneId: number }
    | {
        readonly kind: "flow";
        readonly paneId: number;
        readonly action: PaneAction;
      }
    | {
        readonly kind: "output-loss";
        readonly reason: "overflow" | "unresolved" | "disconnect" | "close";
        readonly bytes: number;
      }
  );

/**
 * A router failure that could otherwise leave a reader mistaking missing
 * output for a quiet pane. A failed query is non-terminal and may recover
 * on a later topology event or scoped attach.
 *
 * [LAW:no-silent-failure] The failure is surfaced, not swallowed.
 *   [LAW:effects-at-boundaries] The router (pure substrate) describes the
 *   failure through an injected seam; the transport adapter (which owns the
 *   emitter) performs this emission.
 */
export interface TopologyErrorMessage {
  readonly type: "topology-error";
  readonly error: TopologyError;
}

/**
 * Structural equality for `ConnectionState` values. Used by client
 * implementations to make `setConnectionState` idempotent — a transition to
 * the same effective state is a no-op and emits no event.
 *
 * [LAW:one-source-of-truth] Equality lives here so every connector compares
 * states the same way.
 */
export function sameConnectionState(
  a: ConnectionState,
  b: ConnectionState,
): boolean {
  if (a.status !== b.status) return false;
  if (a.status === "reconnecting" && b.status === "reconnecting") {
    return a.attempt === b.attempt && a.lastError === b.lastError;
  }
  if (a.status === "closing" && b.status === "closing")
    return a.reason === b.reason && a.detail === b.detail;
  if (a.status === "closed" && b.status === "closed") {
    return a.reason === "refused" && b.reason === "refused"
      ? a.error === b.error
      : a.reason !== "refused" &&
          b.reason !== "refused" &&
          a.reason === b.reason &&
          a.detail === b.detail;
  }
  return true;
}

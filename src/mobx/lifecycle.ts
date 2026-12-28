// src/mobx/lifecycle.ts
// The model's life: starting, live with the facts read once at startup, then
// closed, and why.

import type { TmuxConnection } from "../client.js";
import {
  checkTmuxVersion,
  getOwnClient,
  getServerPid,
  type OwnClient,
} from "../commands/index.js";
import type { ConnectionState } from "../connection-state.js";
import { asError } from "../errors.js";
import { CLIENT_LOOP_MIN_VERSION, type TmuxVersion } from "../tmux-compat.js";

/** The facts that never change, read from replies at startup. */
export interface Startup {
  readonly version: TmuxVersion;
  readonly pid: number;
  readonly own: OwnClient;
}

/** Why the model closed. Saved previews expose the interruption. */
export type ClosedConnection =
  /** The core's connection closed (see `ConnectionState`). */
  | Extract<ConnectionState, { readonly status: "closed" }>
  /** The server's tmux is older than the model reads. */
  | {
      readonly status: "closed";
      readonly reason: "tmux-version";
      readonly required: TmuxVersion;
      readonly actual: TmuxVersion;
    }
  /** tmux did not answer a startup read with what it asks for. */
  | {
      readonly status: "closed";
      readonly reason: "startup";
      readonly error: Error;
    };

type Closing = Extract<ConnectionState, { readonly status: "closing" }>;

// [LAW:one-source-of-truth] The exit diagnostic belongs to the connection.
// Both the primary and an individual session watcher can lose coverage
// before their last command has finished draining.
export function connectionError(state: Closing | ClosedConnection): Error {
  if ("error" in state) return state.error;
  const detail = "detail" in state && state.detail;
  return new Error(detail || "tmux watcher ended (" + state.reason + ")");
}

/** The model's connection. */
export type ServerConnection =
  /** Until tmux answers the startup reads. */
  | { readonly status: "connecting" }
  | { readonly status: "ready" }
  /** Live observation has ended. Pending replies can still arrive. */
  | Closing
  | ClosedConnection;

/** The model's life, of which its connection is the public face. */
export type Lifecycle =
  | { readonly phase: "starting" }
  | { readonly phase: "live"; readonly startup: Startup }
  | { readonly phase: "closing"; readonly connection: Closing }
  | { readonly phase: "closed"; readonly connection: ClosedConnection };

/** Where a lifecycle can go: live once tmux answers, or closed. */
export type Settled = Exclude<Lifecycle, { readonly phase: "starting" }>;

/**
 * The lifecycle `from` moves to on `to`: a model goes live only from
 * starting, and the first close is its close, so a closed one stays as it
 * closed.
 */
// [LAW:single-enforcer] The one rule of which moves the model's life makes.
export function advance(from: Lifecycle, to: Settled): Lifecycle {
  const legal =
    from.phase === "starting" ||
    (from.phase === "live" && to.phase === "closing") ||
    (from.phase !== "closed" && to.phase === "closed");
  return legal ? to : from;
}

export function connectionOf(lifecycle: Lifecycle): ServerConnection {
  switch (lifecycle.phase) {
    case "starting":
      return { status: "connecting" };
    case "live":
      return { status: "ready" };
    case "closing":
    case "closed":
      return lifecycle.connection;
  }
}

/**
 * The startup reads, in order: the version, checked against the model's
 * floor before anything else is asked, then the model's own client and the
 * server's pid.
 */
export async function readStartup(client: TmuxConnection): Promise<Settled> {
  try {
    const check = await checkTmuxVersion(client, CLIENT_LOOP_MIN_VERSION);
    if (check.kind === "short") {
      return {
        phase: "closed",
        connection: {
          status: "closed",
          reason: "tmux-version",
          required: check.required,
          actual: check.actual,
        },
      };
    }
    const own = await getOwnClient(client);
    const pid = await getServerPid(client);
    return { phase: "live", startup: { version: check.version, own, pid } };
  } catch (error) {
    return {
      phase: "closed",
      connection: {
        status: "closed",
        reason: "startup",
        error: asError(error),
      },
    };
  }
}

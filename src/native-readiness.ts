import type { TmuxClient } from "./client.js";
import { TransportClosedError } from "./errors.js";

// [LAW:single-enforcer] A native operation or launch receipt needs a live attachment.
export function requireReady(connection: TmuxClient): TmuxClient {
  const state = connection.startupState;
  if (state.status !== "ready")
    throw new TransportClosedError(
      state.status === "ended" ? state.reason : undefined,
    );
  return connection;
}

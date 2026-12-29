import type { TmuxConnection } from "../../client.js";
import { successfulResult } from "../../errors.js";
import type { TerminalSink } from "./terminal-sink.js";
import { sendKeyBytes } from "../../commands/index.js";

// [LAW:single-enforcer] A bridge may queue commands across an outage.
// A keystroke answers the picture on this connection, so decide and
// dispatch in the same turn, before the command can enter that queue.
export function terminalInput(
  connection: TmuxConnection,
  paneId: number,
  current: () => TerminalSink | undefined,
  onError: (cause: unknown) => void,
) {
  return (bytes: Uint8Array) => {
    const sink = current();
    if (
      connection.connectionState.status !== "ready" ||
      !sink ||
      sink.seedPending
    ) {
      onError(new Error(`Input refused for %${paneId}: wait for a live view`));
      return;
    }
    void sendKeyBytes(connection, paneId, bytes)
      .then(successfulResult)
      .catch(onError);
  };
}

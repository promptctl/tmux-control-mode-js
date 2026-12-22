import type { TmuxConnection } from "../../client.js";
import { sendKeyBytes } from "../../commands/index.js";

// [LAW:single-enforcer] A bridge may queue commands across an outage.
// A keystroke answers the picture on this connection, so decide and
// dispatch in the same turn, before the command can enter that queue.
export function terminalInput(
  connection: TmuxConnection,
  paneId: number,
  live: () => boolean,
  onError: (cause: unknown) => void,
) {
  return (bytes: Uint8Array) => {
    if (connection.connectionState.status !== "ready" || !live()) {
      onError(new Error(`Input refused for %${paneId}: wait for a live view`));
      return;
    }
    void sendKeyBytes(connection, paneId, bytes).catch(onError);
  };
}

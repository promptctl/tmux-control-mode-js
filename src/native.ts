import { type TmuxClient } from "./client.js";
import { TransportClosedError } from "./errors.js";
import { exec, type Words } from "./native-command.js";
import { subscribe, type Notifications } from "./native-events.js";
import { rows, type Fields, type Row } from "./rows.js";
import { attachNative, type Watcher } from "./watch-server.js";
import {
  watchFormat as observeFormat,
  type FormatState,
  type FormatQuery,
  type Watch,
} from "./watch-format.js";
import type { SpawnOptions } from "./transport/types.js";

export interface ConnectOptions extends SpawnOptions {
  /** Native attach-session -t target. Omit to let tmux choose. */
  readonly session?: string;
}

// [LAW:types-are-the-program] Spreading a client copies its methods and
// loses its association with the underlying control connection.
declare class IssuedClient {
  private readonly issuedClient: never;
}
export type Client = ConnectionMethods & IssuedClient;
interface ConnectionMethods {
  exec(command: string | Words): Promise<readonly string[]>;
  rows<F extends Fields>(listing: Words, fields: F): Promise<readonly Row<F>[]>;
  on<K extends keyof Notifications>(
    event: K,
    listener: (value: Notifications[K]) => void,
  ): () => void;
  close(): void;
}

// [LAW:types-are-the-program] A checked operation needs the original
// connection. A copy of the four public methods cannot supply it.
const connections = new WeakMap<Client, Watcher>();
export function connectionFor(client: Client): Watcher {
  const connection = connections.get(client);
  if (!connection)
    throw new TypeError("Expected the client returned by connect()");
  return ready(connection);
}

export function ready<T extends TmuxClient>(connection: T): T {
  const state = connection.startupState;
  if (state.status !== "ready")
    throw new TransportClosedError(
      state.status === "ended" ? state.reason : undefined,
    );
  return connection;
}

export async function connect(options: ConnectOptions = {}): Promise<Client> {
  const connection = await attachNative(options);
  const subscriptions = new Set<() => void>();
  function dispose() {
    for (const off of subscriptions) off();
  }
  // Wildcard delivery follows all typed listeners, including exit itself.
  connection.on("*", (message) => {
    if (message.type === "exit") dispose();
  });
  const client: ConnectionMethods = {
    async exec(command) {
      return exec(ready(connection), command);
    },
    async rows(listing, fields) {
      return rows(ready(connection), listing, fields);
    },
    on(event, listener) {
      const unsubscribe = subscribe(ready(connection), event, listener);
      const off = () => {
        if (subscriptions.delete(off)) unsubscribe();
      };
      subscriptions.add(off);
      return off;
    },
    close() {
      dispose();
      connection.close();
    },
  };
  const issued = Object.freeze(client) as Client;
  connections.set(issued, connection);
  return issued;
}

/** Observe on the original attachment, without switching sessions. */
export function watchFormat(
  client: Client,
  query: FormatQuery,
  listener: (state: FormatState) => void,
): Watch {
  return observeFormat(connectionFor(client), query, listener);
}

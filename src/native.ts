import type { TmuxClient } from "./client.js";
import { exec, type Words } from "./native-command.js";
import { NotificationListeners, type Notifications } from "./native-events.js";
import { requireReady } from "./native-readiness.js";
import {
  launchInTarget,
  listPaneSnapshots,
  type LaunchOptions,
  type PaneSnapshot,
} from "./panes.js";
import { rows, type Fields, type Row } from "./rows.js";
import {
  attachNative,
  type NativeConnectOptions as ConnectOptions,
} from "./watch-server.js";
import {
  watchFormat as observeFormat,
  type FormatState,
  type FormatQuery,
  type Watch,
} from "./watch-format.js";

export type { ConnectOptions };

export type Client = NativeClient;

// [LAW:types-are-the-program] Only the issued client holds the connection.
class NativeClient {
  readonly #connection: TmuxClient;
  readonly #subscriptions = new NotificationListeners();

  constructor(connection: TmuxClient) {
    this.#connection = connection;
    // Wildcard delivery follows all typed listeners, including exit itself.
    connection.on("*", (message) => {
      if (message.type === "exit") this.#subscriptions.dispose();
    });
  }

  readonly exec = async (command: string | Words): Promise<readonly string[]> =>
    exec(requireReady(this.#connection), command);

  readonly rows = async <F extends Fields>(
    listing: Words,
    fields: F,
  ): Promise<readonly Row<F>[]> =>
    rows(requireReady(this.#connection), listing, fields);

  readonly on = <K extends keyof Notifications>(
    event: K,
    listener: (value: Notifications[K]) => void,
  ): (() => void) =>
    this.#subscriptions.on(requireReady(this.#connection), event, listener);

  /** List every pane by default, with a separate snapshot for each window link. */
  panes(
    this: Client,
    args?: readonly string[],
    formats?: undefined,
  ): Promise<readonly PaneSnapshot[]>;
  panes<F extends Fields>(
    this: Client,
    args: readonly string[] | undefined,
    formats: F,
  ): Promise<readonly (PaneSnapshot & { readonly fields: Row<F> })[]>;
  async panes(
    this: Client,
    args?: readonly string[],
    formats?: Fields,
  ): Promise<readonly PaneSnapshot[]> {
    return listPaneSnapshots(requireReady(this.#connection), args, formats);
  }

  /** Start a program in the named session with its exit retained by tmux. */
  async launch(this: Client, options: LaunchOptions): Promise<PaneSnapshot> {
    return launchInTarget(requireReady(this.#connection), options);
  }

  /** Observe on the original attachment, without switching sessions. */
  watchFormat(
    this: Client,
    query: FormatQuery,
    listener: (state: FormatState) => void,
  ): Watch {
    return observeFormat(requireReady(this.#connection), query, listener);
  }

  readonly close = (): void => {
    this.#subscriptions.dispose();
    this.#connection.close();
  };
}

export async function connect(options: ConnectOptions = {}): Promise<Client> {
  const client = new NativeClient(await attachNative(options));
  Object.freeze(client);
  return client;
}

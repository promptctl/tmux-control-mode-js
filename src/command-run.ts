import type { TmuxConnection } from "./client.js";
import {
  closeWindow,
  newWindow,
  onConnectionEnd,
  waitForPaneExit,
  WindowSetupError,
  type NewWindowPlacement,
  type PaneExit,
  type PaneProcess,
} from "./commands/index.js";
import { successfulReply } from "./errors.js";
import { readPaneText } from "./pane-screen.js";
import { inDirectory } from "./protocol/encoder.js";
import type { NewWindowResult } from "./protocol/types.js";

export type StartCommandOptions = NewWindowPlacement &
  Omit<PaneProcess, "cwd"> & {
    readonly command: NonNullable<PaneProcess["command"]>;
  } & (
    | { readonly cwd?: string; readonly requireCwd?: never }
    | {
        readonly cwd?: never;
        /** Require this directory on the tmux host (env -C). */
        readonly requireCwd: string;
      }
  );

export interface CommandRun extends NewWindowResult {
  readonly sessionId: number;
  /** Wait for the retained exit. Canceling stops only this wait. */
  wait(options?: { signal?: AbortSignal }): Promise<PaneExit>;
  /** Read the pane's current text including available scrollback. */
  readText(): Promise<string>;
  /** Destroy the whole window, including every link and any running processes. */
  closeWindow(): Promise<void>;
}

// [LAW:no-shared-mutable-globals] One lifetime per connection. The client
// holds no references to the jobs, even if none of them is ever awaited.
const lifetimes = new WeakMap<TmuxConnection, () => void>();

function commandLifetime(client: TmuxConnection) {
  const ready = client.connectionState;
  if (ready.status !== "ready")
    throw new Error("Starting a command requires a ready connection");
  if (client.connectionState !== ready)
    throw new Error("startCommand requires a stable connectionState");
  const existing = lifetimes.get(client);
  if (existing) {
    existing();
    return existing;
  }
  // [LAW:no-ambient-temporal-coupling] An earlier disconnect listener
  // can call us before retirement. After reconnect, ready alone would
  // let the old receipt kill a new server's window with the same ID.
  function requireCurrent() {
    if (
      client.connectionState !== ready ||
      lifetimes.get(client) !== requireCurrent
    )
      throw new Error("The command's connection ended");
  }
  const stop = onConnectionEnd(client, () => {
    lifetimes.delete(client);
    stop();
  });
  lifetimes.set(client, requireCurrent);
  return requireCurrent;
}

/** Start a command in a new retained window on tmux 3.6+. The caller owns it.
 * Custom adapters must retain one ready state object per connection. */
export async function startCommand(
  client: TmuxConnection,
  {
    sessionId,
    command,
    select,
    cwd,
    requireCwd,
    environment,
  }: StartCommandOptions,
): Promise<CommandRun> {
  if (command === undefined)
    throw new TypeError("startCommand requires a command");
  if (cwd !== undefined && requireCwd !== undefined)
    throw new TypeError("Choose either cwd or requireCwd");
  const current = commandLifetime(client);
  const created = await newWindow(client, {
    sessionId,
    command:
      requireCwd === undefined ? command : inDirectory(requireCwd, command),
    select,
    cwd,
    environment,
    keepOnExit: "always",
  });
  try {
    current();
  } catch (cause) {
    throw new WindowSetupError(created, cause);
  }

  // [LAW:composability] The final pane can be different from the one
  // created during setup. Every operation uses the launch receipt.
  const { paneId, windowId } = created;
  return {
    sessionId,
    windowId,
    paneId,
    async wait({ signal } = {}) {
      current();
      return waitForPaneExit(client, paneId, { signal });
    },
    async readText() {
      current();
      const text = await readPaneText(client, paneId, { history: "all" });
      current();
      return text;
    },
    async closeWindow() {
      current();
      successfulReply(await closeWindow(client, windowId));
    },
  };
}

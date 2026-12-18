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
import {
  originOf,
  selection,
  type FromWatcher,
  type PaneSelection,
} from "./pane-origin.js";
import {
  inDirectory,
  linkWindow,
  type PaneLocation,
} from "./protocol/encoder.js";
import type { NewWindowResult } from "./protocol/types.js";

export interface StartCommandOptions extends NewWindowPlacement, PaneProcess {
  readonly command: NonNullable<PaneProcess["command"]>;
  // Keep this interface extensible as for NewWindowOptions.
  /** Require this absolute directory on the tmux host. Exclusive with cwd. */
  readonly requireCwd?: string;
}

export interface CommandRun<
  L extends PaneLocation = PaneLocation,
> extends NewWindowResult {
  readonly sessionId: number;
  /** Wait for the retained exit. Canceling stops only this wait. */
  wait(options?: { signal?: AbortSignal }): Promise<PaneExit>;
  /** Read the pane's current text including available scrollback. */
  readText(): Promise<string>;
  /** Share the existing window without selecting it. Session IDs are local to this server. */
  linkWindow(sessionId: number): Promise<L>;
  /** Destroy the whole window, including every link and any running processes. */
  closeWindow(): Promise<void>;
}

// [LAW:types-are-the-program] Give declaration emit a public name for
// the intersection so inferred exports preserve the private selection brand.
export type WatcherCommandRun = CommandRun<PaneSelection> & PaneSelection;

/** tmux confirmed the link before disconnect. IDs belong to the original server. */
export class WindowLinkSetupError extends Error {
  constructor(
    readonly linked: PaneLocation,
    cause: unknown,
  ) {
    super(
      `Linked window ${linked.windowId} to session ${linked.sessionId} on the original server before disconnect`,
      { cause },
    );
    this.name = "WindowLinkSetupError";
  }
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
  if (existing) return existing;
  const origin = originOf(client);
  // [LAW:no-ambient-temporal-coupling] An earlier disconnect listener
  // can call us before retirement. After reconnect, ready alone would
  // let the old receipt kill a new server's window with the same ID.
  function requireCurrent() {
    origin?.requireOrigin();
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
export function startCommand(
  client: TmuxConnection & FromWatcher,
  options: StartCommandOptions,
): Promise<WatcherCommandRun>;
export function startCommand(
  client: TmuxConnection,
  options: StartCommandOptions,
): Promise<CommandRun>;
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
  current();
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
  const job: CommandRun = {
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
    async linkWindow(destinationId) {
      current();
      const command = linkWindow(
        { sessionId, windowId, paneId },
        destinationId,
      );
      const { output } = successfulReply(await client.execute(command));
      if (output.length)
        throw new Error(
          `Cannot link window ${windowId} to session ${destinationId}: missing source or destination, duplicate link or grouped destination`,
        );
      const location = { sessionId: destinationId, windowId, paneId };
      // [LAW:no-silent-failure] Preserve confirmed creation without
      // issuing a selection on a retired connection.
      try {
        current();
      } catch (cause) {
        throw new WindowLinkSetupError(location, cause);
      }
      return selection(client, location) ?? location;
    },
    async closeWindow() {
      current();
      successfulReply(await closeWindow(client, windowId));
    },
  };
  return selection(client, job) ?? job;
}

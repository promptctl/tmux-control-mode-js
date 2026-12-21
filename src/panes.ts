import { type Client, connectionFor } from "./native.js";
import type { PaneId, SessionId, WindowId } from "./native-events.js";
import type { Words } from "./native-command.js";
import type { Row } from "./rows.js";
import {
  newWindow,
  sendToPaneOnly,
  unlinkWindow,
  waitForPaneExit,
  WindowSetupError,
} from "./commands/index.js";
import { readPaneText, type PaneTextOptions } from "./pane-screen.js";
import {
  bindPane,
  type IssuedPane,
  paneSelection,
  selectedClient,
  selection,
} from "./pane-origin.js";

import { inDirectory } from "./protocol/encoder.js";
import {
  PROCESS_FIELDS,
  readProcessReport,
  type PaneExit,
} from "./protocol/pane-process.js";
import { parseUint } from "./protocol/uint.js";
import {
  parseSigilId,
  sessionIdOf,
  windowIdOf,
  paneIdOf,
} from "./protocol/targets.js";
import type { NewWindowResult } from "./protocol/types.js";
import type { Watcher } from "./watch-server.js";

interface Address {
  readonly session_id: SessionId;
  readonly window_id: WindowId;
  readonly pane_id: PaneId;
}

/** One location at the time of the listing. The same pane may have several. */
export type Pane = PaneSnapshot & IssuedPane;
interface PaneSnapshot extends Address {
  readonly window_index: number;
  readonly pane_current_path: string | null;
  readonly pane_current_command: string | null;
  readonly exit: PaneExit | null;
  readText(this: Pane, options?: PaneTextOptions): Promise<string>;
  sendOnly(
    this: Pane,
    text: string,
    options?: { enter?: boolean },
  ): Promise<void>;
  waitForPaneExit(
    this: Pane,
    options?: { signal?: AbortSignal },
  ): Promise<PaneExit>;
  unlinkWindow(this: Pane): Promise<void>;
}

const fields = {
  session: "#{session_id}",
  window: "#{window_id}",
  index: "#{window_index}",
  pane: "#{pane_id}",
  path: "#{pane_current_path}",
  command: "#{pane_current_command}",
  dead: PROCESS_FIELDS[0],
  pid: PROCESS_FIELDS[1],
  status: PROCESS_FIELDS[2],
  signal: PROCESS_FIELDS[3],
};

function address(
  sessionId: number,
  { windowId, paneId }: NewWindowResult,
): Address {
  return {
    session_id: sessionIdOf(sessionId),
    window_id: windowIdOf(windowId),
    pane_id: paneIdOf(paneId),
  };
}

// [LAW:parse-dont-validate] The location and its process evidence come
// from the same record. A missing field must never select resource zero.
function snapshot(connection: Watcher, row: Row<typeof fields>): Pane {
  const sessionId = parseSigilId("$", row.session);
  const windowId = parseSigilId("@", row.window);
  const paneId = parseSigilId("%", row.pane);
  const index = parseUint(row.index);
  const report = readProcessReport([row.dead, row.pid, row.status, row.signal]);
  if (
    sessionId === undefined ||
    windowId === undefined ||
    paneId === undefined ||
    index === undefined ||
    !report
  )
    throw new Error(
      "Invalid pane location or process evidence from list-panes",
    );
  const location = selection(connection, {
    sessionId,
    windowId,
    paneId,
    windowIndex: index,
  });
  if (!location) throw new TypeError("Expected a connected tmux observer");
  const pane: PaneSnapshot = {
    ...address(sessionId, location),
    window_index: index,
    pane_current_path: row.path || null,
    pane_current_command: row.command || null,
    exit: report.exit && Object.freeze(report.exit),
    async readText(options) {
      const at = paneSelection(this);
      return readPaneText(selectedClient(at), at, options);
    },
    async sendOnly(text, options) {
      return sendToPaneOnly(paneSelection(this), text, options);
    },
    async waitForPaneExit(options) {
      const at = paneSelection(this);
      return waitForPaneExit(selectedClient(at), at, options);
    },
    async unlinkWindow() {
      return unlinkWindow(paneSelection(this));
    },
  };
  return bindPane(pane, location);
}

export async function panes(client: Client): Promise<readonly Pane[]> {
  const connection = connectionFor(client);
  const result = await client.rows(["list-panes", "-a"], fields);
  return result.map((row) => snapshot(connection, row));
}

export interface LaunchOptions {
  readonly session: string;
  readonly directory: string;
  readonly command: Words;
}

/** The server confirmed a creation before a later step failed. */
export class PaneLaunchError extends Error {
  constructor(
    readonly created: Address,
    cause: unknown,
  ) {
    super(
      `Created ${created.window_id} with ${created.pane_id} in ${created.session_id}, but setup failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "PaneLaunchError";
  }
}

export async function launchPane(
  client: Client,
  { session, directory, command }: LaunchOptions,
): Promise<Pane> {
  const connection = connectionFor(client);
  const program = inDirectory(directory, command);
  // Resolve native targets with a command that refuses a missing session.
  // display-message can silently describe the active pane instead.
  const sessions = await client.rows(
    ["list-windows", "-t", session, "-f", "#{window_active}"],
    { id: "#{session_id}" },
  );
  const sessionId =
    sessions.length === 1 ? parseSigilId("$", sessions[0].id) : undefined;
  if (sessionId === undefined) throw new Error("Cannot resolve launch session");
  let created: Address | undefined;
  try {
    const result = await newWindow(connection, {
      sessionId,
      command: program,
      keepOnExit: "always",
    });
    created = address(sessionId, result);
    const target = `${created.session_id}:${created.window_id}`;
    const matches = await client.rows(
      ["list-panes", "-t", target, "-f", `#{==:#{pane_id},${created.pane_id}}`],
      fields,
    );
    if (
      matches.length !== 1 ||
      matches[0].window !== created.window_id ||
      matches[0].session !== created.session_id ||
      matches[0].pane !== created.pane_id
    )
      throw new Error(
        "The launched pane is no longer at its original location",
      );
    return snapshot(connectionFor(client), matches[0]);
  } catch (cause) {
    if (cause instanceof WindowSetupError)
      throw new PaneLaunchError(address(sessionId, cause.created), cause.cause);
    if (created) throw new PaneLaunchError(created, cause);
    throw cause;
  }
}

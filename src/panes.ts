import { type Client, connectionFor, ready } from "./native.js";
import type { PaneId, SessionId, WindowId } from "./native-events.js";
import type { Words } from "./native-command.js";
import { rows, type Fields, type Row } from "./rows.js";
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
import type { NewWindowResult, PaneProcessStatus } from "./protocol/types.js";
import type { TmuxClient } from "./client.js";
import type { PaneLocation } from "./protocol/encoder.js";

interface Address {
  readonly session_id: SessionId;
  readonly window_id: WindowId;
  readonly pane_id: PaneId;
}

/** One location at the time of the listing. The same pane may have several. */
export type Pane = PaneTarget & {
  readonly pane_current_path: string | null;
  readonly pane_current_command: string | null;
  /** The process tmux reported at this location. Exit evidence can arrive later. */
  readonly process: PaneProcessStatus;
  readonly exit: PaneExit | null;
};

/** An observed location and its actions, even without a process report. */
export type PaneTarget = Address & Actions & IssuedPane;
interface Actions {
  readonly window_index: number;
  readText(this: PaneTarget, options?: PaneTextOptions): Promise<string>;
  sendOnly(
    this: PaneTarget,
    text: string,
    options?: { enter?: boolean },
  ): Promise<void>;
  waitForPaneExit(
    this: PaneTarget,
    options?: { signal?: AbortSignal },
  ): Promise<PaneExit>;
  unlinkWindow(this: PaneTarget): Promise<void>;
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
function snapshot<T extends object>(
  connection: TmuxClient,
  row: Row<typeof fields>,
  extra: T,
): Pane & T {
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
  const pane = issue(
    connection,
    { sessionId, windowId, paneId, windowIndex: index },
    {
      ...extra,
      pane_current_path: row.path || null,
      pane_current_command: row.command || null,
      process: Object.freeze(report.status),
      exit: report.exit && Object.freeze(report.exit),
    },
  );
  if (!pane) throw new TypeError("Expected a connected tmux observer");
  return pane;
}

type Slot = PaneLocation & { readonly windowIndex: number };

export function checkedPane(source: object, at: Slot): PaneTarget | undefined {
  return issue(source, at, {});
}

// [LAW:single-enforcer] Focus and listings bind the original slot to the
// watcher that observed it. Only a listing also supplies process facts.
function issue<T extends object>(
  source: object,
  at: Slot,
  facts: T,
): (PaneTarget & T) | undefined {
  const location = selection(source, at);
  if (!location) return;
  const pane: Address & Actions & T = {
    ...facts,
    ...address(at.sessionId, at),
    window_index: at.windowIndex,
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

export function panes(
  client: Client,
  args?: readonly string[],
): Promise<readonly Pane[]>;
export function panes<F extends Fields>(
  client: Client,
  args: readonly string[],
  formats: F,
): Promise<readonly (Pane & { readonly fields: Row<F> })[]>;
export async function panes(
  client: Client,
  args: readonly string[] = ["-a"],
  formats?: Fields,
): Promise<readonly Pane[]> {
  const connection = connectionFor(client);
  // Names never reach tmux. Keep the caller's entire namespace separate
  // so even a field called "session" cannot replace the issuing session.
  const columns = Object.entries(formats ?? {}).map(([name, expression]) => ({
    name,
    expression,
    key: "." + name,
  }));
  const projection: typeof fields & Fields = {
    ...fields,
    ...Object.fromEntries(
      columns.map(({ key, expression }) => [key, expression]),
    ),
  };
  const result = await client.rows(["list-panes", ...args], projection);
  return result.map((row) =>
    snapshot(
      connection,
      row,
      formats
        ? {
            fields: Object.freeze(
              Object.fromEntries(
                columns.map(({ name, key }) => [name, row[key]]),
              ),
            ),
          }
        : {},
    ),
  );
}

interface Program {
  readonly directory: string;
  readonly command: Words;
}
export interface LaunchOptions extends Program {
  readonly session: string;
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

async function resolveSession(client: Client, session: string) {
  // Resolve native targets with a command that refuses a missing session.
  // display-message can silently describe the active pane instead.
  const sessions = await client.rows(
    ["list-windows", "-t", session, "-f", "#{window_active}"],
    { id: "#{session_id}" },
  );
  const sessionId =
    sessions.length === 1 ? parseSigilId("$", sessions[0].id) : undefined;
  if (sessionId === undefined) throw new Error("Cannot resolve launch session");
  return sessionId;
}

export function launchPane(
  client: Client,
  options: LaunchOptions,
): Promise<Pane>;
export function launchPane(
  pane: PaneTarget,
  options: Program & { readonly session?: never },
): Promise<Pane>;
export async function launchPane(
  source: Client | PaneTarget,
  { session, directory, command }: Program & { readonly session?: string },
): Promise<Pane> {
  const program = inDirectory(directory, command);
  let connection: TmuxClient;
  let sessionId: number;
  if ("session_id" in source) {
    if (session !== undefined)
      throw new TypeError(
        "A selected pane already specifies the launch session",
      );
    const at = paneSelection(source);
    connection = selectedClient(at);
    sessionId = at.sessionId;
  } else {
    if (session === undefined)
      throw new TypeError("A client requires a launch session");
    connection = connectionFor(source);
    sessionId = await resolveSession(source, session);
  }
  let created: Address | undefined;
  try {
    const result = await newWindow(connection, {
      sessionId,
      command: program,
      keepOnExit: "always",
    });
    created = address(sessionId, result);
    const target = `${created.session_id}:${created.window_id}`;
    const matches = await rows(
      ready(connection),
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
    return snapshot(ready(connection), matches[0], {});
  } catch (cause) {
    if (cause instanceof WindowSetupError)
      throw new PaneLaunchError(address(sessionId, cause.created), cause.cause);
    if (created) throw new PaneLaunchError(created, cause);
    throw cause;
  }
}

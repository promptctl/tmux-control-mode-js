import type { PaneId, SessionId, WindowId } from "./native-events.js";
import type { Words } from "./native-command.js";
import { requireReady } from "./native-readiness.js";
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
  type PaneSelection,
} from "./pane-origin.js";

import {
  guardedActionRefusal,
  inDirectory,
  linkWindow as encodeLinkWindow,
} from "./protocol/encoder.js";
import {
  PaneActionError,
  successfulReply,
  TmuxReplyFormatError,
  TransportClosedError,
} from "./errors.js";
import {
  PROCESS_FIELDS,
  readProcessReport,
  type PaneExit,
} from "./protocol/pane-process.js";
import { stripTransportCR } from "./protocol/record.js";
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
export type PaneSnapshot = PaneTarget & {
  /** The process's working directory, or undefined when tmux cannot read it. */
  readonly pane_current_path: string | undefined;
  /** The complete format result, including a blank command. */
  readonly pane_current_command: string;
  /** The process tmux reported at this location. Exit evidence can arrive later. */
  readonly process: PaneProcessStatus;
  readonly exit: PaneExit | undefined;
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
  launch(
    this: PaneTarget,
    program: Program & { readonly session?: never },
  ): Promise<PaneSnapshot>;
}

const locationFields = {
  session: "#{session_id}",
  window: "#{window_id}",
  index: "#{window_index}",
  pane: "#{pane_id}",
};
const fields = {
  ...locationFields,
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

type Slot = PaneLocation & { readonly windowIndex: number };

// [LAW:parse-dont-validate] A missing field must never select resource zero.
function readSlot(row: Row<typeof locationFields>): Slot | undefined {
  const sessionId = parseSigilId("$", row.session);
  const windowId = parseSigilId("@", row.window);
  const paneId = parseSigilId("%", row.pane);
  const windowIndex = parseUint(row.index);
  if (
    sessionId === undefined ||
    windowId === undefined ||
    paneId === undefined ||
    windowIndex === undefined
  )
    return undefined;
  return { sessionId, windowId, paneId, windowIndex };
}

// [LAW:one-source-of-truth] The location and process evidence come from the same record.
function snapshot<T extends object>(
  connection: TmuxClient,
  row: Row<typeof fields>,
  extra: T,
): PaneSnapshot & T {
  const at = readSlot(row);
  const report = readProcessReport([row.dead, row.pid, row.status, row.signal]);
  if (!at || !report)
    throw new Error(
      "Invalid pane location or process evidence from list-panes",
    );
  const pane = issue(connection, at, {
    ...extra,
    // tmux leaves the path empty when it cannot read the cwd.
    pane_current_path: row.path === "" ? undefined : row.path,
    pane_current_command: row.command,
    process: Object.freeze(report.status),
    exit: report.exit ? Object.freeze(report.exit) : undefined,
  });
  if (!pane) throw new TypeError("Expected a connected tmux observer");
  return pane;
}

export function checkedPane(source: object, at: Slot): PaneTarget | undefined {
  return issue(source, at, {});
}

/** tmux confirmed the link but its checked location could not be returned. */
export class WindowLinkError extends Error {
  constructor(
    readonly created: Address & { readonly window_index: number },
    cause: unknown,
  ) {
    super(
      `Linked ${created.window_id} at ${created.session_id}:${created.window_index}, but could not return its pane selection: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "WindowLinkError";
  }
}

async function freeWindowIndex(connection: TmuxClient, session: SessionId) {
  const windows = await rows(connection, ["list-windows", "-t", session], {
    base: "#{base-index}",
    index: "#{window_index}",
  });
  const base = windows.length ? parseUint(windows[0].base) : undefined;
  if (base === undefined)
    throw new Error(`Cannot read base-index for ${session}`);
  const occupied = new Set<number>();
  for (const window of windows) {
    const index = parseUint(window.index);
    if (index === undefined || parseUint(window.base) !== base)
      throw new Error(`Invalid window indices for ${session}`);
    occupied.add(index);
  }
  let index = base;
  while (occupied.has(index)) index++;
  return index;
}

export async function linkPaneWindow(
  connection: TmuxClient,
  source: PaneSelection,
  sessionId: number,
): Promise<PaneTarget> {
  const { windowId, paneId } = source;
  const destination = address(sessionId, source);
  const windowIndex = await freeWindowIndex(
    requireReady(connection),
    destination.session_id,
  );
  // [LAW:no-ambient-temporal-coupling] Bind the slot we ask tmux to create.
  // A later listing could find somebody else's replacement link instead.
  const created = { ...destination, window_index: windowIndex };
  const command = encodeLinkWindow(source, sessionId, windowIndex);
  const { output } = successfulReply(
    await requireReady(connection)
      .execute(command)
      .catch((cause: unknown) => {
        // [LAW:no-silent-failure] The second block is either the executed link
        // or the refusal message. Preserve an acknowledged link before EOF.
        if (
          cause instanceof TransportClosedError &&
          cause.completed[1]?.output.length === 0
        )
          throw new WindowLinkError(created, cause);
        throw cause;
      }),
  );
  if (
    output.length === 1 &&
    stripTransportCR(output[0]) === guardedActionRefusal
  )
    throw new PaneActionError(
      "link-refused",
      `Cannot link ${created.window_id} in ${created.session_id}: missing or ambiguous source, missing destination, duplicate link, or grouped destination`,
    );
  if (output.length) throw new TmuxReplyFormatError(command, output);

  try {
    const target = checkedPane(requireReady(connection), {
      sessionId,
      windowId,
      paneId,
      windowIndex,
    });
    if (!target) throw new TypeError("Expected a connected tmux observer");
    return target;
  } catch (cause) {
    throw new WindowLinkError(created, cause);
  }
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
    async launch(program) {
      if (program.session !== undefined)
        throw new TypeError(
          "A selected pane already specifies the launch session",
        );
      const at = paneSelection(this);
      return launchInSession(selectedClient(at), at.sessionId, program);
    },
  };
  return bindPane(pane, location);
}

export async function listPaneSnapshots(
  connection: TmuxClient,
  args: readonly string[] = ["-a"],
  formats?: Fields,
): Promise<readonly PaneSnapshot[]> {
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
  const result = await rows(connection, ["list-panes", ...args], projection);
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

export interface Program {
  readonly directory: string;
  readonly command: Words;
}
export interface LaunchOptions extends Program {
  readonly session: string;
}

/** The launch failed after tmux reported the address of a resource it created. */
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

async function resolveSession(connection: TmuxClient, session: string) {
  // Resolve native targets with a command that refuses a missing session.
  // display-message can silently describe the active pane instead.
  const sessions = await rows(
    connection,
    ["list-windows", "-t", session, "-f", "#{window_active}"],
    { id: "#{session_id}" },
  );
  const sessionId =
    sessions.length === 1 ? parseSigilId("$", sessions[0].id) : undefined;
  if (sessionId === undefined) throw new Error("Cannot resolve launch session");
  return sessionId;
}

export async function launchInTarget(
  connection: TmuxClient,
  options: LaunchOptions,
): Promise<PaneSnapshot> {
  const { session } = options;
  if (typeof session !== "string")
    throw new TypeError("A client requires a launch session target");
  return launch(connection, session, options);
}

export function launchInSession(
  connection: TmuxClient,
  sessionId: number,
  program: Program,
): Promise<PaneSnapshot> {
  return launch(connection, sessionId, program);
}

// [LAW:one-source-of-truth] A native target needs one resolution. Already
// selected sessions use the same setup with their original ID.
async function launch(
  connection: TmuxClient,
  session: string | number,
  { directory, command }: Program,
): Promise<PaneSnapshot> {
  const program = inDirectory(directory, command);
  const sessionId =
    typeof session === "number"
      ? session
      : await resolveSession(connection, session);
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
      requireReady(connection),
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
    return snapshot(requireReady(connection), matches[0], {});
  } catch (cause) {
    if (cause instanceof WindowSetupError)
      throw new PaneLaunchError(address(sessionId, cause.created), cause.cause);
    if (created) throw new PaneLaunchError(created, cause);
    throw cause;
  }
}

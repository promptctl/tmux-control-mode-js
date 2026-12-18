// src/commands/index.ts
// Free functions over TmuxConnection — the public tmux command surface.
//
// [LAW:types-are-the-program] All tmux commands are free functions over the
// 5-method TmuxConnection interface. Nothing in this module requires the full
// TmuxClient class. Anything that needs to issue tmux commands types against
// TmuxConnection, not TmuxClient.
// [LAW:one-source-of-truth] Command string construction delegates entirely to
// src/protocol/encoder.ts. This module is pure dispatch: typed params in,
// CommandResponse out.
// [LAW:single-enforcer] Shared connections expose their peer-aware
// subscription owner. Only a direct connection issues raw commands here.

import { selectedClient, type PaneSelection } from "../pane-origin.js";
import type { Executor, TmuxConnection } from "../client.js";
import type { ConnectionStateMessage } from "../connection-state.js";
import type {
  CommandResponse,
  NewWindowResult,
  PaneCapture,
  PaneRecord,
  SessionRecord,
  WindowRecord,
} from "../protocol/types.js";
import { PaneAction, emptyKeysResponse } from "../protocol/types.js";
import type {
  NewWindowPlacement,
  PaneProcess,
  SplitOptions,
} from "../protocol/encoder.js";
import {
  displayMessageFormat,
  type PaneLocation,
  type CellSize,
  type SplitPaneOptions,
  splitPane as encodeSplitPane,
  resize,
  rename,
  closeResource,
  unlinkWindow as encodeUnlinkWindow,
  prepareRetainedWindow,
  exitRetention,
  switchClient,
  selectWindow as encodeSelectWindow,
  selectPane as encodeSelectPane,
  refreshClientPaneAction,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  refreshClientSetFlags,
  refreshClientClearFlags,
  refreshClientReport,
  refreshClientQueryClipboard,
  displayMessageVersion,
  displayMessageOwnClient,
  displayMessagePaneCwd,
  listWindowsCommand,
  listPanesCommand,
  listSessionsCommand,
  pressKey as encodePressKey,
  type NamedKey,
  sendKeys as encodeSendKeys,
  sendToPaneOnly as encodeSendToPaneOnly,
  sendKeyBytes as encodeSendKeyBytes,
  splitWindow as encodeSplitWindow,
  newWindow as encodeNewWindow,
  newEmptyWindow as encodeNewEmptyWindow,
  respawnPane as encodeRespawnPane,
  displayMessageServerPid,
} from "../protocol/encoder.js";
import {
  parseListReply,
  parseNewWindowReply,
  parsePaneCwdReply,
  parsePaneRecordLine,
  parseSessionRecordLine,
  parseWindowRecordLine,
} from "../pane-output.js";
import { prepareCapture } from "../pane-screen.js";
import { latin1ToBytes } from "../protocol/byte-codec.js";
import { parseUint } from "../protocol/uint.js";
import {
  type TmuxVersion,
  REQUEST_REPORT_MIN_VERSION,
  QUERY_CLIPBOARD_MIN_VERSION,
  PANE_CWD_MIN_VERSION,
  RETAIN_EXIT_MIN_VERSION,
  EMPTY_WINDOW_MIN_VERSION,
  RESPAWN_PANE_MIN_VERSION,
  parseTmuxVersionValue,
  meetsTmuxVersion,
} from "../tmux-compat.js";
import {
  successfulReply,
  PaneCwdUnavailableError,
  TmuxReplyFormatError,
  UnsupportedTmuxVersionError,
  UnrecognizedTmuxVersionError,
} from "../errors.js";

import { paneIdOf } from "../protocol/targets.js";
import { readFlag } from "../protocol/flag.js";
import { recordFields, recordFormat } from "../protocol/record.js";
import {
  PROCESS_FIELDS,
  type PaneExit,
  readProcessReport,
  type ProcessReport,
} from "../protocol/pane-process.js";
export type { ProcessReport, PaneExit } from "../protocol/pane-process.js";

export { PaneAction };

/** Read the current process and any retained exit information in one reply. */
export async function inspectPane(
  client: Executor,
  paneId: number,
): Promise<ProcessReport> {
  return (await inspectProcess(client, paneId)).report;
}

async function inspectProcess(client: Executor, paneId: number) {
  const target = paneIdOf(paneId);
  // [LAW:no-ambient-temporal-coupling] EOF on the pty can precede
  // waitpid. During that gap tmux 3.6 reports dead and 3.8 reports
  // empty. Both remember the tty until they record the retained exit.
  const pending = "#{?pane_tty,#{?pane_dead_time,0,1},0}";
  const command = displayMessageFormat(
    recordFormat(["#{pane_id}", pending, ...PROCESS_FIELDS]),
    target,
  );
  const { output } = successfulReply(await client.execute(command));
  const row = output.length === 1 ? recordFields(output[0]) : undefined;
  if (!output.length || (row && row[0] !== target))
    throw new Error(`tmux could not resolve pane ${target}`);
  const awaitingExit = row && readFlag(row[1]);
  const report = row && readProcessReport(row.slice(2));
  if (!report || typeof awaitingExit !== "boolean")
    throw new TmuxReplyFormatError(command, output);
  return { report, awaitingExit };
}

// [LAW:one-source-of-truth] A tmux ID can outlive the link that assigned it.
// End its use on the first loss, even if ready returns before the next await.
export function onConnectionEnd(client: TmuxConnection, end: () => void) {
  // A probe queued before the first ready belongs to that first link.
  let ready = client.connectionState.status === "ready";
  function transition({ state }: ConnectionStateMessage) {
    if (state.status === "ready") ready = true;
    else if (ready) end();
  }
  client.on("connection-state", transition);
  client.on("exit", end);
  return () => {
    client.off("connection-state", transition);
    client.off("exit", end);
  };
}

/** Wait for a retained exit in this pane. Canceling leaves the process alone.
 * A respawn replaces the evidence. Use a window you control for attribution. */
export async function waitForPaneExit(
  client: TmuxConnection,
  paneId: number,
  { signal }: { signal?: AbortSignal } = {},
): Promise<PaneExit> {
  signal?.throwIfAborted();
  if (client.connectionState.status !== "ready")
    throw new Error("Waiting for a pane exit requires a ready connection");
  // [LAW:no-ambient-temporal-coupling] A retained result survives between
  // inspections. Format subscriptions would lose panes outside this session.
  return new Promise<PaneExit>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function stop() {
      stopped = true;
      clearTimeout(timer);
      unlisten();
      signal?.removeEventListener("abort", abort);
    }
    function fail(cause: unknown) {
      stop();
      reject(cause);
    }
    function abort() {
      fail(signal?.reason);
    }
    function disconnected() {
      fail(new Error("Connection ended while waiting for pane exit"));
    }
    function inspect() {
      void inspectProcess(client, paneId).then(
        ({ report: { status, exit }, awaitingExit }) => {
          // [LAW:effects-at-boundaries] A canceled read still occupies its
          // place in the connection's reply queue. Ignore its eventual result.
          if (stopped) return;
          if (status.state === "running" || (exit === null && awaitingExit)) {
            timer = setTimeout(inspect, 250);
          } else if (status.state === "dead" && exit !== null) {
            stop();
            resolve(exit);
          } else
            fail(
              new Error(
                `Pane ${paneId} is ${status.state} without an available exit`,
              ),
            );
        },
        (cause) => {
          if (!stopped) fail(cause);
        },
      );
    }
    const unlisten = onConnectionEnd(client, disconnected);
    signal?.addEventListener("abort", abort, { once: true });
    inspect();
  });
}
export type { NewWindowPlacement, PaneProcess, SplitOptions };

// [LAW:one-source-of-truth] The command string lives in encoder.ts, the line
// grammar lives in pane-output.ts; this function is pure dispatch, same as
// every other free function here. Structured records, never a raw
// CommandResponse for the caller to parse — that parsing is exactly what
// cc-tmux-lifeboat's founding doc forbids downstream.
async function listRecords<T>(
  client: Pick<TmuxConnection, "execute">,
  command: string,
  parseLine: (line: string) => T | null,
): Promise<readonly T[]> {
  const response = await client.execute(command);
  return parseListReply(command, response.output, parseLine);
}

export function listWindows(
  client: TmuxConnection,
): Promise<readonly WindowRecord[]> {
  return listRecords(client, listWindowsCommand(), parseWindowRecordLine);
}

export function listPanes(
  client: Pick<TmuxConnection, "execute">,
): Promise<readonly PaneRecord[]> {
  return listRecords(client, listPanesCommand(), parsePaneRecordLine);
}

export function listSessions(
  client: TmuxConnection,
): Promise<readonly SessionRecord[]> {
  return listRecords(client, listSessionsCommand(), parseSessionRecordLine);
}

// [LAW:one-source-of-truth] Each decoded logical line still carries its
// bytes as Latin-1 code units. `latin1ToBytes` unwraps those bytes.
// [LAW:carrying-cost] `-S -` makes this the one command whose output can be
// arbitrarily large (a full scrollback, not a bounded `-F` list). Converting
// per line into one preallocated buffer avoids materializing a second
// full-size copy as an intermediate `rows.join("\n")` string
// (which `String.fromCharCode`-based latin1 content doubles again, being
// UTF-16) before it is ever reduced to bytes.
export async function capturePane(
  client: TmuxConnection,
  paneId: number,
): Promise<PaneCapture> {
  const capture = prepareCapture(paneId, {
    layout: "joined",
    format: "ansi",
    history: "all",
  });
  const { output } = successfulReply(await client.execute(capture.command));
  const { rows } = capture.read(output);
  const lines = rows.map(latin1ToBytes);
  const separatorCount = lines.length > 0 ? lines.length - 1 : 0;
  const bytes = new Uint8Array(
    lines.reduce((total, line) => total + line.length, separatorCount),
  );
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) bytes[offset++] = 0x0a; // "\n" between captured lines
    bytes.set(lines[i], offset);
    offset += lines[i].length;
  }
  return { bytes, lineCount: lines.length };
}

// [LAW:one-source-of-truth] Command and reply format live in encoder.ts,
// the reply grammar in pane-output.ts.
// [LAW:no-silent-failure] A reply that is not exactly one `@N\t%N` line
// throws rather than inventing ids. The error names the tmux command and
// does not quote the line sent, which holds every -e value.
async function createResource(
  client: Executor,
  command: string,
): Promise<NewWindowResult> {
  const response = successfulReply(await client.execute(command));
  const result = parseNewWindowReply(response.output);
  if (result === null) {
    // [LAW:effects-at-boundaries] The command arguments carry process environment values.
    throw new TmuxReplyFormatError(command.split(" ", 1)[0], response.output);
  }
  return result;
}

/**
 * Open a window in the session with id `sessionId` and start a process in its
 * pane (`new-window`). A caller that holds a session's name reads the id on
 * this connection first:
 * `(await listSessions(client)).find((s) => s.sessionName === name)?.sessionId`,
 * which is `undefined` when no session has that name.
 *
 * Rejects with `TmuxCommandError` carrying tmux's text when tmux refuses
 * (`can't find session: $9`). Rejects with `RangeError`, nothing sent, for a
 * value tmux would honor somewhere other than asked: a `cwd` that is not
 * absolute, an empty `command`, an environment name that is empty or holds
 * `=`, a NUL in any of them. The error names the field and never quotes an
 * `environment` value. A newline in any of them reaches tmux as written.
 *
 * tmux does not refuse a command that cannot run: the ids come back and the
 * window normally closes when the shell exits. Use keepOnExit to inspect
 * the outcome even when the process finishes before the IDs arrive.
 *
 * A `cwd` that does not exist does NOT reject: tmux starts the pane in $HOME
 * instead (verified on tmux 3.8; tmux 3.3 keeps the server's cwd, see
 * missingCwdFallback in tmux-compat.ts), and the library, typed over any
 * TmuxConnection, cannot stat the tmux host's filesystem. A caller that must
 * not fall back checks the path on the host it controls; paneCwd() reads the
 * directory the pane's process is in now (its live cwd, not the requested
 * string), which right after the spawn is where it started. Before tmux 3.7
 * the ids come back before the pane's child has chdir'd, so a listPanes()
 * straight after can still report the server's cwd (see PANE_CWD_MIN_VERSION).
 */
export async function newWindow(
  client: TmuxConnection,
  options: NewWindowOptions,
): Promise<NewWindowResult> {
  const retention = windowRetention(options);
  if (!retention)
    return createResource(client, encodeNewWindow(options, options));
  const plan = prepareRetainedWindow(options, retention);
  return launch(
    client,
    "newWindow (retained exit)",
    RETAIN_EXIT_MIN_VERSION,
    async (link, version) => {
      const canRespawn =
        meetsTmuxVersion(version, EMPTY_WINDOW_MIN_VERSION) &&
        meetsTmuxVersion(version, RESPAWN_PANE_MIN_VERSION);
      const created = await createResource(
        link,
        canRespawn ? plan.empty : plan.temporary,
      );
      try {
        if (!canRespawn) {
          const job = await createResource(link, plan.split(created));
          successfulReply(await link.execute(plan.finish(created, job.paneId)));
          return job;
        }
        successfulReply(await link.execute(plan.retain(created.paneId)));
        successfulReply(await link.execute(plan.start(created)));
        return created;
      } catch (cause) {
        throw new WindowSetupError(created, cause);
      }
    },
  );
}

// [LAW:no-ambient-temporal-coupling] During WebSocket backoff execute()
// queues work for the next server. Only issue commands on the probed link.
async function launch<T extends NewWindowResult | CommandResponse>(
  client: TmuxConnection,
  feature: string,
  floor: TmuxVersion,
  run: (link: Executor, version: TmuxVersion) => Promise<T>,
): Promise<T> {
  let lost: Error | undefined;
  const dispose = onConnectionEnd(client, () => {
    lost = new Error("Connection ended during pane launch");
  });
  try {
    const version = await requireTmuxVersion(client, feature, floor);
    const result = await run(
      {
        async execute(command) {
          if (lost) throw lost;
          return client.execute(command);
        },
      },
      version,
    );
    // [LAW:no-silent-failure] The last reply can arrive alongside a
    // disconnect. Preserve the old receipt without claiming it is usable.
    if (lost) {
      if ("paneId" in result) throw new WindowSetupError(result, lost);
      throw lost;
    }
    return result;
  } finally {
    dispose();
  }
}

/**
 * Open a window whose pane has no process (`new-window -E`, tmux 3.8+; below
 * that it rejects with `UnsupportedTmuxVersionError` and makes no window).
 * Nothing runs in the pane until {@link respawnPane}, so what must hold before
 * the process starts is set in between, each step its own call:
 *
 * ```ts
 * const { windowId, paneId } = await newEmptyWindow(client, { sessionId });
 * await client.execute(`set-option -p -t %${paneId} remain-on-exit failed`);
 * await respawnPane(client, paneId, { command });
 * ```
 *
 * With `remain-on-exit failed` a command that cannot run leaves a dead pane
 * holding the shell's message, where `newWindow` leaves nothing. The window
 * exists from the first call: when a later one rejects, the caller finishes
 * it or removes it (`kill-window -t @${windowId}`).
 *
 * While the pane has no process tmux refuses a new attach from a client with
 * no terminal whose environment has `TMUX` set (`sessions should be nested
 * with care`): any `spawnTmux` from a process started inside tmux. The README
 * section "Opening a window in a session" says how to connect anyway.
 */
export async function newEmptyWindow(
  client: TmuxConnection,
  placement: NewWindowPlacement,
): Promise<NewWindowResult> {
  const command = encodeNewEmptyWindow(placement);
  return launch(
    client,
    "newEmptyWindow (new-window -E)",
    EMPTY_WINDOW_MIN_VERSION,
    (link) => createResource(link, command),
  );
}

/**
 * Start a process in a pane that has none (`respawn-pane`, tmux 3.8+): the
 * pane of {@link newEmptyWindow}, or a dead one tmux kept under
 * `remain-on-exit`. Below tmux 3.8 it rejects with
 * `UnsupportedTmuxVersionError` and the pane is left as it was: there a
 * respawn can crash the tmux server while a control client is attached, which
 * this connection is (see RESPAWN_PANE_MIN_VERSION). A pane whose process is
 * alive rejects with `TmuxCommandError`
 * (`respawn pane failed: pane work:1.0 still active`). Refuses the same values
 * as {@link newWindow}; {@link PaneProcess} says what an omitted field means
 * here.
 */
export async function respawnPane(
  client: TmuxConnection,
  paneId: number,
  paneProcess: PaneProcess = {},
): Promise<CommandResponse> {
  // Rendered before the version probe, so a refused value sends nothing.
  const command = encodeRespawnPane(paneId, paneProcess);
  return launch(
    client,
    "respawnPane (respawn-pane with a control client attached)",
    RESPAWN_PANE_MIN_VERSION,
    async (link) => successfulReply(await link.execute(command)),
  );
}

// The directory the pane's foreground process is in now, which right after
// newWindow() is the one it started in: the requested cwd as a realpath
// (compare against realpath(cwd), not cwd), or tmux's $HOME / "/" fallback.
// [LAW:no-ambient-temporal-coupling] Gated at 3.7 rather than polled below
// it: older tmux forks before the child chdirs, and no format tells a
// pre-chdir read from a settled one, so one read is the answer only where
// tmux makes it so.
// tmux 3.7 chdirs before it forks, so any path it reports is the settled
// one; until the child takes its pty it reports none, which rejects as
// PaneCwdUnavailableError rather than standing in for a path.
// [LAW:no-silent-failure] A reply that is not exactly one line throws.
export async function paneCwd(
  client: TmuxConnection,
  paneId: number,
): Promise<string> {
  await requireTmuxVersion(
    client,
    "paneCwd (#{pane_current_path} after spawn)",
    PANE_CWD_MIN_VERSION,
  );
  const command = displayMessagePaneCwd(paneId);
  const response = await client.execute(command);
  const cwd = parsePaneCwdReply(response.output);
  if (cwd === null) {
    throw new TmuxReplyFormatError(command, response.output);
  }
  if (cwd === "") throw new PaneCwdUnavailableError(paneId);
  return cwd;
}

// [LAW:types-are-the-program] The encoder returns null for empty keys
// (no valid wire form exists). A null-keyed send is a no-op — resolved
// immediately with a synthetic success so callers never see a branch.
// [LAW:one-source-of-truth] The synthetic response is built by the canonical
// emptyKeysResponse(); this function does not mint its own.
function executeKeys(
  client: TmuxConnection,
  cmd: string | null,
): Promise<CommandResponse> {
  return cmd === null
    ? Promise.resolve(emptyKeysResponse())
    : client.execute(cmd);
}

export type { NamedKey };
export async function pressKey(
  client: Executor,
  paneId: number,
  key: NamedKey,
): Promise<CommandResponse> {
  return successfulReply(await client.execute(encodePressKey(paneId, key)));
}

/** Send literal UTF-8 to this selection only. Reject a possible broadcast. */
export async function sendToPaneOnly(
  selection: PaneSelection,
  text: string,
  { enter = false }: { enter?: boolean } = {},
): Promise<void> {
  const client = selectedClient(selection);
  if (typeof text !== "string" || typeof enter !== "boolean")
    throw new TypeError("Expected literal text and a boolean enter option");
  const command = encodeSendToPaneOnly(selection, enter ? text + "\r" : text);
  if (!command) return;
  const { output } = successfulReply(await client.execute(command));
  if (output.length)
    throw new Error(
      `Cannot send to pane ${selection.paneId}: missing link, unavailable input or synchronized panes`,
    );
}

export function sendKeys(
  client: TmuxConnection,
  target: string | number,
  keys: string,
): Promise<CommandResponse> {
  return executeKeys(client, encodeSendKeys(target, keys));
}

/** Send raw bytes to the pane's pty, e.g. a mouse report's binary coordinates. */
export function sendKeyBytes(
  client: TmuxConnection,
  target: string | number,
  bytes: Uint8Array,
): Promise<CommandResponse> {
  return executeKeys(client, encodeSendKeyBytes(target, bytes));
}

export function splitWindow(
  client: TmuxConnection,
  options?: SplitOptions,
): Promise<CommandResponse> {
  return client.execute(encodeSplitWindow(options));
}

export function setPaneAction(
  client: TmuxConnection,
  paneId: number,
  action: PaneAction,
): Promise<CommandResponse> {
  return client.execute(refreshClientPaneAction(paneId, action));
}

export async function subscribeRaw(
  client: TmuxConnection,
  name: string,
  what: string,
  format: string,
): Promise<CommandResponse> {
  if (client.subscriptionOwner)
    return client.subscriptionOwner.subscribeRaw(name, what, format);
  return client.execute(refreshClientSubscribe(name, what, format));
}

export async function unsubscribe(
  client: TmuxConnection,
  name: string,
): Promise<CommandResponse> {
  if (client.subscriptionOwner)
    return client.subscriptionOwner.unsubscribe(name);
  return client.execute(refreshClientUnsubscribe(name));
}

export function setFlags(
  client: TmuxConnection,
  flags: readonly string[],
): Promise<CommandResponse> {
  return client.execute(refreshClientSetFlags(flags));
}

export function clearFlags(
  client: TmuxConnection,
  flags: readonly string[],
): Promise<CommandResponse> {
  return client.execute(refreshClientClearFlags(flags));
}

/**
 * Probe the running tmux server's version over the live control-mode
 * connection (`display-message -p "#{version}"`).
 *
 * [LAW:effects-at-boundaries] The pure comparison helpers live in
 * tmux-compat.ts; this is the single effectful wrapper that turns a live
 * connection into a known version. Works against any transport (spawn,
 * websocket, electron) because the probe travels the control-mode channel to
 * the real tmux server, not a local `tmux -V` spawn.
 *
 * [LAW:no-silent-failure] Rejects loudly rather than guessing a floor: a reply
 * that is not exactly one line is a TmuxReplyFormatError; one line that is
 * not a bare tmux version is an UnrecognizedTmuxVersionError.
 */
export async function queryTmuxVersion(
  client: TmuxConnection,
): Promise<TmuxVersion> {
  const response = successfulReply(
    await client.execute(displayMessageVersion()),
  );
  if (response.output.length !== 1) {
    throw new TmuxReplyFormatError(displayMessageVersion(), response.output);
  }
  const version = parseTmuxVersionValue(response.output[0]);
  if (version === null) {
    throw new UnrecognizedTmuxVersionError(response.output);
  }
  return version;
}

/**
 * The tmux client this connection is. tmux counts a control client like any
 * other — in `#{session_attached}`, in `list-clients`, and as the subject of
 * `%client-session-changed` / `%client-detached` — so a consumer watching a
 * server filters itself out of what it observes by this `name`. `flags` is
 * tmux's own `#{client_flags}` list: tmux silently ignores a client flag it
 * does not know, so this is the one place to confirm `watchServerArgs`' flags
 * took effect on the running server.
 */
export interface OwnClient {
  readonly name: string;
  readonly pid: number;
  readonly flags: readonly string[];
}

const OWN_CLIENT_LINE = /^(\d+) (\S+) (.+)$/;

// [LAW:parse-dont-validate] The reply either becomes an OwnClient or throws;
// no partially-filled identity reaches a caller.
export function parseOwnClientLine(lines: readonly string[]): OwnClient {
  const match = lines.length === 1 ? OWN_CLIENT_LINE.exec(lines[0]) : null;
  if (match === null) {
    throw new TmuxReplyFormatError(displayMessageOwnClient(), lines);
  }
  return {
    pid: Number(match[1]),
    flags: match[2].split(","),
    name: match[3],
  };
}

/** Identify this connection's own tmux client (see {@link OwnClient}). */
export async function getOwnClient(client: TmuxConnection): Promise<OwnClient> {
  const response = await client.execute(displayMessageOwnClient());
  return parseOwnClientLine(response.output);
}

/** The server's own pid, from `#{pid}`. */
export async function getServerPid(client: TmuxConnection): Promise<number> {
  const response = await client.execute(displayMessageServerPid());
  const pid =
    response.output.length === 1 ? parseUint(response.output[0]) : undefined;
  if (pid === undefined) {
    throw new TmuxReplyFormatError(displayMessageServerPid(), response.output);
  }
  return pid;
}

/** The live version, when it meets a floor, or the shortfall. */
export type TmuxVersionCheck =
  | { readonly kind: "meets"; readonly version: TmuxVersion }
  | {
      readonly kind: "short";
      readonly required: TmuxVersion;
      readonly actual: TmuxVersion;
    };

// [LAW:single-enforcer] The one check of the live version against a floor
// newer than the library's 3.2: a command gated on it, and the `./mobx` model,
// both read the outcome here.
export async function checkTmuxVersion(
  client: TmuxConnection,
  required: TmuxVersion,
): Promise<TmuxVersionCheck> {
  const version = await queryTmuxVersion(client);
  return meetsTmuxVersion(version, required)
    ? { kind: "meets", version }
    : { kind: "short", required, actual: version };
}

// The live version is checked before a gated command is sent, so a caller on
// old tmux gets a typed, version-named precondition failure instead of
// whatever that tmux does with the command.
async function requireTmuxVersion(
  client: TmuxConnection,
  feature: string,
  required: TmuxVersion,
): Promise<TmuxVersion> {
  const check = await checkTmuxVersion(client, required);
  if (check.kind === "short") {
    throw new UnsupportedTmuxVersionError(
      feature,
      check.required,
      check.actual,
    );
  }
  return check.version;
}

// `-r` was added in tmux 3.5; on 3.2-3.4 tmux would answer with a raw
// "unknown flag" %error.
export async function requestReport(
  client: TmuxConnection,
  paneId: number,
  report: string,
): Promise<CommandResponse> {
  await requireTmuxVersion(
    client,
    "requestReport (refresh-client -r)",
    REQUEST_REPORT_MIN_VERSION,
  );
  return client.execute(refreshClientReport(paneId, report));
}

// On tmux 3.2, `refresh-client -l` makes the control client exit, so ungated
// it would kill the whole connection rather than fail one command.
export async function queryClipboard(
  client: TmuxConnection,
): Promise<CommandResponse> {
  await requireTmuxVersion(
    client,
    "queryClipboard (refresh-client -l)",
    QUERY_CLIPBOARD_MIN_VERSION,
  );
  return client.execute(refreshClientQueryClipboard());
}

export type { PaneLocation, CellSize, SplitPaneOptions };

/** Switch this client without copying its environment to the destination. */
export async function selectSession(
  client: Executor,
  sessionId: number,
): Promise<CommandResponse> {
  return client.execute(switchClient(sessionId));
}
/** Select a window, specifying its session for an unambiguous link. */
export async function selectWindow(
  client: Executor,
  windowId: number,
  sessionId?: number,
): Promise<CommandResponse> {
  return client.execute(encodeSelectWindow(windowId, sessionId));
}
/** Change the active pane in its window without switching sessions. */
export async function selectPane(
  client: Executor,
  paneId: number,
): Promise<CommandResponse> {
  return client.execute(encodeSelectPane(paneId));
}
/** Switch to an exact session, window and pane in one tmux command. */
export async function focusPane(
  client: Executor,
  location: PaneLocation,
): Promise<CommandResponse> {
  return client.execute(switchClient(location.sessionId, location));
}

export interface NewWindowOptions extends NewWindowPlacement, PaneProcess {
  /** Keep the pane after failure or after any exit (tmux 3.6+). Omit for tmux defaults. */
  readonly keepOnExit?: keyof typeof exitRetention;
  // [LAW:types-are-the-program] exception: a union would break consumers
  // extending this interface. Enforce exclusivity at the call boundary.
  /** Legacy alternative to keepOnExit. True means "failed". */
  readonly keepOnFailure?: boolean;
}

// [LAW:single-enforcer] Preserve the extensible options interface. Resolve
// the legacy spelling here before either launch path can allocate a window.
function windowRetention({ keepOnExit, keepOnFailure }: NewWindowOptions) {
  if (keepOnExit === undefined) {
    if (keepOnFailure === undefined || keepOnFailure === false)
      return undefined;
    if (keepOnFailure === true) return "failed";
    throw new RangeError("keepOnFailure must be a boolean");
  }
  if (keepOnFailure !== undefined)
    throw new RangeError("Choose either keepOnExit or keepOnFailure");
  if (
    typeof keepOnExit !== "string" ||
    !Object.hasOwn(exitRetention, keepOnExit)
  )
    throw new RangeError("keepOnExit must be always or failed");
  return keepOnExit;
}

// [LAW:no-silent-failure] A failure after allocation still transfers
// ownership. The caller needs the IDs even when the transport went away.
export class WindowSetupError extends Error {
  constructor(
    readonly created: NewWindowResult,
    cause: unknown,
  ) {
    super(
      `Created window ${created.windowId}, but pane ${created.paneId} setup failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "WindowSetupError";
  }
}

/** Return the window and pane IDs from the split itself. */
export async function splitPane(
  client: Executor,
  options: SplitPaneOptions,
): Promise<NewWindowResult> {
  return createResource(client, encodeSplitPane(options));
}
export async function resizePane(
  client: Executor,
  paneId: number,
  size: CellSize,
) {
  return client.execute(resize("pane", paneId, size));
}
export async function resizeWindow(
  client: Executor,
  windowId: number,
  size: CellSize,
) {
  return client.execute(resize("window", windowId, size));
}
export async function renameWindow(
  client: Executor,
  windowId: number,
  name: string,
) {
  return client.execute(rename("window", windowId, name));
}
export async function renameSession(
  client: Executor,
  sessionId: number,
  name: string,
) {
  return client.execute(rename("session", sessionId, name));
}
export async function closePane(client: Executor, paneId: number) {
  return client.execute(closeResource("pane", paneId));
}
/** Close the window across all of its links. */
export async function closeWindow(client: Executor, windowId: number) {
  return client.execute(closeResource("window", windowId));
}

type WindowLink = Pick<PaneLocation, "sessionId" | "windowId">;
type LinkClient = Pick<TmuxConnection, "connectionState" | "execute">;

/** Remove just this link on its original watcher. The window must survive elsewhere. */
export function unlinkWindow(selection: PaneSelection): Promise<void>;
/** Resolve the IDs on the supplied server. */
export function unlinkWindow(
  client: LinkClient,
  link: WindowLink,
): Promise<void>;
export async function unlinkWindow(
  client: LinkClient | PaneSelection,
  link?: WindowLink,
): Promise<void> {
  if (!("execute" in client))
    return unlinkWindow(selectedClient(client), client);
  if (!link) throw new TypeError("A connection requires a window link");
  const { sessionId, windowId } = link;
  const command = encodeUnlinkWindow(sessionId, windowId);
  if (client.connectionState.status !== "ready")
    throw new Error("Unlinking a window requires a ready connection");
  const { output } = successfulReply(await client.execute(command));
  if (output.length)
    throw new Error(
      `Cannot unlink window ${windowId} in session ${sessionId}: missing, final or duplicate link, or grouped sessions`,
    );
}

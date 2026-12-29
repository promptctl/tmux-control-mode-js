// src/protocol/encoder.ts
// Command string builders for tmux control mode.
// No runtime dependencies. Works in browser, Deno, Bun, Node.
//
// [LAW:one-source-of-truth] All command string construction lives here.
// Every command builder returns one `TmuxCommand` — no trailing newline.
// The transport layer (TmuxClient) adds the newline.
// [LAW:single-enforcer] All user-argument escaping goes through tmuxEscape.

import {
  isResourceId,
  paneIdOf,
  windowIdOf,
  sessionIdOf,
  paneTarget,
} from "./targets.js";
import { escapeFreeTextField } from "./free-text.js";
import { recordFormat } from "./record.js";
import { latin1ToText } from "./byte-codec.js";
import {
  type ClientSize,
  type CommandLine,
  type FormatSubscription,
  type SizeWindowId,
  type SubscriptionName,
  TmuxInvalidCommandError,
  parseClientSize,
  parseFormatSubscription,
  parseSizeWindowId,
  parseSubscriptionName,
} from "./command-input.js";
import {
  PaneAction,
  type NewWindowResult,
  type PauseMessage,
  type ContinueMessage,
} from "./types.js";
import { parseUint } from "./uint.js";

declare const oneCommand: unique symbol;

/**
 * One tmux command, which tmux answers with one reply block: what every
 * command builder here returns. It is a string, so it goes wherever a
 * command string does.
 */
// [LAW:types-are-the-program] `TmuxClient.request` counts a line's blocks by
//   its commands, so it takes only text that is one command: a string holding
//   `a ; b`, or a command tmux expands into more, would miscount the line.
export type TmuxCommand = string & { readonly [oneCommand]: true };

/** Commands tmux runs in order, at least one. */
export type CommandSequence = readonly [TmuxCommand, ...TmuxCommand[]];

function command(text: string): TmuxCommand {
  return text as TmuxCommand;
}

// [LAW:one-source-of-truth] Encoder owns the option shapes its commands render.
export interface SplitOptions {
  readonly vertical?: boolean;
  readonly target?: string | number;
}

/**
 * The process a pane runs: what tmux's `new-window` and `respawn-pane` both
 * take for it.
 */
export interface PaneProcess {
  /**
   * A command line for the pane's shell (`default-shell -c`), or a literal
   * program followed by its arguments. A program alone uses /usr/bin/env
   * and cannot contain "=". Omitted: an
   * interactive shell, or, from `respawnPane` on a pane that has run a
   * command, that command again.
   */
  readonly command?: string | readonly [program: string, ...args: string[]];
  /**
   * Variables for this process alone, on top of the session's environment,
   * which is not changed. Values arrive as written: tmux expands nothing in
   * them. The exceptions are `TMUX_PANE`, `SHELL` and `PWD`, which tmux sets
   * itself after these. `respawnPane` does not carry an earlier process's
   * over.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * The absolute directory the process starts in. Omitted: where tmux starts
   * a new window of the session from `newWindow`, the directory the pane was
   * created or last respawned with from `respawnPane`.
   */
  readonly cwd?: string;
}

/** Where `newWindow` and `newEmptyWindow` put the window. */
export interface NewWindowPlacement {
  /**
   * The session's id, as `listSessions()` reports it. tmux counts ids from 0
   * for each server, so one read from an earlier server names a different
   * session, or none.
   */
  readonly sessionId: number;
  /**
   * `true` makes the window the session's current one, so a terminal attached
   * to that session shows it. Otherwise it opens in the background.
   */
  readonly select?: boolean;
}

// [LAW:single-enforcer] The one quoting of an argument for a command line. A
// single-quoted tmux string holds any byte but `'`, which closes it, and a
// newline, which ends the command line. tmux joins adjacent quoted pieces
// into one argument, so `'` is written `'\''` and a newline `'"\n"'`: a
// double-quoted escape tmux's parser turns back into the byte (cmd-parse.y
// `yylex_token_escape`, present from 3.2). Only a NUL has no carrier.
export function tmuxEscape(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''").replace(/\n/g, `'"\\n"'`) + "'";
}

// [LAW:single-enforcer] For an argument tmux format-expands (new-window -c):
// '##' is tmux's literal '#', so '#S' or '#{...}' in a path stays as written.
export function tmuxFormatLiteral(arg: string): string {
  return tmuxEscape(arg.replaceAll("#", "##"));
}

export function refreshClientSize(width: number, height: number): TmuxCommand {
  const size = parseClientSize(width, height);
  if (size instanceof TmuxInvalidCommandError) throw size;
  return encodeClientSize(size);
}

// [LAW:one-source-of-truth] The per-window forms of `refresh-client -C`
// (cmd-refresh-client.c): `@W:WxH` sets this client's size for one window,
// `@W:` drops it, so the window reads this client's overall size again.
export function refreshClientWindowSize(
  windowId: number,
  width: number,
  height: number,
): TmuxCommand {
  const window = parseSizeWindowId(windowId);
  if (window instanceof TmuxInvalidCommandError) throw window;
  const size = parseClientSize(width, height);
  if (size instanceof TmuxInvalidCommandError) throw size;
  return encodeClientWindowSize(window, size);
}

export function refreshClientClearWindowSize(windowId: number): TmuxCommand {
  const window = parseSizeWindowId(windowId);
  if (window instanceof TmuxInvalidCommandError) throw window;
  return encodeClientWindowSize(window);
}

export function encodeClientSize({ width, height }: ClientSize): TmuxCommand {
  return command(`refresh-client -C ${width}x${height}`);
}

export function encodeClientWindowSize(
  windowId: SizeWindowId,
  size?: ClientSize,
): TmuxCommand {
  const dimensions = size === undefined ? "" : `${size.width}x${size.height}`;
  return command(`refresh-client -C @${windowId}:${dimensions}`);
}

// [LAW:one-source-of-truth] The fixed `-F` record formats behind the public
// listWindows/listPanes/listSessions records live here only; commands/index.ts
// just executes them and pane-output.ts parses their output, one field per
// entry. Each record is one line of tab-terminated fields (protocol/record.ts):
// several fields (names, paths, commands) are free text that can contain
// spaces, so space cannot be the delimiter. tmux refuses a window or session
// name holding a tab or newline ("invalid window name", confirmed live on 3.8)
// and a pane title holding any control character (screen.c `screen_set_title`),
// so those fields never hold either byte. tmux stores a session name
// (session.c `session_check_name`) and, from 3.8, a pane title (tmux.c
// `clean_name`) vis(3)-encoded, so a backslash in either reads `\\`: the name
// tmux itself shows and matches a target against. `pane_start_command` is
// tmux's own argv reconstruction (`cmd_stringify_argv`), which already writes
// them escaped. `pane_current_path` is a raw filesystem path and
// `pane_current_command` the process's name as the OS reports it
// (`osdep_get_name`); tmux passes both through byte for byte, so both go
// through `escapeFreeTextField`.
export const WINDOW_RECORD_FIELDS: readonly string[] = [
  "#{session_id}",
  "#{session_name}",
  "#{window_id}",
  "#{window_name}",
  "#{window_width}",
  "#{window_height}",
];

export const PANE_RECORD_FIELDS: readonly string[] = [
  "#{session_id}",
  "#{session_name}",
  "#{window_id}",
  "#{window_name}",
  "#{pane_id}",
  "#{pane_dead}",
  escapeFreeTextField("#{pane_current_path}"),
  "#{pane_pid}",
  "#{pane_start_command}",
  escapeFreeTextField("#{pane_current_command}"),
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_title}",
];

export const SESSION_RECORD_FIELDS: readonly string[] = [
  "#{session_id}",
  "#{session_name}",
  "#{session_windows}",
  "#{session_attached}",
];

/**
 * The `list-panes -F` format `parsePaneListLine` reads, unquoted: a tmux
 * command string quotes it, an argv passes it as is. The floating flag is
 * empty on tmux without floating panes.
 */
export const PANE_LIST_FORMAT =
  "#{pane_id} #{window_id} #{session_id} #{pane_floating_flag}";

export function listPaneTopology(
  target?: { windowId: number } | { paneId: number },
): TmuxCommand {
  const flags = !target
    ? "-a"
    : "windowId" in target
      ? `-a -f '#{==:#{window_id},${windowIdOf(target.windowId)}}'`
      : `-a -f '#{==:#{pane_id},${paneIdOf(target.paneId)}}'`;
  return command(`list-panes ${flags} -F '${PANE_LIST_FORMAT}'`);
}

function listCommand(name: string, fields: readonly string[]): TmuxCommand {
  return command(`${name} -F ${tmuxEscape(recordFormat(fields))}`);
}

export function listWindowsCommand(): TmuxCommand {
  return listCommand("list-windows -a", WINDOW_RECORD_FIELDS);
}

export function listPanesCommand(): TmuxCommand {
  return listCommand("list-panes -a", PANE_RECORD_FIELDS);
}

export function listSessionsCommand(): TmuxCommand {
  return listCommand("list-sessions", SESSION_RECORD_FIELDS);
}

export function refreshClientPaneAction(
  paneId: number,
  action: PaneAction,
): TmuxCommand {
  // [LAW:single-enforcer] tmux's command parser splits unquoted arguments on
  // ':' and rejects `%N:action`. Quote the entire pane:action token.
  return command(
    `refresh-client -A ${tmuxEscape(`${paneIdOf(paneId)}:${action}`)}`,
  );
}

export type OutputChange =
  | { readonly type: "output-disabled"; readonly paneId?: number }
  | { readonly type: "output-enabled"; readonly paneId?: number };

interface FlowReply {
  readonly notices: ReadonlyMap<string, PauseMessage | ContinueMessage>;
  readonly changes: readonly OutputChange[];
}

// [LAW:single-enforcer] Direct and bridged commands meet as text at the
// host. Consume one entry per reply block, including refused commands.
export function flowReplies(command: string) {
  if (!command.includes("refresh-client")) return;
  const replies: (FlowReply | undefined)[] = [];
  // A subscription's format can contain literal semicolons and command
  // text. Match from the previous separator only, keeping quoted and
  // escaped characters together. Stop at an incomplete argument.
  const parts =
    /\s*([a-zA-Z-]+)((?:[^;'"\\]|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)*)(?:;|$)/gy;
  for (const [, verb, args] of command.matchAll(parts)) {
    // [LAW:no-silent-failure] A command that can enqueue more commands
    // breaks positional correlation. Track only plain, one-reply prefixes.
    if (
      verb !== "refresh-client" &&
      (!/^(?:display-message|select-pane|select-window|switch-client|send-keys)$/.test(
        verb,
      ) ||
        /(?:^|\s)[{#}]/.test(args.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "")))
    )
      break;
    replies.push(verb === "refresh-client" ? flowReply(args) : undefined);
  }
  return replies.values();
}

function flowReply(args: string): FlowReply | undefined {
  const words = args
    .trim()
    .split(/\s+/)
    .flatMap((word) => {
      const joined = /^(["']?)(-[fA])([^'"]+)\1$/.exec(word);
      return joined ? [joined[2], joined[3]] : [word];
    });
  if (words[0] !== "-A" && words[0] !== "-f") return;
  const notices = new Map<string, PauseMessage | ContinueMessage>();
  const changes: OutputChange[] = [];
  for (let i = 0; i < words.length; i += 2) {
    if (words[i] === "-f") {
      const flags = /^(["']?)([\w!,=-]+)\1$/.exec(words[i + 1]);
      if (!flags) return;
      for (const flag of flags[2].split(",")) {
        if (flag === "no-output") changes.push({ type: "output-disabled" });
        if (flag === "!no-output") changes.push({ type: "output-enabled" });
      }
      continue;
    }
    if (words[i] !== "-A") return;
    const arg = /^(["']?)%(\d+):(pause|continue|on|off)\1$/.exec(words[i + 1]);
    if (!arg) return;
    const paneId = parseUint(arg[2]);
    if (paneId === undefined || !isResourceId(paneId)) return;
    const action = arg[3];
    if (action === PaneAction.Off)
      changes.push({ type: "output-disabled", paneId });
    if (action === PaneAction.On)
      changes.push({ type: "output-enabled", paneId });
    // [LAW:parse-dont-validate] Older tmux can return an inline pause
    // or continue. Only a matching action can make a row a notice.
    if (action === PaneAction.Pause || action === PaneAction.Continue)
      notices.set(`%${action} %${paneId}`, { type: action, paneId });
  }
  return { notices, changes };
}

// [LAW:one-source-of-truth] The end of a command line execute() writes
// (SPEC §5.6). tmux writes one reply block per command it runs for a line —
// none for `%hidden X=1`, two for `a ; b` or `if-shell -F 1 x` — and nothing
// on the wire says which line a block answers. So each command line is
// followed by a sentinel line naming no tmux command and carrying the line's
// identity and number. tmux answers it with exactly one block, its parse
// error, runs nothing and fires no hook. A client only accepts the echoed
// word for a line it has issued and is still awaiting.
const SENTINEL_PREFIX = "tmux-control-mode-js-sentinel-";
const UNKNOWN_COMMAND = "parse error: unknown command: ";
const SENTINEL_WORD = new RegExp(
  `^${SENTINEL_PREFIX}([a-z0-9_]+)-([1-9][0-9]*)$`,
);

/** tmux's reply to a line naming no command it knows, `name` (SPEC §5.3). */
export function unknownCommandReply(name: string): string {
  return `${UNKNOWN_COMMAND}${name}`;
}

export function sentinelWord(identity: string, lineNumber: number): string {
  return `${SENTINEL_PREFIX}${identity}-${lineNumber}`;
}

interface Sentinel {
  readonly identity: string;
  readonly lineNumber: number;
}

/** The identity and line number carried by one complete sentinel word. */
export function parseSentinelWord(word: string): Sentinel | null {
  const match = SENTINEL_WORD.exec(word);
  if (!match || match[0] !== word) return null;
  const lineNumber = parseUint(match[2]);
  return lineNumber === undefined ? null : { identity: match[1], lineNumber };
}

/** What execute() writes: the validated command line, then its sentinel. */
export function commandLine(
  command: CommandLine,
  lineNumber: number,
  identity: string,
): string {
  return `${command}\n${sentinelWord(identity, lineNumber)}\n`;
}

/**
 * A single diagnostic row can echo a whole sentinel word. The diagnostic
 * text can vary, and CRLF transports can leave trailing CR on the row.
 * Only the caller knows whether the block and identity can end a line.
 */
export function sentinelOfReply(
  output: readonly string[],
  acceptsIdentity: (identity: string) => boolean,
): Sentinel | null {
  if (output.length !== 1 || !output[0].includes(SENTINEL_PREFIX)) return null;
  // [LAW:parse-dont-validate] Diagnostic punctuation delimits words. Keep
  // hyphens and underscores with the alphanumerics they can extend.
  const row = output[0];
  const text = /\P{ASCII}/u.test(row) ? latin1ToText(row) : row;
  for (const word of text.split(/[^\p{L}\p{M}\p{N}_-]+/u)) {
    const sentinel = parseSentinelWord(word);
    if (sentinel && acceptsIdentity(sentinel.identity)) return sentinel;
  }
  return null;
}

// The refusal names the field and leaves the value out: an environment value
// is often a credential.
function processString(field: string, value: unknown): string {
  if (typeof value !== "string")
    throw new RangeError(`${field} must be a string`);
  if (value.includes("\0")) throw new RangeError(`${field} must hold no NUL`);
  requireUnicode(field, value);
  return value;
}

function nonEmpty(field: string, value: unknown): string {
  const text = processString(field, value);
  if (text === "") throw new RangeError(`${field} must not be empty`);
  return text;
}

// tmux resolves a relative directory against its own cwds, not the caller's,
// and never expands '~' in a quoted argument.
function absoluteDir(field: string, value: string): string {
  const path = processString(field, value);
  if (!path.startsWith("/"))
    throw new RangeError(`${field} must be an absolute path`);
  return path;
}

// tmux splits a -e argument at its first '=' and silently drops one that has
// none, so a name holding '=' would set a different variable and an empty
// name none at all. A refused name is not quoted either: one written as
// `NAME=value` holds the value.
function environmentEntry(name: string, value: string): string {
  if (name === "" || name.includes("=")) {
    throw new RangeError(
      "PaneProcess.environment name must be non-empty and hold no '='",
    );
  }
  processString("PaneProcess.environment name", name);
  return `${name}=${processString(`PaneProcess.environment value of ${name}`, value)}`;
}

// [LAW:no-silent-failure] UTF-8 replaces an unpaired surrogate, which
// could change a literal path or submit a different reply.
export function requireUnicode(field: string, value: string) {
  if (/[\uD800-\uDFFF]/u.test(value))
    throw new RangeError(`${field} must be valid Unicode`);
}

// [LAW:types-are-the-program] A string asks tmux for shell evaluation.
// A vector always names one executable, even when it takes no arguments.
const commandField = "PaneProcess.command";

function programWords(command: unknown): [string, ...string[]] {
  if (!Array.isArray(command) || !command.length)
    throw new RangeError(
      `${commandField} needs a program and optional arguments`,
    );
  const program = nonEmpty(`${commandField} program`, command[0]);
  // [LAW:parse-dont-validate] Array.from also visits holes in JavaScript arrays.
  const args = Array.from(command.slice(1), (word: unknown) =>
    processString(`${commandField} argument`, word),
  );
  return [program, ...args];
}

function commandWords(command: PaneProcess["command"]): string[] {
  if (command === undefined) return [];
  if (typeof command === "string")
    return ["--", tmuxEscape(nonEmpty(commandField, command))];
  const words = programWords(command);
  if (words.length > 1) return ["--", ...words.map(tmuxEscape)];
  // tmux runs a single word through default-shell. env preserves argv.
  return ["--", "/usr/bin/env", "--", tmuxEscape(envProgram(words[0]))];
}

// [LAW:no-silent-failure] Even after --, env consumes assignments.
function envProgram(program: string): string {
  if (program.includes("=") || program === "-")
    throw new RangeError(
      "A program launched with env cannot be '-' or contain '='",
    );
  return program;
}

// [LAW:no-ambient-temporal-coupling] tmux silently falls back to HOME
// when -c fails. Change directory in the process that execs the command.
export function inDirectory(
  directory: string,
  command: readonly string[],
): readonly [string, ...string[]] {
  const path = absoluteDir("directory", directory);
  const [program, ...args] = programWords(command);
  // No shell processes application arguments. The same child changes
  // directory and execs the program so a failed chdir prevents execution.
  return [
    "/usr/bin/env",
    "-C",
    path,
    "--",
    `PWD=${path}`,
    envProgram(program),
    ...args,
  ];
}

// [LAW:one-source-of-truth] How a pane's process is written for tmux, shared
// by new-window and respawn-pane: `[-c dir] [-e NAME=VALUE]... [-- command]`.
// tmux format-expands -c but neither -e nor the command (verified on 3.2a and
// 3.8). '--' ends tmux's flag parsing, so a command starting with '-' is the
// command (without it, `respawn-pane '-k'` kills a live pane).
// [LAW:single-enforcer] The one place a caller's process becomes command
// text, so the one place a value tmux would honor somewhere else is refused:
// an empty command is not "the default shell" (tmux 3.8 makes an empty pane
// of it).
function paneProcessArgs({
  command,
  environment = {},
  cwd,
}: PaneProcess): string {
  if (
    typeof environment !== "object" ||
    environment === null ||
    Array.isArray(environment)
  )
    throw new RangeError(
      "PaneProcess.environment must be an object of string values",
    );
  const args = [
    ...(cwd === undefined
      ? []
      : ["-c", tmuxFormatLiteral(absoluteDir("PaneProcess.cwd", cwd))]),
    ...Object.entries(environment).flatMap(([name, value]) => [
      "-e",
      tmuxEscape(environmentEntry(name, value)),
    ]),
    ...commandWords(command),
  ];
  return args.map((arg) => ` ${arg}`).join("");
}

// [LAW:one-source-of-truth] new-window's target and its `-P -F` reply record
// live here only; pane-output.ts's parseNewWindowReply is the sole reader.
// `$N:` is the session with id N and nothing else: an id is the one session
// target tmux resolves without falling back to a name, a prefix, a glob or a
// client's name, and the ':' leaves the window index to tmux. -d creates the
// window without selecting it, so no attached client's view changes.
export const NEW_WINDOW_REPLY_FIELDS: readonly string[] = [
  "#{window_id}",
  "#{pane_id}",
];

const createdIds = `-P -F ${tmuxEscape(recordFormat(NEW_WINDOW_REPLY_FIELDS))}`;

function detachedFlag(select: boolean | undefined): string {
  if (select !== undefined && typeof select !== "boolean")
    throw new RangeError("select must be a boolean");
  return select ? "" : " -d";
}

function newWindowIn({ sessionId, select }: NewWindowPlacement): string {
  return `new-window${detachedFlag(select)} -t ${tmuxEscape(`${sessionIdOf(sessionId)}:`)} ${createdIds}`;
}

export function newWindow(
  placement: NewWindowPlacement,
  paneProcess: PaneProcess,
): TmuxCommand {
  return command(newWindowIn(placement) + paneProcessArgs(paneProcess));
}

// -E (tmux 3.8) makes the window's pane with no process in it.
export function newEmptyWindow(placement: NewWindowPlacement): TmuxCommand {
  return command(`${newWindowIn(placement)} -E`);
}

// [LAW:one-source-of-truth] respawn-pane wire format lives here only. No -k:
// a pane whose process is alive is refused by tmux, not killed.
export function respawnPane(
  paneId: number,
  paneProcess: PaneProcess,
): TmuxCommand {
  return command(respawn(paneIdOf(paneId), paneProcessArgs(paneProcess)));
}

export function refreshClientSubscribe(
  name: string,
  what: string,
  format: string,
): TmuxCommand {
  const subscription = parseFormatSubscription(name, what, format);
  if (subscription instanceof TmuxInvalidCommandError) throw subscription;
  return encodeFormatSubscription(subscription);
}

export function encodeFormatSubscription([
  name,
  what,
  format,
]: FormatSubscription): TmuxCommand {
  return command(
    `refresh-client -B ${tmuxEscape(name)}:${tmuxEscape(what)}:${tmuxEscape(format)}`,
  );
}

export function refreshClientUnsubscribe(name: string): TmuxCommand {
  const parsedName = parseSubscriptionName(name);
  if (parsedName instanceof TmuxInvalidCommandError) throw parsedName;
  return encodeFormatUnsubscribe(parsedName);
}

export function encodeFormatUnsubscribe(name: SubscriptionName): TmuxCommand {
  return command(`refresh-client -B ${tmuxEscape(name)}`);
}

const utf8Encoder = new TextEncoder();

// [LAW:one-source-of-truth] send-keys wire format lives here only. `-H` takes
// each key as one hex byte, which tmux writes to the pane's pty unchanged — so
// any byte sequence crosses intact, including a mouse report's raw
// coordinate bytes (≥ 0x80) that no text encoding can carry.
// Returns null for empty input — no valid wire form exists for zero keys.
// [LAW:types-are-the-program] string | null carries the command/no-command
// variability; callers handle the null case by structure.
export function sendKeyBytes(
  target: string | number,
  bytes: Uint8Array,
): TmuxCommand | null {
  const at = paneTarget(target);
  if (bytes.length === 0) return null;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return command(`send-keys -H -t ${tmuxEscape(at)} ${hex.join(" ")}`);
}

// [LAW:parse-dont-validate] Only these names can enter tmux key lookup.
// An unknown key would otherwise be typed literally.
const keyNames = {
  Enter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "BSpace",
  Delete: "DC",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PPage",
  PageDown: "NPage",
  "Ctrl+C": "C-c",
  "Ctrl+D": "C-d",
  "Ctrl+Z": "C-z",
} as const;
export type NamedKey = keyof typeof keyNames;

export function pressKey(paneId: number, key: NamedKey): string {
  if (typeof key !== "string" || !Object.hasOwn(keyNames, key))
    throw new TypeError("Unsupported terminal key");
  return "send-keys -t " + tmuxEscape(paneIdOf(paneId)) + " " + keyNames[key];
}

// Text keys are their UTF-8 bytes.
export function sendKeys(
  target: string | number,
  keys: string,
): TmuxCommand | null {
  return sendKeyBytes(target, utf8Encoder.encode(keys));
}

// [LAW:one-source-of-truth] split-window wire format lives here only.
export function splitWindow(options: SplitOptions = {}): TmuxCommand {
  const dirFlag = options.vertical === true ? "-v" : "-h";
  const targetPart =
    options.target !== undefined
      ? ` -t ${tmuxEscape(paneTarget(options.target))}`
      : "";
  return command(`split-window ${dirFlag}${targetPart}`);
}

// [LAW:one-source-of-truth] refresh-client -f wire format lives here only.
export function refreshClientSetFlags(flags: readonly string[]): TmuxCommand {
  return command(`refresh-client -f ${tmuxEscape(flags.join(","))}`);
}

export function refreshClientClearFlags(flags: readonly string[]): TmuxCommand {
  return refreshClientSetFlags(flags.map((f) => `!${f}`));
}

// [LAW:one-source-of-truth] refresh-client -r wire format lives here only.
export function refreshClientReport(
  paneId: number,
  report: string,
): TmuxCommand {
  return command(
    `refresh-client -r ${tmuxEscape(`${paneIdOf(paneId)}:${report}`)}`,
  );
}

// [LAW:one-source-of-truth] refresh-client -l wire format lives here only.
export function refreshClientQueryClipboard(): TmuxCommand {
  return command(`refresh-client -l`);
}

// [LAW:one-source-of-truth] The version-probe wire format lives here only.
// `#{version}` is a format variable present since tmux 2.4 (verified in the
// tmux 3.2 source, format.c — our load-bearing floor), so this probe resolves
// across the entire supported range. In control mode the reply is a single
// %output line carrying the version string (e.g. `3.5a`).
export function displayMessageVersion(): TmuxCommand {
  return displayMessageFormat("#{version}");
}

// [LAW:one-source-of-truth] The server-pid probe wire format lives here only;
// its reply grammar lives in commands/index.ts (serverPid). `#{pid}` is the
// server's own pid.
export function displayMessageServerPid(): TmuxCommand {
  return displayMessageFormat("#{pid}");
}

// [LAW:one-source-of-truth] The pane-cwd read wire format lives here only;
// its reply grammar is parsePaneCwdLine (pane-output.ts). A newline in the
// path would end the reply line, so the reply is a one-field record.
export const PANE_CWD_REPLY_FIELDS: readonly string[] = [
  escapeFreeTextField("#{pane_current_path}"),
];

export function displayMessagePaneCwd(paneId: number): TmuxCommand {
  return displayMessageFormat(
    recordFormat(PANE_CWD_REPLY_FIELDS),
    paneIdOf(paneId),
  );
}

// [LAW:one-source-of-truth] A one-off read of a format, expanded for
// `target` or the client's own current pane, is built here only: the value
// a subscription with that format reports, read once.
export function displayMessageFormat(
  format: string,
  target?: string,
): TmuxCommand {
  const at = target === undefined ? "" : ` -t ${tmuxEscape(target)}`;
  return command(`display-message -p${at} ${tmuxEscape(format)}`);
}

// [LAW:one-source-of-truth] Like subscriptions, list-panes expands a
// format without display-message's extra strftime pass. Filter inside
// the attached session. A bare -t %N or @N can pick another session's link.
export function listFormat(format: string, target?: string): string {
  const scope = target === undefined ? "" : " -s";
  const filter =
    target === undefined
      ? "#{pane_active}"
      : target.startsWith("%")
        ? "#{==:#{pane_id}," + target + "}"
        : "#{&&:#{pane_active},#{==:#{window_id}," + target + "}}";
  return (
    "list-panes" +
    scope +
    " -f " +
    tmuxEscape(filter) +
    " -F " +
    tmuxEscape(format)
  );
}

// [LAW:one-source-of-truth] A TTY path is a name too, and need not fit in a
// space-delimited token or a single unescaped tab field.
export const OWN_CLIENT_REPLY_FIELDS = [
  "#{client_pid}",
  "#{client_flags}",
  escapeFreeTextField("#{client_name}"),
] as const;

export function displayMessageOwnClient(): TmuxCommand {
  return displayMessageFormat(recordFormat(OWN_CLIENT_REPLY_FIELDS));
}

// [LAW:one-source-of-truth] Detach byte sequence lives here only.
// Returns just "\n" — a bare newline causes tmux to exit (SPEC §4.1).
// This is NOT a command and does NOT go through execute().
export function detachClient(): string {
  return "\n";
}

export interface PaneLocation {
  readonly windowIndex?: number;
  readonly sessionId: number;
  readonly windowId: number;
  readonly paneId: number;
}

// [LAW:one-source-of-truth] Linked windows share pane IDs. Include the
// session so both focus and process environment come from the requested one.
export function paneAddress(
  sessionId: number,
  windowId: number,
  paneId: number,
) {
  return `${sessionIdOf(sessionId)}:${windowIdOf(windowId)}.${paneIdOf(paneId)}`;
}

// display-message may combine a requested window with a pane that has
// since moved. Read the evidence only from a member of this window.
export function listSelectedPane(
  { sessionId, windowId, paneId }: PaneLocation,
  format: string,
): TmuxCommand {
  const window = `${sessionIdOf(sessionId)}:${windowIdOf(windowId)}`;
  const filter = `#{==:#{pane_id},${paneIdOf(paneId)}}`;
  return command(
    `list-panes -t ${tmuxEscape(window)} -f ${tmuxEscape(filter)} -F ${tmuxEscape(format)}`,
  );
}

export function switchClient(sessionId: number): string {
  return `switch-client -E -t ${tmuxEscape(sessionIdOf(sessionId))}`;
}

function respawn(target: string, args: string) {
  return `respawn-pane -t ${tmuxEscape(target)}${args}`;
}

// [LAW:one-source-of-truth] Public choices and their tmux spellings.
export const exitRetention = { always: "on", failed: "failed" } as const;
// [LAW:no-ambient-temporal-coupling] Validate and freeze placement and
// process arguments before the version probe, whichever launch tmux supports.
export function prepareRetainedWindow(
  options: NewWindowPlacement & PaneProcess,
  mode: keyof typeof exitRetention,
) {
  const { sessionId, select } = options;
  const create = newWindowIn({ sessionId, select });
  const args = paneProcessArgs(options);
  const option = `remain-on-exit ${exitRetention[mode]}`;
  const retain = (id: number, quiet = false) =>
    `set-option -p${quiet ? "q" : ""} -t ${paneIdOf(id)} ${option}`;
  return {
    empty: command(`${create} -E`),
    retain,
    start: ({ windowId, paneId }: NewWindowResult) =>
      respawn(paneAddress(sessionId, windowId, paneId), args),
    // [LAW:no-ambient-temporal-coupling] On 3.6–3.7, -E is unavailable
    // and respawn can crash the server. Install the window default before
    // forking: a hook can yield while the child exits. -o refuses to
    // overwrite an explicit option installed by an after-new-window hook.
    temporary: `${create} -- /bin/cat -u`,
    split({ windowId, paneId }: NewWindowResult) {
      const split = splitWindow({
        target: paneAddress(sessionId, windowId, paneId),
        vertical: true,
      });
      // Ask tmux to leave only the minimum space for the temporary pane.
      return `set-option -wo -t ${windowIdOf(windowId)} ${option} ; ${split} -l 100% ${createdIds}${args}`;
    },
    finish(temporary: NewWindowResult, paneId: number) {
      // A successful process may already be gone in failure-only mode.
      return `${retain(paneId, mode === "failed")} ; set-option -wu -t ${windowIdOf(temporary.windowId)} remain-on-exit ; ${closeResource("pane", temporary.paneId)}`;
    },
  };
}

export interface SplitPaneOptions extends PaneProcess {
  readonly paneId: number;
  /** Horizontal places the panes side by side. Vertical stacks them. */
  readonly orientation: "horizontal" | "vertical";
  /** Select the new pane. By default the old pane stays active. */
  readonly select?: boolean;
}

export function splitPane(options: SplitPaneOptions): string {
  const { paneId, orientation, select } = options;
  if (orientation !== "horizontal" && orientation !== "vertical")
    throw new RangeError("Expected horizontal or vertical orientation");
  const split = splitWindow({
    target: paneIdOf(paneId),
    vertical: orientation === "vertical",
  });
  return `${split}${detachedFlag(select)} ${createdIds}${paneProcessArgs(options)}`;
}

export function closeResource(kind: "pane" | "window", id: number): string {
  return `kill-${kind} -t ${kind === "pane" ? paneIdOf(id) : windowIdOf(id)}`;
}

// [LAW:no-ambient-temporal-coupling] Decide and act in one tmux queue.
// if-shell tolerates a missing target. Check the resolved IDs as well.
export const guardedActionRefusal = "refused";

function guardedAction(
  target: string,
  condition: string,
  action: string,
): string {
  return `if-shell -F -t ${tmuxEscape(target)} ${tmuxEscape(condition)} ${tmuxEscape(action)} 'display-message -p ${guardedActionRefusal}'`;
}

// A qualified %pane can resolve outside the named window. Inspect
// the window's actual panes, including pane-local option overrides.
function paneMember(paneId: number, value: string) {
  return `#{P:#{?#{==:#{pane_id},${paneIdOf(paneId)}},${value},}}`;
}

export function sendToPaneOnly(
  { sessionId, windowId, paneId }: PaneLocation,
  text: string,
): string | null {
  requireUnicode("Pane input", text);
  const send = sendKeys(paneId, text);
  if (!send) return null;
  const session = sessionIdOf(sessionId);
  const window = windowIdOf(windowId);
  const state =
    "#{?pane_pid,1,0}/#{pane_dead}/#{pane_in_mode}/#{pane_input_off}/#{pane_synchronized}";
  const member = paneMember(paneId, state);
  const allowed = `#{==:#{session_id}/#{window_id}/${member},${session}/${window}/1/0/0/0/0}`;
  return guardedAction(`${session}:${window}`, allowed, send);
}

// Group members share links. Count one x per matching index in this session.
const groupSize = "#{?session_grouped,#{session_group_size},1}";
function matchingLinks(window: string) {
  return `#{W:#{?#{==:#{window_id},${window}},x,}}`;
}

export function linkWindow(
  { sessionId, windowId, paneId }: PaneLocation,
  destinationId: number,
  windowIndex: number,
): string {
  const session = sessionIdOf(sessionId);
  const window = windowIdOf(windowId);
  const source = `${session}:${window}`;
  const destination = sessionIdOf(destinationId);
  // Only an existing destination with no link and no group peers gives 1/.
  const links = `#{S:#{?#{==:#{session_id},${destination}},${groupSize}/${matchingLinks(window)},}}`;
  const state = `#{session_id}/#{window_id}/${matchingLinks(window)}/${paneMember(paneId, "x")}/${links}`;
  return guardedAction(
    source,
    `#{==:${state},${session}/${window}/x/x/1/}`,
    `link-window -d -s ${tmuxEscape(source)} -t ${tmuxEscape(`${destination}:${windowIndex}`)}`,
  );
}

export function unlinkWindow(
  sessionId: number,
  windowId: number,
  windowIndex?: number,
): string {
  const session = sessionIdOf(sessionId);
  const window = windowIdOf(windowId);
  const target = `${session}:${window}`;
  // window_linked counts actual links, whereas
  // tmux 3.6's native unlink check also counts queued event references.
  const state = `#{session_id}/#{window_id}/#{window_linked}/${groupSize}/${matchingLinks(window)}`;
  // [LAW:no-ambient-temporal-coupling] A second link may have disappeared and made the wrong slot unique.
  const slot = windowIndex === undefined ? "" : "/#{window_index}";
  const expected = windowIndex === undefined ? "" : "/" + windowIndex;
  const unique = `#{==:${state}${slot},${session}/${window}/1/1/x${expected}}`;
  return guardedAction(
    target,
    unique,
    `unlink-window -t ${tmuxEscape(target)}`,
  );
}

// src/protocol/parser.ts
// Streaming, line-oriented, push-based parser for the tmux control mode protocol.
// Pure TypeScript — no Node.js dependencies. Works in browser, Deno, Bun.

import type {
  BeginMessage,
  EndMessage,
  ErrorMessage,
  ProtocolErrorMessage,
  TmuxMessage,
} from "./types.js";
import { CONTROL_FLAGS, isGuardFlags } from "./types.js";
import { sentinelLineNumber } from "./encoder.js";
import { decodeOctalEscapes } from "./decode.js";
import { windowLayoutFields } from "./layout.js";
import { parseUint } from "./uint.js";

// ---------------------------------------------------------------------------
// Field readers — one per field convention
// [LAW:one-source-of-truth] Canonical ID and number reading lives here only.
// ---------------------------------------------------------------------------

/**
 * Thrown by a per-type parser only, for a line it cannot read: too few fields
 * or a number field that is not one. `processLine` turns it into the
 * `protocol-error` report.
 *
 * [LAW:single-enforcer] The one way a per-type parser says "malformed".
 */
class MalformedLine extends Error {}

function malformed(): never {
  throw new MalformedLine();
}

/** Read an unsigned decimal field, or the line is malformed. */
function readUint(raw: string): number {
  return parseUint(raw) ?? malformed();
}

/** Read `<prefix>N` (`%N`, `@N`, `$N`) → N, or the line is malformed. */
function readPrefixedId(prefix: "%" | "@" | "$", raw: string): number {
  return raw.startsWith(prefix) ? readUint(raw.slice(1)) : malformed();
}

function parsePaneId(raw: string): number {
  return readPrefixedId("%", raw);
}

function parseWindowId(raw: string): number {
  return readPrefixedId("@", raw);
}

function parseSessionId(raw: string): number {
  return readPrefixedId("$", raw);
}

// ---------------------------------------------------------------------------
// Per-type line parsers
// [LAW:one-type-per-behavior] Guard messages share one parser (parseGuard).
// [LAW:one-source-of-truth] The dispatch table is the single mapping from
// wire type-string to parser function.
// ---------------------------------------------------------------------------

// A per-type parser returns its message or throws `MalformedLine`.
type LineParseFn = (args: string) => TmuxMessage;

function guardFields(args: string): Omit<BeginMessage, "type"> | undefined {
  const parts = args.split(" ", 4);
  // [LAW:parse-dont-validate] SPEC §5.1 defines exactly three fields.
  if (parts.length !== 3) return undefined;
  const timestamp = parseUint(parts[0]);
  const commandNumber = parseUint(parts[1]);
  const flags = parseUint(parts[2]);
  return timestamp !== undefined &&
    commandNumber !== undefined &&
    isGuardFlags(flags)
    ? { timestamp, commandNumber, flags }
    : undefined;
}

function parseGuard(
  type: "begin" | "end" | "error",
  args: string,
): TmuxMessage {
  return { type, ...(guardFields(args) ?? malformed()) };
}

// A damaged guard still identifying this command must close the block.
// tmux gives arbitrary reply text no escaping, so a line in this form
// and an actual missing or damaged field are indistinguishable.
function damagedGuard(begin: BeginMessage, args: string): boolean {
  const [timestamp, number, flags, extra] = args.split(" ", 4);
  return (
    timestamp === String(begin.timestamp) &&
    extra === undefined &&
    (number === String(begin.commandNumber) || flags === String(begin.flags))
  );
}

function parseOutput(args: string): TmuxMessage {
  const spaceIdx = args.indexOf(" ");
  if (spaceIdx === -1) malformed();
  const paneRaw = args.slice(0, spaceIdx);
  const value = args.slice(spaceIdx + 1);
  return {
    type: "output",
    paneId: parsePaneId(paneRaw),
    data: decodeOctalEscapes(value),
  };
}

function parseExtendedOutput(args: string): TmuxMessage {
  // Format: %<paneId> <age> [reserved...] : <value>
  const colonIdx = args.indexOf(" : ");
  if (colonIdx === -1) malformed();
  const head = args.slice(0, colonIdx);
  const value = args.slice(colonIdx + 3);
  const parts = head.split(" ");
  if (parts.length < 2) malformed();
  return {
    type: "extended-output",
    paneId: parsePaneId(parts[0]),
    age: readUint(parts[1]),
    data: decodeOctalEscapes(value),
  };
}

function parsePaneIdOnly(
  type: "pause" | "continue" | "pane-mode-changed",
): LineParseFn {
  return (args: string): TmuxMessage => {
    const paneRaw = args.split(" ")[0];
    if (!paneRaw) malformed();
    return { type, paneId: parsePaneId(paneRaw) } as TmuxMessage;
  };
}

function parseWindowIdOnly(
  type:
    | "window-add"
    | "window-close"
    | "unlinked-window-add"
    | "unlinked-window-close",
): LineParseFn {
  return (args: string): TmuxMessage => {
    const winRaw = args.split(" ")[0];
    if (!winRaw) malformed();
    return { type, windowId: parseWindowId(winRaw) } as TmuxMessage;
  };
}

function parseWindowRenamed(
  type: "window-renamed" | "unlinked-window-renamed",
): LineParseFn {
  return (args: string): TmuxMessage => {
    const spaceIdx = args.indexOf(" ");
    if (spaceIdx === -1) malformed();
    return {
      type,
      windowId: parseWindowId(args.slice(0, spaceIdx)),
      name: args.slice(spaceIdx + 1),
    } as TmuxMessage;
  };
}

function parseWindowPaneChanged(args: string): TmuxMessage {
  const parts = args.split(" ");
  if (parts.length < 2) malformed();
  return {
    type: "window-pane-changed",
    windowId: parseWindowId(parts[0]),
    paneId: parsePaneId(parts[1]),
  };
}

function parseLayoutChange(args: string): TmuxMessage {
  const parts = args.split(" ");
  if (parts.length < 4) malformed();
  return {
    type: "layout-change",
    windowId: parseWindowId(parts[0]),
    ...windowLayoutFields(parts[1], parts[2], parts[3]),
  };
}

function parseSessionWithName(
  type: "session-changed" | "session-renamed",
): LineParseFn {
  return (args: string): TmuxMessage => {
    const spaceIdx = args.indexOf(" ");
    if (spaceIdx === -1) malformed();
    return {
      type,
      sessionId: parseSessionId(args.slice(0, spaceIdx)),
      name: args.slice(spaceIdx + 1),
    } as TmuxMessage;
  };
}

function parseSessionsChanged(_args: string): TmuxMessage {
  return { type: "sessions-changed" };
}

function parseSessionWindowChanged(args: string): TmuxMessage {
  const parts = args.split(" ");
  if (parts.length < 2) malformed();
  return {
    type: "session-window-changed",
    sessionId: parseSessionId(parts[0]),
    windowId: parseWindowId(parts[1]),
  };
}

function parseClientSessionChanged(args: string): TmuxMessage {
  const spaceIdx = args.indexOf(" $");
  if (spaceIdx <= 0) malformed();
  const rest = args.slice(spaceIdx + 1);
  const spaceIdx2 = rest.indexOf(" ");
  if (spaceIdx2 === -1) malformed();
  return {
    type: "client-session-changed",
    clientName: args.slice(0, spaceIdx),
    sessionId: parseSessionId(rest.slice(0, spaceIdx2)),
    name: rest.slice(spaceIdx2 + 1),
  };
}

function parseClientDetached(clientName: string): TmuxMessage {
  if (!clientName) malformed();
  return { type: "client-detached", clientName };
}

function parseNameOnly(
  type: "paste-buffer-changed" | "paste-buffer-deleted",
): LineParseFn {
  return (name: string): TmuxMessage => {
    if (!name) malformed();
    return { type, name };
  };
}

// <name> <session-id> <window-id> <window-index> <pane-id> [reserved...]
const subscriptionHeader =
  /^(.*) (?:\$(\d+)|-) (?:@(\d+)|-) (?:(\d+)|-) (?:%(\d+)|-)(?: .*)?$/s;

// A '-' in a subscription leaves its numeric capture absent.
function subscriptionNumber(digits: string | undefined): number {
  return digits === undefined ? -1 : readUint(digits);
}

function parseSubscriptionChanged(args: string): TmuxMessage {
  // [LAW:parse-dont-validate] -B delimits the name with a colon, so it
  // can contain spaces and even IDs. Find the last complete tuple before
  // the first ' : '. Everything after it belongs to the format value.
  const colonIdx = args.indexOf(" : ");
  if (colonIdx === -1) malformed();
  const fields = subscriptionHeader.exec(args.slice(0, colonIdx));
  if (!fields) malformed();
  const [, name, session, window, index, pane] = fields;
  return {
    type: "subscription-changed",
    name,
    sessionId: subscriptionNumber(session),
    windowId: subscriptionNumber(window),
    windowIndex: subscriptionNumber(index),
    paneId: subscriptionNumber(pane),
    value: args.slice(colonIdx + 3),
  };
}

function parseMessageMsg(args: string): TmuxMessage {
  return { type: "message", message: args };
}

function parseConfigError(args: string): TmuxMessage {
  return { type: "config-error", error: args };
}

function parseExit(args: string): TmuxMessage {
  const reason = args.length > 0 ? args : undefined;
  // [LAW:dataflow-not-control-flow] Both paths produce the same type; variability
  // is in the value (undefined vs string), not in whether we construct the object.
  return { type: "exit", reason };
}

// ---------------------------------------------------------------------------
// Dispatch table
// [LAW:one-source-of-truth] Single mapping from wire type to parser.
// [LAW:dataflow-not-control-flow] Lookup replaces a chain of if/else branches.
// ---------------------------------------------------------------------------

const PARSERS: ReadonlyMap<string, LineParseFn> = new Map<string, LineParseFn>([
  ["begin", (args) => parseGuard("begin", args)],
  ["end", (args) => parseGuard("end", args)],
  ["error", (args) => parseGuard("error", args)],
  ["output", parseOutput],
  ["extended-output", parseExtendedOutput],
  ["pause", parsePaneIdOnly("pause")],
  ["continue", parsePaneIdOnly("continue")],
  ["pane-mode-changed", parsePaneIdOnly("pane-mode-changed")],
  ["window-add", parseWindowIdOnly("window-add")],
  ["window-close", parseWindowIdOnly("window-close")],
  ["window-renamed", parseWindowRenamed("window-renamed")],
  ["window-pane-changed", parseWindowPaneChanged],
  ["unlinked-window-add", parseWindowIdOnly("unlinked-window-add")],
  ["unlinked-window-close", parseWindowIdOnly("unlinked-window-close")],
  ["unlinked-window-renamed", parseWindowRenamed("unlinked-window-renamed")],
  ["layout-change", parseLayoutChange],
  ["session-changed", parseSessionWithName("session-changed")],
  ["session-renamed", parseSessionWithName("session-renamed")],
  ["sessions-changed", parseSessionsChanged],
  ["session-window-changed", parseSessionWindowChanged],
  ["client-session-changed", parseClientSessionChanged],
  ["client-detached", parseClientDetached],
  ["paste-buffer-changed", parseNameOnly("paste-buffer-changed")],
  ["paste-buffer-deleted", parseNameOnly("paste-buffer-deleted")],
  ["subscription-changed", parseSubscriptionChanged],
  ["message", parseMessageMsg],
  ["config-error", parseConfigError],
  ["exit", parseExit],
]);

/**
 * Every SPEC §23 server→client wire type the parser recognises, derived from
 * the one dispatch table above. This is the runtime enumeration of the §23
 * catalogue — the conformance gate reconciles it against SPEC.md §23 and its
 * own coverage table so the doc, the parser, and the tests cannot drift apart.
 *
 * [LAW:one-source-of-truth] Adding a `%name` to `PARSERS` adds it here with no
 * second edit; there is no hand-maintained parallel list to fall out of sync.
 */
export const WIRE_MESSAGE_TYPES: ReadonlySet<string> = new Set(PARSERS.keys());

/** One complete response, including the raw output and the guard that closed it. */
export interface ReplyBlock {
  readonly begin: BeginMessage;
  readonly output: string[];
  readonly terminator:
    | EndMessage
    | ErrorMessage
    | Extract<ProtocolErrorMessage, { kind: "terminator" }>;
}

interface OpenBlock {
  readonly at: "in-block";
  readonly begin: BeginMessage;
  readonly startup: boolean;
  body: "empty" | "sentinel" | "data";
  mismatch?: { line: string; following: string[] };
  // [LAW:types-are-the-program] Streaming callers retain no copy of the output.
  readonly reply?: { output: string[]; onBlock: (block: ReplyBlock) => void };
}

// [LAW:types-are-the-program] Where the stream stands: between response
// blocks, inside the block a %begin opened, or past a %begin the parser could
// not read. That block's lines cannot be tied to a command, nor told apart
// from what follows it, so synchronization is lost until `reset()`.
type StreamPosition =
  | { readonly at: "before-startup" }
  | { readonly at: "between-blocks" }
  | OpenBlock
  | { readonly at: "lost-sync" };

type Deliver = <Args extends unknown[]>(
  callback: (...args: Args) => void,
  ...args: Args
) => void;

const BEFORE_STARTUP: StreamPosition = { at: "before-startup" };
const BETWEEN_BLOCKS: StreamPosition = { at: "between-blocks" };
const LOST_SYNC: StreamPosition = { at: "lost-sync" };

// What `tmux -CC` writes before any protocol output (SPEC.md §12).
const DCS_INTRODUCER = "\x1bP1000p";

// ---------------------------------------------------------------------------
// TmuxParser
// ---------------------------------------------------------------------------

/**
 * Streaming, push-based parser for the tmux control mode protocol.
 *
 * Accepts arbitrary text chunks via `feed()` and emits parsed `TmuxMessage`
 * objects through the `onMessage` callback. Handles line buffering for chunks
 * that split across line boundaries.
 *
 * Response block tracking: every non-terminator line that arrives while a
 * `%begin` is active — regardless of leading byte — is a command output line
 * (see SPEC_MANIFEST §4 Invariant 4.1, Block Purity). These are forwarded via
 * the optional `onOutputLine` callback with the associated command number.
 * Supplying `onBlock` also collects those lines into a `ReplyBlock`.
 */
export class TmuxParser {
  // [LAW:single-enforcer] Response-block state is tracked exclusively here.
  private buffer = "";
  private position: StreamPosition = BEFORE_STARTUP;

  /**
   * Optional callback for command output lines — every non-terminator line
   * that arrives between %begin and %end/%error, including ones that happen
   * to begin with %.
   */
  onOutputLine: ((commandNumber: number, line: string) => void) | null = null;

  /** A terminator outside a block, even if its fields were unreadable.
   * The raw text is diagnostic. Only the parser classifies the guard. */
  onOrphanGuard: ((line: string) => void) | null = null;

  /**
   * Optional callback for a non-`%` line outside any response block, its
   * trailing `\r` run stripped. tmux writes one in place of a guard block
   * when it cannot parse the command it was started with (`command
   * attach-session: unknown flag -Z`), and after a block for what
   * `run-shell` printed; the two look the same here, so the receiver tells
   * them apart by when the line came.
   */
  onUnguardedLine: ((line: string) => void) | null = null;

  /**
   * `onProtocolError` receives a `ProtocolErrorMessage` for each unreadable
   * line of a known `%` type. Its `kind` identifies the affected guard or line.
   * [LAW:types-are-the-program] This callback is required because an
   * unreadable `%begin` stops all further delivery until `reset()`.
   *
   * With `onBlock`, the opening guard still goes to `onMessage` immediately.
   * Only `onBlock` receives the closing guard, including a malformed one.
   * Orphan guards still go to `onMessage` or `onProtocolError`.
   */
  constructor(
    private readonly onMessage: (msg: TmuxMessage) => void,
    private readonly onProtocolError: (error: ProtocolErrorMessage) => void,
    private readonly onBlock?: (block: ReplyBlock) => void,
  ) {}

  /**
   * Push a chunk of data into the parser. The chunk may contain zero, one,
   * or many complete lines, and may end mid-line. The parser buffers partial
   * lines. A mismatched %end or %error can be output. Its classification
   * waits for evidence from the wire, independent of chunking.
   * Callback exceptions propagate after the complete lines have been read.
   * Multiple exceptions surface in delivery order in an `AggregateError`.
   *
   * CRLF tolerance: this parser sits on tmux's *output* side, the opposite of
   * the input side tmux itself reads with `EVBUFFER_EOL_LF` (LF-terminated, no
   * CR stripping). `feed()` itself only splits on `\n` and hands the raw line
   * (any trailing `\r` run still attached) to `processLine()` — see that
   * method's doc comment for why the `\r`-handling decision lives there
   * instead of here, as a single point rather than two independently-derived
   * ones. [LAW:single-enforcer]
   */
  feed(chunk: string): void {
    this.buffer += chunk;

    // [LAW:no-silent-failure] One line can trigger several callbacks, even
    // a replay of earlier lines. A fault costs none of those deliveries.
    const faults: unknown[] = [];
    const deliver: Deliver = (callback, ...args) => {
      try {
        Reflect.apply(callback, this, args);
      } catch (error) {
        faults.push(error);
      }
    };

    // [LAW:dataflow-not-control-flow] The loop processes every complete line
    // unconditionally; variability lives in the line content, not in whether
    // the processing step runs.
    let newlineIdx = this.buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx);
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.processLine(line, deliver);
      newlineIdx = this.buffer.indexOf("\n");
    }
    if (faults.length === 1) throw faults[0];
    if (faults.length > 1)
      throw new AggregateError(faults, "TmuxParser callbacks threw");
  }

  /**
   * Reset all internal state: the line buffer and the stream position,
   * including a lost synchronization (see `ProtocolErrorMessage`'s `begin`).
   */
  reset(): void {
    this.buffer = "";
    this.position = BEFORE_STARTUP;
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  /**
   * `line` is exactly what arrived between two `\n`s — any trailing `\r` run
   * a CRLF transport left on it is still attached. [LAW:single-enforcer]:
   * this is the one place that decides what a trailing `\r` means, rather
   * than feed() pre-judging it before classification exists.
   *
   * SPEC_MANIFEST §4 Invariant 4.1 (Block Purity): tmux never interleaves an
   * asynchronous notification into a response block. Between %begin and
   * %end/%error, every line is either the block terminator itself or command
   * output produced by the running command — even if that output happens to
   * begin with `%`, e.g. `%5` from `list-panes -F '#{pane_id}'`. The parser
   * routes by position (in-block + not-terminator → output), not by content.
   *
   * Classify guards using `cleanLine`, stripping all trailing `\r`s. Even a
   * shortened startup terminator like `%end\r\r` must remain recognizable
   * so a damaged handshake settles when no further input is coming.
   *
   * The output *payload* forwarded via `onOutputLine` and the line surfaced
   * to `onProtocolError` both use the raw, un-stripped `line` instead:
   * SPEC.md §5.4 documents response-block output (e.g. `capture-pane -p`) as
   * delivered via `control_write()`, a path with no octal-escaping guarantee
   * (SPEC.md §10 is scoped to %output/%extended-output only), so a captured
   * row may legitimately end in a real `\r` byte right before the block's
   * terminating `\n`. Stripping it there would silently corrupt
   * `CommandResponse.output`'s documented raw-byte-fidelity guarantee — one
   * byte pipe, no lossy decode, even for the line that happened to also be
   * the (malformed) terminator.
   *
   * The one thing dropped from `raw` first: the DCS introducer `-CC` writes
   * in front of its first line (SPEC.md §12), which would otherwise hide that
   * line's `%`. It is dropped from any line outside a response block, not
   * only the stream's first: a PTY can deliver a login banner before it.
   */
  private processLine(raw: string, deliver: Deliver): void {
    const position = this.position;
    // [LAW:no-silent-failure] The 'begin' report that lost synchronization
    // already said every later line is unreadable; none is guessed at.
    if (position.at === "lost-sync") return;
    const inResponseBlock = position.at === "in-block";
    const line =
      !inResponseBlock && raw.startsWith(DCS_INTRODUCER)
        ? raw.slice(DCS_INTRODUCER.length)
        : raw;
    let cleanEnd = line.length;
    while (cleanEnd > 0 && line.charCodeAt(cleanEnd - 1) === 0x0d) cleanEnd--;
    const cleanLine = cleanEnd === line.length ? line : line.slice(0, cleanEnd);

    const isNotification = cleanLine.charCodeAt(0) === 0x25; // '%'

    // Extract the notification type up front so the response-block routing
    // decision below can be data-driven rather than a nested branch tree.
    const spaceIdx = isNotification ? cleanLine.indexOf(" ", 1) : -1;
    const typeStr = !isNotification
      ? ""
      : spaceIdx === -1
        ? cleanLine.slice(1)
        : cleanLine.slice(1, spaceIdx);
    const argsStr =
      !isNotification || spaceIdx === -1 ? "" : cleanLine.slice(spaceIdx + 1);

    const isBlockTerminator = typeStr === "end" || typeStr === "error";
    if (position.at === "in-block") {
      const { begin, mismatch } = position;
      // [LAW:no-ambient-temporal-coupling] Between guards, both a
      // notification and unguarded run-shell output can also be captured
      // text. Only the next guard tells us which side they belong to.
      if (mismatch) {
        if (typeStr === "begin" && guardFields(argsStr)) {
          this.rejectTerminator(position, mismatch.line, deliver);
          for (const raw of mismatch.following) this.processLine(raw, deliver);
          // A malformed %begin in the replay may have lost synchronization.
          this.processLine(line, deliver);
          return;
        }
        if (!isBlockTerminator) {
          mismatch.following.push(line);
          return;
        }
        position.mismatch = undefined;
        position.body = "data";
        this.outputLine(position, mismatch.line, deliver);
        for (const raw of mismatch.following)
          this.outputLine(position, raw, deliver);
      }

      if (isBlockTerminator) {
        const fields = guardFields(argsStr);
        if (
          fields &&
          fields.timestamp === begin.timestamp &&
          fields.commandNumber === begin.commandNumber &&
          fields.flags === begin.flags
        ) {
          this.closeBlock(position, { type: typeStr, ...fields }, deliver);
          return;
        }
        // [LAW:no-silent-failure] The handshake and the line's own
        // sentinel (§5.6) can be the final input on an idle connection.
        // Neither can rely on another request to settle its caller.
        if (
          position.startup ||
          position.body === "sentinel" ||
          (!fields && damagedGuard(begin, argsStr))
        ) {
          this.rejectTerminator(position, line, deliver);
          return;
        }
        position.mismatch = { line, following: [] };
        return;
      }
      position.body =
        position.body === "empty" &&
        begin.flags === CONTROL_FLAGS &&
        sentinelLineNumber([line]) !== null
          ? "sentinel"
          : "data";
      this.outputLine(position, line, deliver);
      return;
    }

    // Outside a response block, a non-% line is no protocol message.
    if (!isNotification) {
      if (this.onUnguardedLine) deliver(this.onUnguardedLine, cleanLine);
      return;
    }

    const parser = PARSERS.get(typeStr);
    if (parser === undefined) {
      // Unknown notification type — skip silently. The protocol may evolve
      // and we must not crash on unrecognized messages.
      return;
    }

    let msg: TmuxMessage | ProtocolErrorMessage;
    try {
      msg = parser(argsStr);
    } catch (err) {
      if (!(err instanceof MalformedLine)) throw err;
      if (typeStr === "begin") this.position = LOST_SYNC;
      msg = {
        type: "protocol-error",
        kind: typeStr === "begin" ? "begin" : "line",
        line,
      };
    }

    if (msg.type === "begin") this.openBlock(msg, deliver);
    else this.emit(msg, deliver);
    if (isBlockTerminator && this.onOrphanGuard)
      deliver(this.onOrphanGuard, line);
  }

  private emit(
    msg: TmuxMessage | ProtocolErrorMessage,
    deliver: Deliver,
  ): void {
    if (msg.type === "protocol-error") deliver(this.onProtocolError, msg);
    else deliver(this.onMessage, msg);
  }

  private openBlock(begin: BeginMessage, deliver: Deliver): void {
    // [LAW:one-source-of-truth] An observer can edit the emitted object.
    // Keep the wire identity private until the matching terminator.
    this.position = {
      at: "in-block",
      begin: { ...begin },
      body: "empty",
      reply: this.onBlock && { output: [], onBlock: this.onBlock },
      startup:
        this.position.at === "before-startup" && begin.flags !== CONTROL_FLAGS,
    };
    deliver(this.onMessage, begin);
  }

  private outputLine(block: OpenBlock, line: string, deliver: Deliver): void {
    block.reply?.output.push(line);
    if (this.onOutputLine)
      deliver(this.onOutputLine, block.begin.commandNumber, line);
  }

  private rejectTerminator(
    block: OpenBlock,
    line: string,
    deliver: Deliver,
  ): void {
    this.closeBlock(
      block,
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: block.begin.commandNumber,
        line,
      },
      deliver,
    );
  }

  private closeBlock(
    { begin, reply }: OpenBlock,
    terminator: ReplyBlock["terminator"],
    deliver: Deliver,
  ): void {
    this.position = BETWEEN_BLOCKS;
    if (reply)
      deliver(reply.onBlock, { begin, output: reply.output, terminator });
    else this.emit(terminator, deliver);
  }
}

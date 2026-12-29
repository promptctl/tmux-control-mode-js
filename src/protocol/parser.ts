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
import { isControlGuard, isGuardFlags } from "./types.js";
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

type GuardFields = Omit<BeginMessage, "type">;

function guardFields(args: string): GuardFields | undefined {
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

function identifiesGuard(
  begin: BeginMessage,
  fields: GuardFields | undefined,
  args: string,
): boolean {
  if (!fields) return damagedGuard(begin, args);
  return (
    fields.timestamp === begin.timestamp &&
    fields.commandNumber === begin.commandNumber &&
    fields.flags === begin.flags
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

interface BufferedOpening {
  readonly begin: BeginMessage;
  readonly index: number;
  readonly previousEnd?: number;
}

interface ClosingGuard {
  readonly type: "end" | "error";
  readonly fields: GuardFields | undefined;
  readonly args: string;
}

interface BufferedLine {
  readonly raw: string;
  readonly guard?: BeginMessage | ClosingGuard;
}

interface BufferedReply {
  readonly lines: BufferedLine[];
  opening?: BufferedOpening;
  latestEnd?: number;
}

interface ClosedCandidate {
  readonly opening: BufferedOpening;
  readonly closing: ClosingGuard;
  readonly endIndex: number;
}

interface OpenBlock {
  readonly at: "in-block";
  readonly begin: BeginMessage;
  readonly startup: boolean;
  body: "empty" | "sentinel" | "data";
  buffered?: BufferedReply;
  // [LAW:types-are-the-program] Streaming callers retain no confirmed output.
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

function readWireLine(line: string) {
  let cleanEnd = line.length;
  while (cleanEnd > 0 && line.charCodeAt(cleanEnd - 1) === 0x0d) cleanEnd--;
  const cleanLine = cleanEnd === line.length ? line : line.slice(0, cleanEnd);
  if (cleanLine.charCodeAt(0) !== 0x25)
    return { cleanLine, type: undefined, args: "" };
  const spaceIdx = cleanLine.indexOf(" ", 1);
  return spaceIdx === -1
    ? { cleanLine, type: cleanLine.slice(1), args: "" }
    : {
        cleanLine,
        type: cleanLine.slice(1, spaceIdx),
        args: cleanLine.slice(spaceIdx + 1),
      };
}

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

  /** A terminator outside a block, with its raw text and parsing error when
   * unreadable. Runs before the usual message or protocol error callback. */
  onOrphanGuard: ((line: string, error?: ProtocolErrorMessage) => void) | null =
    null;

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
   * `isReplyMarker` recognizes the first row of this client's line marker.
   */
  constructor(
    private readonly onMessage: (msg: TmuxMessage) => void,
    private readonly onProtocolError: (error: ProtocolErrorMessage) => void,
    private readonly onBlock?: (block: ReplyBlock) => void,
    private readonly isReplyMarker?: (row: string) => boolean,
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
    if (position.at !== "in-block") {
      this.processOutsideBlock(raw, deliver);
      return;
    }

    const { type, args } = readWireLine(raw);
    if (type === "end" || type === "error") {
      this.processClosingGuard(
        position,
        raw,
        { type, args, fields: guardFields(args) },
        deliver,
      );
      return;
    }

    const opening =
      type === "begin" &&
      (position.buffered || (this.isReplyMarker && !position.startup))
        ? guardFields(args)
        : undefined;
    if (position.buffered || opening) {
      const buffered = (position.buffered ??= { lines: [] });
      if (opening) {
        const begin = { type: "begin", ...opening } as const;
        const previousEnd = buffered.latestEnd;
        const candidate = { begin, index: buffered.lines.length, previousEnd };
        if (this.isReplyMarker) buffered.opening = candidate;
        else if (buffered.opening === undefined && previousEnd !== undefined) {
          const preceding = buffered.lines[previousEnd].guard;
          const fields =
            preceding?.type !== "begin" ? preceding?.fields : undefined;
          // Without an issued marker, require the damaged closer to retain
          // an identifying field before accepting a complete following block.
          if (
            fields &&
            (fields.timestamp === position.begin.timestamp ||
              fields.commandNumber === position.begin.commandNumber)
          )
            buffered.opening = candidate;
        }
        buffered.lines.push({ raw, guard: begin });
      } else {
        buffered.lines.push({ raw });
      }
      position.body = "data";
      return;
    }

    position.body =
      position.body === "empty" && this.isControlMarker(position.begin, raw)
        ? "sentinel"
        : "data";
    this.outputLine(position, raw, deliver);
  }

  private processOutsideBlock(raw: string, deliver: Deliver): void {
    if (this.position.at === "lost-sync") return;
    const line = raw.startsWith(DCS_INTRODUCER)
      ? raw.slice(DCS_INTRODUCER.length)
      : raw;
    const { cleanLine, type: typeStr, args: argsStr } = readWireLine(line);
    if (typeStr === undefined) {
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

    if ((typeStr === "end" || typeStr === "error") && this.onOrphanGuard) {
      if (msg.type === "protocol-error") deliver(this.onOrphanGuard, line, msg);
      else deliver(this.onOrphanGuard, line);
    }
    if (msg.type === "begin") this.openBlock(msg, deliver);
    else this.emit(msg, deliver);
  }

  private emit(
    msg: TmuxMessage | ProtocolErrorMessage,
    deliver: Deliver,
  ): void {
    if (msg.type === "protocol-error") deliver(this.onProtocolError, msg);
    else deliver(this.onMessage, msg);
  }

  private isControlMarker(begin: BeginMessage, row: string): boolean {
    return isControlGuard(begin) && this.isReplyMarker?.(row) === true;
  }

  private processClosingGuard(
    block: OpenBlock,
    raw: string,
    closing: ClosingGuard,
    deliver: Deliver,
  ): void {
    const { begin, buffered } = block;
    const identified = identifiesGuard(begin, closing.fields, closing.args);
    const opening = buffered?.opening;
    if (buffered && opening) {
      const { lines } = buffered;
      const candidate = { opening, closing, endIndex: lines.length };
      // [LAW:no-ambient-temporal-coupling] Even a complete nested block can
      // be capture output. Only the issued marker corroborates the split.
      // A marker answers with %error, including one carrying damaged fields.
      if (
        closing.type === "error" &&
        lines.length === opening.index + 2 &&
        this.isControlMarker(opening.begin, lines[opening.index + 1].raw)
      ) {
        const recovery = this.findInterveningBlocks(lines, candidate);
        lines.push({ raw, guard: closing });
        this.recoverBlocks(
          block,
          lines,
          recovery.rejectedAt,
          recovery.blocks,
          deliver,
        );
        return;
      }

      if (
        !this.isReplyMarker &&
        !identified &&
        opening.previousEnd !== undefined &&
        identifiesGuard(opening.begin, closing.fields, closing.args)
      ) {
        lines.push({ raw, guard: closing });
        this.recoverBlocks(
          block,
          lines,
          opening.previousEnd,
          [candidate],
          deliver,
        );
        return;
      }
    }

    if (identified || block.startup || block.body === "sentinel") {
      if (buffered)
        for (const { raw } of buffered.lines)
          this.outputLine(block, raw, deliver);
      this.finishGuard(block, closing, raw, deliver);
      return;
    }

    const pending = (block.buffered ??= { lines: [] });
    pending.latestEnd = pending.lines.length;
    pending.lines.push({ raw, guard: closing });
  }

  private findInterveningBlocks(
    lines: readonly BufferedLine[],
    marker: ClosedCandidate,
  ) {
    const blocks: [ClosedCandidate, ...ClosedCandidate[]] = [marker];
    let at = marker.opening.index - 1;
    // Only a corroborated marker takes this path. Pair preceding guards from
    // the marker back, so a complete nested block inside an intervening reply
    // stays in its payload. A closer with no opener is the damaged boundary.
    while (at >= 0) {
      const closing = lines[at].guard;
      if (!closing || closing.type === "begin") {
        at--;
        continue;
      }
      const endIndex = at--;
      for (; at >= 0; at--) {
        const begin = lines[at].guard;
        if (
          begin?.type === "begin" &&
          identifiesGuard(begin, closing.fields, closing.args)
        ) {
          blocks.push({ opening: { begin, index: at }, closing, endIndex });
          break;
        }
      }
      if (at < 0) return { blocks, rejectedAt: endIndex };
      at--;
    }
    return { blocks };
  }

  private openBlock(begin: BeginMessage, deliver: Deliver): OpenBlock {
    // [LAW:one-source-of-truth] An observer can edit the emitted object.
    // Keep the wire identity private until the matching terminator.
    const block: OpenBlock = {
      at: "in-block",
      begin: { ...begin },
      body: "empty",
      reply: this.onBlock && { output: [], onBlock: this.onBlock },
      startup: this.position.at === "before-startup" && !isControlGuard(begin),
    };
    this.position = block;
    deliver(this.onMessage, begin);
    return block;
  }

  private recoverBlocks(
    block: OpenBlock,
    lines: readonly BufferedLine[],
    rejectedAt: number | undefined,
    reverseOrder: readonly [ClosedCandidate, ...ClosedCandidate[]],
    deliver: Deliver,
  ): void {
    const firstOpening = reverseOrder[reverseOrder.length - 1].opening.index;
    const rejectedLine = rejectedAt ?? firstOpening;
    let at = 0;
    for (; at < rejectedLine; at++)
      this.outputLine(block, lines[at].raw, deliver);
    this.rejectTerminator(block, lines[rejectedLine].raw, deliver);
    if (rejectedAt !== undefined) at++;

    for (let index = reverseOrder.length - 1; index >= 0; index--) {
      const { opening, closing, endIndex } = reverseOrder[index];
      for (; at < opening.index; at++)
        this.processOutsideBlock(lines[at].raw, deliver);
      if (this.position.at === "lost-sync") return;
      const recovered = this.openBlock(opening.begin, deliver);
      for (at++; at < endIndex; at++)
        this.outputLine(recovered, lines[at].raw, deliver);
      this.finishGuard(recovered, closing, lines[at++].raw, deliver);
    }
  }

  private finishGuard(
    block: OpenBlock,
    { type, fields, args }: ClosingGuard,
    raw: string,
    deliver: Deliver,
  ): void {
    if (fields && identifiesGuard(block.begin, fields, args))
      this.closeBlock(block, { type, ...fields }, deliver);
    else this.rejectTerminator(block, raw, deliver);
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

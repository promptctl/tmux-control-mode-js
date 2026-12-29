import type { TmuxConnection } from "./client.js";
import { successfulReply, TmuxReplyFormatError } from "./errors.js";
import type { PaneId } from "./native-events.js";
import { latin1ToText, latin1ToBytes } from "./protocol/byte-codec.js";
import {
  displayMessageFormat,
  tmuxEscape,
  paneAddress,
  type PaneLocation,
} from "./protocol/encoder.js";
import { readFlag } from "./protocol/flag.js";
import { recordFields, recordFormat } from "./protocol/record.js";
import { paneIdOf, paneNumber } from "./protocol/targets.js";
import { parseUint } from "./protocol/uint.js";
import { CAPTURE_PANE_FRAMING_FORMAT } from "./tmux-compat.js";

// [LAW:single-enforcer] Mount options and one-shot captures reject
// unrepresentable line counts before acquiring any resources.
export function historyCount(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError("history must be a non-negative safe integer");
  return n;
}

export interface Grid {
  readonly cols: number;
  readonly rows: number;
}

/** Physical rows, oldest first. The final geometry.rows lines are visible. */
export interface PaneScreen {
  readonly paneId: PaneId;
  readonly geometry: Grid;
  readonly lines: readonly Uint8Array[];
}

// [LAW:domain-language] The two independent capture choices are the range
// of rows and tmux's rendering of their attributes. Neither joins soft wraps.
export interface ScreenCaptureOptions {
  readonly history?: "all" | number;
  readonly format?: "plain" | "ansi";
}

// [LAW:one-source-of-truth] Capture flags for each arrangement of pane rows.
const CAPTURE_FLAGS = {
  screen: { unframed: "qN", framed: "qNF" },
  physical: { unframed: "", framed: "F" },
  joined: { unframed: "J", framed: "FTN" },
} as const;

// [LAW:types-are-the-program] The request owns the reply layout. A physical
// screen and joined text both carry a framing bit, but only joined text
// consumes the soft-wrap flags.
export interface CaptureRequest {
  readonly command: string;
  read(output: readonly string[]): {
    rows: string[];
    state: string;
    framed: boolean;
  };
}

interface CaptureOptions {
  readonly layout: keyof typeof CAPTURE_FLAGS;
  readonly format: "plain" | "ansi";
  readonly history: number | "all";
  readonly mainScreenHistoryOnly?: boolean;
}

export function prepareCapture(
  paneId: number | PaneLocation,
  { layout, format, history, mainScreenHistoryOnly }: CaptureOptions,
  stateFormat = "",
): CaptureRequest {
  const target =
    typeof paneId === "number"
      ? paneIdOf(paneId)
      : tmuxEscape(
          paneAddress(paneId.sessionId, paneId.windowId, paneId.paneId),
        );
  const flags = CAPTURE_FLAGS[layout];
  const sequences = format === "ansi" ? "e" : "";
  const start = historyStart(history);
  const capture = (options: string, range: string) =>
    `capture-pane -p${sequences}${options}${range} -t ${target}`;
  const withHistory = (options: string) => {
    const full = capture(options, start);
    return mainScreenHistoryOnly && start !== ""
      ? `if-shell -F -t ${target} '#{alternate_on}' ${tmuxEscape(capture(options, ""))} ${tmuxEscape(full)}`
      : full;
  };

  // [LAW:no-ambient-temporal-coupling] tmux parses the version branch and
  // reports its choice on the same command line, independently of pane text.
  const formatRecord =
    recordFormat([CAPTURE_PANE_FRAMING_FORMAT]) + stateFormat;
  // [LAW:effects-at-boundaries] A text sample needs no pane state. The
  // single-command list has no registered tmux after-hook. An
  // after-display-message hook could write to the pane and retrigger a sample.
  const footer =
    stateFormat === ""
      ? `list-commands -F ${tmuxEscape(formatRecord)} capture-pane`
      : displayMessageFormat(formatRecord, target);
  const command = `%if ${tmuxEscape(CAPTURE_PANE_FRAMING_FORMAT)} ${withHistory(flags.framed)} %else ${withHistory(flags.unframed)} %endif ; ${footer}`;
  return {
    command,
    read(output) {
      const last = output.at(-1) ?? "";
      const fields = recordFields(last);
      const flag = fields?.[0] ?? "";
      const framed = readFlag(flag);
      // [LAW:no-silent-failure] A malformed footer cannot choose the legacy
      // decoder, even when the visible rows happen to resemble legacy text.
      if (framed === undefined || (stateFormat === "" && fields?.length !== 1))
        throw new TmuxReplyFormatError(command, output.slice(-1));

      return {
        rows: framed
          ? decodeFramedRows(command, output, layout === "joined")
          : output.slice(0, -1),
        state: last.slice(flag.length + 1),
        framed,
      };
    },
  };
}

const ROW_FLAGS = /^([A-Z]+|-) /;

// [LAW:parse-dont-validate] Only the capture boundary consumes tmux's row
// flags. A missing flags field is a malformed reply, including on a blank
// row, for which tmux still writes the flags and their separating space.
function decodeFramedRows(
  command: string,
  output: readonly string[],
  join: boolean,
): string[] {
  const rowCount = output.length - 1;
  if (rowCount === 0) throw new TmuxReplyFormatError(command, []);

  const lines: string[] = [];
  let line = "";
  let cr = "";
  for (let i = 0; i < rowCount; i++) {
    const row = output[i];
    const flags = ROW_FLAGS.exec(row);
    if (flags === null) throw new TmuxReplyFormatError(command, [row]);
    const data = row.slice(flags[0].length);
    // [LAW:single-enforcer] tmux's grid flags own the soft wrap.
    if (join && flags[1].includes("W")) {
      // The physical newline and its transport CR disappear under native -J.
      const text = data.replace(/\r+$/, "");
      line += text;
      cr = data.slice(text.length);
    } else {
      lines.push(line + data);
      line = "";
      cr = "";
    }
  }
  // tmux prints one empty line for an entirely empty reply. A trailing
  // wrapped row with no bytes contributes no new line after a hard break.
  if (line || lines.length === 0) lines.push(line + cr);
  return lines;
}

// [LAW:one-source-of-truth] Preserve genuine blank bottom rows. tmux's
// trailing empty line is indistinguishable from a blank until the row count
// is known. A terminal seed may also need padding for elided blank rows.
export function screenLines(
  output: readonly string[],
  count: number,
): string[] {
  const lines = output.slice();
  if (lines.length > count && lines.at(-1) === "") lines.pop();
  return lines.length < count
    ? lines.concat(new Array<string>(count - lines.length).fill(""))
    : lines;
}
/**
 * A grid's size from tmux's decimal width and height fields (`pane_width`,
 * `pane_height`); `null` unless both are positive integers written in digits.
 */
export function parseGrid(
  width: string | undefined,
  height: string | undefined,
): Grid | null {
  const [cols, rows] = [dimension(width), dimension(height)];
  return cols === undefined || rows === undefined ? null : { cols, rows };
}

// One grid dimension: a positive integer written in digits.
export function dimension(field: string | undefined): number | undefined {
  const n = field === undefined ? undefined : parseUint(field);
  return n === 0 ? undefined : n;
}

const SCREEN_FORMAT = recordFormat([
  "#{pane_width}",
  "#{pane_height}",
  "#{history_size}",
]);

/** Capture the visible screen, optionally preceded by history, with physical row boundaries intact. */
export async function capturePaneScreen(
  client: Pick<TmuxConnection, "execute">,
  paneId: PaneId,
  { history = 0, format = "ansi" }: ScreenCaptureOptions = {},
): Promise<PaneScreen> {
  const capture = prepareCapture(
    paneNumber(paneId),
    { history, format, layout: "screen" },
    SCREEN_FORMAT,
  );
  const { output } = successfulReply(await client.execute(capture.command));
  const { rows, state, framed } = capture.read(output);
  // [LAW:parse-dont-validate] Metadata is the final line, never screen
  // text. Refuse a truncated reply instead of fabricating an empty pane.
  const fields = recordFields(state);
  const geometry = fields && parseGrid(fields[0], fields[1]);
  const available = fields?.length === 3 ? parseUint(fields[2]) : undefined;
  if (!geometry || available === undefined)
    throw new TmuxReplyFormatError(capture.command, [state]);
  const count =
    geometry.rows +
    (history === "all" ? available : Math.min(history, available));
  // [LAW:types-are-the-program] A framed blank is a real row. Only an
  // unframed reply can have a trailing empty line outside the requested range.
  const extraLegacyLine =
    !framed && rows.length === count + 1 && rows.at(-1) === "";
  if (rows.length !== count && !extraLegacyLine)
    throw new TmuxReplyFormatError(
      capture.command,
      [state],
      `expected ${count} capture rows, received ${rows.length}`,
    );
  return {
    paneId,
    geometry,
    lines: screenLines(rows, count).map(latin1ToBytes),
  };
}

// [LAW:dataflow-not-control-flow] Convert a history depth to tmux's range at
// the wire boundary so captures use the same operation for every safe depth.
function historyStart(history: number | "all"): string {
  if (history === "all") return " -S -";
  // tmux accepts signed int offsets and caps history-limit at INT_MAX.
  // A larger depth is valid and covers all history, but tmux ignores its offset.
  const depth = historyCount(history);
  return depth === 0 ? "" : depth > 0x7fffffff ? " -S -" : ` -S -${depth}`;
}

export interface PaneTextOptions {
  readonly history?: number | "all";
  /** Keep physical row boundaries when false. Defaults to joining soft wraps. */
  readonly joinWrapped?: boolean;
}

export async function readPaneText(
  client: Pick<TmuxConnection, "execute">,
  paneId: number | PaneLocation,
  { history = 0, joinWrapped = true }: PaneTextOptions = {},
): Promise<string> {
  const capture = prepareCapture(paneId, {
    history,
    format: "plain",
    layout: joinWrapped ? "joined" : "physical",
  });
  const { output } = successfulReply(await client.execute(capture.command));
  const { rows } = capture.read(output);
  if (!rows.length) throw new TmuxReplyFormatError(capture.command, rows);
  return rows.map((row) => latin1ToText(row.replace(/ +$/, ""))).join("\n");
}

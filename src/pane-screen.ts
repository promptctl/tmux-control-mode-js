import type { TmuxConnection } from "./client.js";
import { successfulReply, TmuxReplyFormatError } from "./errors.js";
import { latin1ToText, latin1ToBytes } from "./protocol/byte-codec.js";
import { displayMessageFormat } from "./protocol/encoder.js";
import { recordFields, recordFormat } from "./protocol/record.js";
import { paneIdOf } from "./protocol/targets.js";
import { parseUint } from "./protocol/uint.js";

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
  readonly paneId: number;
  readonly geometry: Grid;
  readonly lines: readonly Uint8Array[];
}

// [LAW:domain-language] The two independent capture choices are the range
// of rows and tmux's rendering of their attributes. Neither joins soft wraps.
export interface ScreenCaptureOptions {
  readonly history?: "all" | number;
  readonly format?: "plain" | "ansi";
}

// [LAW:no-ambient-temporal-coupling] tmux runs both commands in one queue
// item. The last line describes this grid, even if the pane resizes before
// the caller receives it. Terminal seeds request richer state in that line.
export function screenCommand(
  paneId: number,
  history: number | "all",
  format: "plain" | "ansi",
  state: string,
): string {
  const target = paneIdOf(paneId);
  return `${capturePaneRowsCommand(target, history, format)} ; ${displayMessageFormat(state, target)}`;
}

export function capturePaneRowsCommand(
  target: ReturnType<typeof paneIdOf>,
  history: number | "all",
  format: "plain" | "ansi",
): string {
  return `capture-pane -p${format === "ansi" ? "e" : ""}qN${historyStart(history)} -t ${target}`;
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
  paneId: number,
  { history = 0, format = "ansi" }: ScreenCaptureOptions = {},
): Promise<PaneScreen> {
  const command = screenCommand(paneId, history, format, SCREEN_FORMAT);
  const { output } = successfulReply(await client.execute(command));
  // [LAW:parse-dont-validate] Metadata is the final line, never screen
  // text. Refuse a truncated reply instead of fabricating an empty pane.
  const metadata = output.slice(-1);
  const fields = recordFields(metadata.join(""));
  const geometry = fields && parseGrid(fields[0], fields[1]);
  const available = fields?.length === 3 ? parseUint(fields[2]) : undefined;
  if (!geometry || available === undefined)
    throw new TmuxReplyFormatError(command, metadata);
  const count =
    geometry.rows +
    (history === "all" ? available : Math.min(history, available));
  const rows = output.slice(0, -1);
  if (
    rows.length !== count &&
    !(rows.length === count + 1 && rows.at(-1) === "")
  )
    throw new TmuxReplyFormatError(command, metadata);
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

// [LAW:single-enforcer] tmux alone knows whether a row ended at a soft wrap.
export async function readPaneText(
  client: Pick<TmuxConnection, "execute">,
  paneId: number,
  { history = 0, joinWrapped = true }: PaneTextOptions = {},
): Promise<string> {
  const command =
    "capture-pane -p" +
    (joinWrapped ? "J" : "") +
    historyStart(history) +
    " -t " +
    paneIdOf(paneId);
  const { output } = successfulReply(await client.execute(command));
  if (!output.length) throw new TmuxReplyFormatError(command, output);
  return output.map((row) => latin1ToText(row.replace(/ +$/, ""))).join("\n");
}

// src/window-terminal/engine/seed-builder.ts
//
// `buildSeed` — the pure tmux capture-grid reconstruction. Given the raw
// `capture-pane` output, the pane state `parseSeedState` reads from the
// `display-message` reply, and the requested scrollback depth, it produces
// the exact byte sequence (`captured`) a `TerminalSink.seed()` replays to
// paint a freshly attached pane so its cursor and viewport line up with
// tmux's grid, and the size (`size`) that grid was captured at.
//
// [LAW:decomposition] This is a tmux-specific grid algorithm — flag→escape
//   selection, blank-row padding, DEC private-mode synthesis, Latin-1→bytes.
//   Its change-reason is the translation from tmux's capture/display wire
//   shape into the bytes a TerminalSink replays (see `TerminalSink.seed`),
//   entirely separate from PaneStream's idle→seeding→live lifecycle state
//   machine. Cutting it out
//   leaves a part testable with plain strings — no client, no async, no state.
// [LAW:effects-at-boundaries] Pure: replies in, one value out. Every effect
//   (the RPCs that produce the inputs, the sink.seed() that consumes the
//   output, the lastSeed cache) stays in PaneStream at the boundary.

import { latin1ToBytes } from "../../protocol/byte-codec.js";
import { readFlag } from "../../protocol/flag.js";
import { readPanePid } from "../../protocol/pane-process.js";
import { recordFields, recordFormat } from "../../protocol/record.js";
import { parseUint } from "../../protocol/uint.js";
import type { Grid } from "./terminal-sink.js";

/**
 * The replayable snapshot of a pane: the raw seed bytes, which leave the
 * cursor where tmux had it, and the size and process they were captured at.
 * Also the shape PaneStream caches for re-attach.
 */
export interface Seed {
  readonly captured: Uint8Array;
  readonly size: Grid;
  /** The pane's process when captured (see {@link SeedState}). */
  readonly pid: number | null;
}

/**
 * Where tmux holds the cursor: on a cell, or with a wrap pending — the
 * program printed into the last column and nothing since moved the cursor's
 * column, so its next character starts the next row (tmux reports `cursor_x`
 * == `pane_width`).
 */
// [LAW:types-are-the-program] A pending wrap has no column to hold, so a
//   cursor is a cell or a wrap, and no column past the last is representable.
export type SeedCursor =
  | { readonly kind: "cell"; readonly row: number; readonly col: number }
  | { readonly kind: "wrap-pending"; readonly row: number };

/**
 * The pane state a capture cannot carry, as tmux reported it with the capture
 * (see `parseSeedState`). Coordinates and scroll-region rows are 0-indexed.
 */
export interface SeedState {
  readonly cursor: SeedCursor;
  readonly size: Grid;
  /**
   * The pane's process (`pane_pid`), null for a pane with none. A respawn
   * gives the pane a new one and clears its screen, with no output.
   */
  readonly pid: number | null;
  /** Scrollback line count (`history_size`). */
  readonly historySize: number;
  readonly alternateScreen: boolean;
  readonly cursorVisible: boolean;
  readonly insertMode: boolean;
  readonly applicationCursorKeys: boolean;
  readonly applicationKeypad: boolean;
  readonly autowrap: boolean;
  /** DECOM: cursor addressing is relative to the scroll region. */
  readonly originMode: boolean;
  readonly scrollRegion: { readonly top: number; readonly bottom: number };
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
function dimension(field: string | undefined): number | undefined {
  const n = field === undefined ? undefined : parseUint(field);
  return n === 0 ? undefined : n;
}

/**
 * Reconstruct a pane's seed bytes from a tmux capture.
 *
 * @param captureOutput — `capture-pane -peqN` output, one string per screen row
 *   (Latin-1 code units, one per raw byte). No `-J`, so line count equals the
 *   screen row count — the row-exact normalization below depends on that.
 * @param state — the pane state taken with the capture: cursor position, the
 *   terminal modes and scroll region the grid content can't encode, and the
 *   grid dimensions.
 * @param historyLines — the scrollback depth the caller requested in the
 *   capture (`-S -<N>`); caps the padded history-row count.
 */
export function buildSeed(
  captureOutput: readonly string[],
  state: SeedState,
  historyLines: number,
): Seed {
  const { size, historySize } = state;

  // [LAW:dataflow-not-control-flow] The cursor lands correctly by making the
  // seed the exact shape tmux's grid has — not by adjusting the CUP. The seed
  // places the cursor with a viewport-relative CUP. xterm anchors its viewport
  // to the bottom of the buffer, so the viewport's top aligns with tmux's
  // visible-screen top ONLY when the seed ends with exactly `pane_height`
  // rows. capture-pane (no -J) emits one line per screen row plus a trailing
  // \n after the last row, which the parser turns into a spurious "" tail.
  // But tmux also elides trailing blank rows ambiguously: a genuine blank
  // bottom row is indistinguishable from that artifact. Stripping one "" can
  // therefore drop a real blank row, leaving the seed a row short — then the
  // bottom-anchored viewport pulls a scrollback row up into view and the
  // cursor renders one row above its true position.
  //
  // Fix: strip the single trailing artifact, then PAD trailing blank rows
  // back up to the true grid height — `min(historyLines, history_size)`
  // history rows plus `pane_height` visible rows. The visible screen is then
  // exactly `pane_height` rows by construction and the CUP is correct.
  const stripped =
    captureOutput.length > 0 && captureOutput[captureOutput.length - 1] === ""
      ? captureOutput.slice(0, -1)
      : captureOutput.slice();
  const targetRows = Math.min(historyLines, historySize) + size.rows;
  const lines =
    stripped.length < targetRows
      ? stripped.concat(new Array(targetRows - stripped.length).fill(""))
      : stripped;
  const cursor = cursorRow(state, lines);

  // [LAW:no-ambient-temporal-coupling] The seed's order, owned here: the
  // screen buffer, the clear and autowrap, which lay the content out; the
  // rows above the cursor's, which scroll the history in; the cursor's row
  // and the rows below it, joined by bare CR LF so nothing between the save
  // `cursor.start` makes and the restore after them saves again; the scroll
  // region and origin mode, whose DECSTBM homes the cursor; the cursor's
  // placement after that home; and tmux's other modes after it, so a reprint
  // draws with the clear's IRM off.
  //
  // The capture text arrives as Latin-1 (one code unit per raw byte — see the
  // transport). Convert back to the exact byte sequence so the sink receives
  // RAW BYTES, identical in kind to the live `write()` path; the renderer is
  // the single decoding authority. We never UTF-8-decode terminal data. The
  // mode escapes are ASCII, so they encode 1:1.
  const captured = latin1ToBytes(
    preamble(state) +
      lines
        .slice(0, cursor.index)
        .map((line) => line + NEWLINE)
        .join("") +
      cursor.start +
      lines.slice(cursor.index).join("\r\n") +
      `${ESC}[u` + // SCORC: the pen and shift `cursor.start` saved
      region(state) +
      cursor.place +
      modes(state),
  );

  return { captured, size, pid: state.pid };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// tmux flag values are "1"/"0"; each selects its DEC private-mode set/reset
// sequence. [LAW:dataflow-not-control-flow] The escape is selected by the
// flag's value, never by whether the mode is written: every seed sets every
// mode it restores.
function mode(on: boolean, onSeq: string, offSeq: string): string {
  return on ? onSeq : offSeq;
}

const ESC = "\x1b";
// The clear every seed starts with, after the screen-buffer switch:
//   - DECSTBM reset: under a scroll region left by the live stream, the rows
//     would scroll only inside it, and none would reach the scrollback.
//   - CUP home: ?1049l restores the cursor saved at the matching ?1049h, not
//     row 0, so content would draw mid-screen.
//   - SGR 0: an erase fills with the current background, and ?1049l's DECRC
//     restores whatever attributes ?1049h saved.
//   - ED 2: capture-pane drops trailing blanks, so a row drawn over an old one
//     would otherwise keep the old row's tail.
//   - ED 3: erases the scrollback, which the history rows then rewrite.
//   - G0 ASCII, G1 DEC Special Graphics, SI: capture-pane writes a
//     line-drawing cell as SO … SI, so G1 must hold the line-drawing set; and
//     ?1049l's DECRC restores whatever charset and shift DECSC saved.
//   - IRM reset: a row printed in insert mode pushes the cells on its line
//     along it, and a pending wrap's reprint prints the cursor's row over
//     itself; the live stream can leave insert mode on.
const SI = "\x0f";
const CLEAR = `${ESC}[r${ESC}[H${ESC}[0m${ESC}[2J${ESC}[3J${ESC}(B${ESC})0${SI}${ESC}[4l`;

// Line feeds that scroll in `n` lines with the default background, under the
// pen in force before them. capture-pane carries one pen across its lines,
// writing only what changes, and xterm fills a line a feed scrolls in with the
// current background, so a bare LF after a row ending on a coloured cell
// paints the next row's tail. CSI s/u keep the pen and the GL shift across the
// feeds with SGR 49 in force (a TerminalSink owes both; see
// `TerminalSink.seed`). The save overwrites the cursor a program saved before
// the reseed, which tmux does not report.
function feed(n: number): string {
  return `${ESC}[s${ESC}[49m${"\n".repeat(n)}${ESC}[u`;
}

// Between the rows above the cursor's: a feed, then the next row's start. CUD
// reaches the new line whether or not the feed scrolled.
const NEWLINE = `${feed(1)}\r${ESC}[B`;

// The cursor's row: its index in the lines the seed draws, and the two halves
// the seed draws around the rows below it and the modes that home the cursor.
interface CursorRow {
  readonly index: number;
  /**
   * Saves the pen and shift the capture has in force at the row's start,
   * feeds in every line the screen still lacks, and returns to the row's
   * start, so every row from here down lands on a line already in the screen.
   */
  readonly start: string;
  /**
   * Puts the cursor where tmux has it; the seed draws it under the pen and
   * shift `start` saved.
   */
  readonly place: string;
}

// The row is tmux's, in the frame DECOM selects. tmux can hold the cursor
// outside the region with DECOM on (its DECSTBM homes to the screen's
// top-left), but xterm.js clamps the cursor into the region under DECOM, so
// the seed takes the nearest row it can hold. The viewport sits on the bottom
// of the buffer, so `start`'s CUP addresses the row however many lines a full
// scrollback trimmed; `place`'s is relative to the frame's top.
//   With a wrap pending, `place` reprints the row from its start: only
//   printing into the last column pends a wrap, and a CUP or SCORC clamps to
//   it. The reprint pends it on a row that reaches the last column, as the
//   program's printing left it. tmux keeps the wrap pending after the row is
//   erased or a bare line feed leaves it, and reports nothing of the row's
//   width, so over a row that stops short the cursor ends after its last
//   cell. xterm.js's SCORC restores the pen's colours and attributes but not
//   its underline style or colour, so cells that take those from the row
//   above reprint with the ones the rows below it left.
// [LAW:dataflow-not-control-flow] Every seed draws the same way; the cursor's
//   kind selects only the CUP's column and the row printed from it.
function cursorRow(s: SeedState, lines: readonly string[]): CursorRow {
  const frame = s.originMode
    ? s.scrollRegion
    : { top: 0, bottom: s.size.rows - 1 };
  const row = Math.min(Math.max(s.cursor.row, frame.top), frame.bottom);
  const index = lines.length - s.size.rows + row;
  const { col, reprint } =
    s.cursor.kind === "wrap-pending"
      ? { col: 1, reprint: lines[index] }
      : { col: s.cursor.col + 1, reprint: "" };
  return {
    index,
    start: `${feed(s.size.rows - 1 - row)}${ESC}[${row + 1};1H`,
    place: `${ESC}[${row - frame.top + 1};${col}H${reprint}`,
  };
}

// Before content: establish the correct screen buffer, clear it, then set
// autowrap — all of which affect how screen content lays out.
//   On a reseed, ?1049l exits a stale alt screen before drawing main-screen
//   content; ?1049h enters alt screen before drawing alt-screen content.
// [LAW:one-source-of-truth] tmux holds the pane's history; a seed replaces
//   the buffer it draws into with tmux's copy. On the main screen that is
//   the scrollback and the screen, so however often a pane is recaptured,
//   its history is there once; the alternate screen has no scrollback.
// [LAW:dataflow-not-control-flow] The clear is the same bytes for every
//   seed; the state selects only the screen buffer and the modes.
function preamble(s: SeedState): string {
  return (
    mode(s.alternateScreen, `${ESC}[?1049h`, `${ESC}[?1049l`) +
    CLEAR +
    mode(s.autowrap, `${ESC}[?7h`, `${ESC}[?7l`) // DECAWM
  );
}

// After content: tmux's scroll region and origin mode.
function region(s: SeedState): string {
  return (
    `${ESC}[${s.scrollRegion.top + 1};${s.scrollRegion.bottom + 1}r` +
    mode(s.originMode, `${ESC}[?6h`, `${ESC}[?6l`) // DECOM
  );
}

// After the cursor: the modes the captured grid can't carry, none of which
// clears a pending wrap.
//   SI and SGR 0 end the shift and pen the capture's last cell left set:
//   capture-pane writes no reset after it, and tmux reports neither the
//   program's shift nor its pen, so the live stream gets tmux's initial ones.
//   G1 stays the line-drawing set, which a curses program designates once
//   at startup and then reaches with SO.
function modes(s: SeedState): string {
  return (
    mode(s.cursorVisible, `${ESC}[?25h`, `${ESC}[?25l`) + // DECTCEM
    mode(s.insertMode, `${ESC}[4h`, `${ESC}[4l`) + // IRM
    mode(s.applicationCursorKeys, `${ESC}[?1h`, `${ESC}[?1l`) + // DECCKM
    mode(s.applicationKeypad, `${ESC}=`, `${ESC}>`) + // DECKPAM/DECKPNM
    `${SI}${ESC}[0m` // SGR 0
  );
}

// How each kind of state field reads: a count, a 0/1 flag, a grid dimension
// (a positive count), or a pid, null where tmux writes none.
const READ = {
  count: parseUint,
  flag: readFlag,
  dimension,
  pid: readPanePid,
} as const;

// The state reply's grammar: tmux's formats, in the order the reply carries
// them, each with the kind it reads as. tmux >= 3.2 expands every one.
const STATE_FIELDS = {
  cursor_x: "count",
  cursor_y: "count",
  alternate_on: "flag",
  cursor_flag: "flag",
  insert_flag: "flag",
  keypad_cursor_flag: "flag",
  keypad_flag: "flag",
  wrap_flag: "flag",
  origin_flag: "flag",
  pane_height: "dimension",
  history_size: "count",
  scroll_region_upper: "count",
  scroll_region_lower: "count",
  pane_width: "dimension",
  pane_pid: "pid",
} as const satisfies Record<string, keyof typeof READ>;

export type SeedStateField = keyof typeof STATE_FIELDS;

/** The state reply's formats, in the order `SEED_STATE_FORMAT` asks for them. */
export const SEED_STATE_FIELDS = Object.keys(
  STATE_FIELDS,
) as readonly SeedStateField[];

// [LAW:one-source-of-truth] The format PaneStream asks tmux for and the
//   grammar `parseSeedState` reads are both STATE_FIELDS.
/** The `display-message` format whose reply `parseSeedState` reads. */
export const SEED_STATE_FORMAT = recordFormat(
  SEED_STATE_FIELDS.map((f) => `#{${f}}`),
);

// Each field's value, as its kind reads it.
type StateValues = {
  readonly [F in SeedStateField]: Exclude<
    ReturnType<(typeof READ)[(typeof STATE_FIELDS)[F]]>,
    undefined
  >;
};

// Every field read as its kind, or undefined when any is unreadable.
function readStateValues(values: readonly string[]): StateValues | undefined {
  const read: Partial<Record<SeedStateField, unknown>> = {};
  for (const [i, field] of SEED_STATE_FIELDS.entries()) {
    const value = READ[STATE_FIELDS[field]](values[i]);
    if (value === undefined) return undefined;
    read[field] = value;
  }
  // The one place each field's value is joined back to its kind's type.
  return read as StateValues;
}

/**
 * The pane state from the `display-message` reply PaneStream takes with each
 * capture; `null` when the reply is not `SEED_STATE_FORMAT`'s shape (any field
 * missing, empty or malformed, a zero dimension, or a cursor or scroll region
 * off the screen), which only a malformed reply can be.
 *
 * [LAW:parse-dont-validate] A `SeedState` holds every field the seed needs, so
 *   nothing downstream asks whether one is there.
 */
export function parseSeedState(line: string): SeedState | null {
  const fields = recordFields(line);
  const f =
    fields?.length === SEED_STATE_FIELDS.length
      ? readStateValues(fields)
      : undefined;
  if (f === undefined) return null;
  const size = { cols: f.pane_width, rows: f.pane_height };
  const scrollRegion = {
    top: f.scroll_region_upper,
    bottom: f.scroll_region_lower,
  };
  // The cursor is on the screen; its column is the width while a wrap is
  // pending. A region spans two rows or more (tmux refuses a one-row
  // DECSTBM) or is the whole screen. The seed's DECSTBM, and its cursor
  // move relative to the region under DECOM, rely on both.
  if (
    f.cursor_y >= size.rows ||
    f.cursor_x > size.cols ||
    scrollRegion.bottom >= size.rows ||
    (scrollRegion.top >= scrollRegion.bottom &&
      !(scrollRegion.top === 0 && scrollRegion.bottom === size.rows - 1))
  ) {
    return null;
  }
  // [LAW:types-are-the-program] The width is the one column that is a wrap.
  const cursor: SeedCursor =
    f.cursor_x === size.cols
      ? { kind: "wrap-pending", row: f.cursor_y }
      : { kind: "cell", row: f.cursor_y, col: f.cursor_x };
  return {
    cursor,
    size,
    pid: f.pane_pid,
    historySize: f.history_size,
    alternateScreen: f.alternate_on,
    cursorVisible: f.cursor_flag,
    insertMode: f.insert_flag,
    applicationCursorKeys: f.keypad_cursor_flag,
    applicationKeypad: f.keypad_flag,
    autowrap: f.wrap_flag,
    originMode: f.origin_flag,
    scrollRegion,
  };
}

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
//   output, the capture cache) stays in PaneStream at the boundary.

import { latin1ToBytes } from "../../protocol/byte-codec.js";
import { displayMessageFormat, tmuxEscape } from "../../protocol/encoder.js";
import { readFlag } from "../../protocol/flag.js";
import { readPanePid } from "../../protocol/pane-process.js";
import { recordFields, recordFormat } from "../../protocol/record.js";
import { paneIdOf } from "../../protocol/targets.js";
import { parseUint } from "../../protocol/uint.js";
import {
  capturePaneRowsCommand,
  dimension,
  screenCommand,
  screenLines,
  type Grid,
} from "../../pane-screen.js";
import {
  renditionEscape,
  renditionContinuation,
  RenditionTracker,
  type RenditionCheckpoint,
  type RenditionContext,
  type RenditionScreen,
} from "./rendition.js";
export { parseGrid } from "../../pane-screen.js";

/**
 * The replayable snapshot of a pane: the raw seed bytes, which leave the
 * cursor where tmux had it, and the size and process they were captured at.
 */
export interface Seed {
  readonly captured: Uint8Array;
  readonly size: Grid;
  /** The pane's process when captured (see {@link SeedState}). */
  readonly pid: number | null;
  readonly alternateScreen: boolean;
  readonly dead: boolean;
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
export interface SeedState extends RenditionContext {
  readonly cursor: SeedCursor;
  readonly size: Grid;
  /**
   * The pane's process (`pane_pid`), null for a pane with none. A respawn
   * gives the pane a new one and clears its screen, with no output.
   */
  readonly pid: number | null;
  /** Scrollback line count (`history_size`). */
  readonly historySize: number;
  readonly dead: boolean;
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
interface SeedRendition {
  readonly observed?: RenditionCheckpoint;
  readonly renderedScreen?: RenditionScreen;
}

export function buildSeed(
  captureOutput: readonly string[],
  state: SeedState,
  historyLines: number,
  rendition: SeedRendition = {},
): Seed {
  const { size, historySize } = state;
  const { observed } = rendition;

  const lines = screenLines(
    captureOutput,
    size.rows +
      (state.alternateScreen ? 0 : Math.min(historyLines, historySize)),
  );
  const cursor = cursorRow(state, lines);
  const gridRendition = new RenditionTracker();
  let shift = SI;
  let upperRows = "";
  for (const line of lines.slice(0, cursor.index)) {
    gridRendition.feed(line);
    const shiftAt = Math.max(line.lastIndexOf(SI), line.lastIndexOf(SO));
    if (shiftAt >= 0) shift = line[shiftAt];
    // A scrolling line feed fills the new row with the current background.
    upperRows += line + DEFAULT_BACKGROUND + "\r\n" + gridRendition.background;
  }
  const cursorRendition =
    state.cursor.kind === "wrap-pending" ? gridRendition.active + shift : "";

  // [LAW:no-ambient-temporal-coupling] Paint the grid, position the cursor,
  // then restore the live rendition and any split control sequence. The
  // renderer's program-owned cursor save has no part in painting the grid.
  //
  // The capture text arrives as Latin-1 (one code unit per raw byte — see the
  // transport). Convert back to the exact byte sequence so the sink receives
  // RAW BYTES, identical in kind to the live `write()` path; the renderer is
  // the single decoding authority. We never UTF-8-decode terminal data. The
  // mode escapes are ASCII, so they encode 1:1.
  const captured = latin1ToBytes(
    preamble(state, rendition) +
      upperRows +
      cursor.start +
      gridRendition.background +
      lines.slice(cursor.index).join("\r\n") +
      region(state) +
      cursorRendition +
      cursor.place +
      modes(state) +
      (observed
        ? renditionEscape(observed.attributes) + renditionContinuation(observed)
        : `${ESC}[0m`),
  );

  return {
    captured,
    size,
    pid: state.pid,
    alternateScreen: state.alternateScreen,
    dead: state.dead,
  };
}

// [LAW:no-ambient-temporal-coupling] tmux selects and captures the active
// grid in the same queue turn as the state read. The alternate grid has no
// history of its own. Asking it for history would prepend main-screen rows.
export function seedCaptureCommand(paneId: number, history: number): string {
  if (history === 0) return screenCommand(paneId, 0, "ansi", SEED_STATE_FORMAT);
  const target = paneIdOf(paneId);
  const alternate = tmuxEscape(capturePaneRowsCommand(target, 0, "ansi"));
  const main = tmuxEscape(capturePaneRowsCommand(target, history, "ansi"));
  return `if-shell -F -t ${target} '#{alternate_on}' ${alternate} ${main} ; ${displayMessageFormat(SEED_STATE_FORMAT, target)}`;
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
const SO = "\x0e";
const CLEAR = `${ESC}[r${ESC}[H${ESC}[0m${ESC}[2J${ESC}[3J${ESC}(B${ESC})0${SI}${ESC}[4l`;
const DEFAULT_BACKGROUND = `${ESC}[49m`;

// The cursor's row: its index in the lines the seed draws, and the two halves
// the seed draws around the rows below it and the modes that home the cursor.
interface CursorRow {
  readonly index: number;
  /**
   * Feeds in every line the screen still lacks and returns to the cursor's
   * row. Every row from here down lands on a line already in the screen.
   */
  readonly start: string;
  /**
   * Places the cursor, reprinting the row if the cursor has a pending wrap.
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
//   cell. Reprinting uses the rendition and shift at the row's start.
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
    start: `${DEFAULT_BACKGROUND}${"\n".repeat(s.size.rows - 1 - row)}${ESC}[${row + 1};1H`,
    place: `${ESC}[${row - frame.top + 1};${col}H${reprint}`,
  };
}

// Before content: establish the correct screen buffer, clear it, then set
// autowrap — all of which affect how screen content lays out.
//   On a reseed, ?1049l exits a stale alt screen before drawing main-screen
//   content. An already active alternate buffer can be repainted with ?47h,
//   which leaves its program-owned save slot alone. If the capture covered
//   the live enter, ?1049h must save the pen that tmux did at that enter.
// [LAW:one-source-of-truth] tmux holds the pane's history; a seed replaces
//   the buffer it draws into with tmux's copy. On the main screen that is
//   the scrollback and the screen, so however often a pane is recaptured,
//   its history is there once; the alternate screen has no scrollback.
// [LAW:dataflow-not-control-flow] The clear is the same bytes for every
//   seed; the state selects only the screen buffer and the modes.
function preamble(
  s: SeedState,
  { observed, renderedScreen }: SeedRendition,
): string {
  const screen = observed?.screen;
  const mainSave =
    screen?.kind === "alternate" ? screen.returnAttributes : undefined;
  const renderedAlternate = renderedScreen?.kind === "alternate";
  const reuseAlternate =
    renderedAlternate && mainSave === renderedScreen.returnAttributes;
  // [LAW:no-ambient-temporal-coupling] A return and re-entry can both be
  // before the cutoff. Save the new main pen with the main buffer active.
  const switchScreen = s.alternateScreen
    ? reuseAlternate || !s.alternateSaved
      ? `${ESC}[?47h`
      : (renderedAlternate ? `${ESC}[?1049l` : "") +
        (mainSave ? renditionEscape(mainSave) : `${ESC}[0m`) +
        `${ESC}[?1049h`
    : `${ESC}[?1049l`;
  const saved = observed?.saved;
  // tmux's ordinary save is independent of its alternate return, while the
  // renderer's save slot may have been used for either. Only RIS supplies a
  // known saved position. Otherwise keep the renderer's saved coordinates.
  const updateSave =
    (saved?.atHome ? `${ESC}[?6l${ESC}[H` : `${ESC}8`) +
    (saved ? renditionEscape(saved.attributes) : `${ESC}[0m`) +
    `${ESC}7`;
  return (
    "\x18" + // CAN: cancel any partial renderer control before drawing
    switchScreen +
    updateSave +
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
//   SI ends the shift the capture's last cell left set.
//   G1 stays the line-drawing set, which a curses program designates once
//   at startup and then reaches with SO.
function modes(s: SeedState): string {
  return (
    mode(s.cursorVisible, `${ESC}[?25h`, `${ESC}[?25l`) + // DECTCEM
    mode(s.insertMode, `${ESC}[4h`, `${ESC}[4l`) + // IRM
    mode(s.applicationCursorKeys, `${ESC}[?1h`, `${ESC}[?1l`) + // DECCKM
    mode(s.applicationKeypad, `${ESC}=`, `${ESC}>`) + // DECKPAM/DECKPNM
    SI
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
  pane_dead: "flag",
  "alternate-screen": "flag",
  alternate_saved_x: "count",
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
    alternateEnabled: f["alternate-screen"],
    // tmux uses UINT_MAX for an unset alternate-screen cursor.
    alternateSaved: f.alternate_saved_x !== 0xffffffff,
    dead: f.pane_dead,
    cursorVisible: f.cursor_flag,
    insertMode: f.insert_flag,
    applicationCursorKeys: f.keypad_cursor_flag,
    applicationKeypad: f.keypad_flag,
    autowrap: f.wrap_flag,
    originMode: f.origin_flag,
    scrollRegion,
  };
}

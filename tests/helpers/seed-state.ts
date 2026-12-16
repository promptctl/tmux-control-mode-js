// tests/helpers/seed-state.ts
//
// The `display-message` reply PaneStream takes with each capture, as a
// tmux >= 3.2 writes it: every format of SEED_STATE_FORMAT, in its order.
// Fakes answer the state command with this so a capture parses as a real
// one does.

import { recordFormat } from "../../src/protocol/record.js";
import {
  buildSeed,
  readSeedCapture,
  SEED_STATE_FIELDS,
  type SeedState,
  type SeedStateField,
} from "../../src/window-terminal/engine/seed-builder.js";

/** The pane process every fake capture reports unless told otherwise. */
export const SEED_PANE_PID = 4242;

/**
 * A full state line: each field `fields` names, by tmux's format name, and
 * otherwise an 80x24 main-screen pane with the cursor visible at the origin,
 * autowrap on, the other modes off, no history, and the scroll region the
 * whole screen.
 */
export function seedStateLine(
  fields: Partial<Record<SeedStateField, number>> = {},
): string {
  const rows = fields.pane_height ?? 24;
  const values: Record<SeedStateField, number> = {
    cursor_x: 0,
    cursor_y: 0,
    alternate_on: 0,
    cursor_flag: 1,
    insert_flag: 0,
    keypad_cursor_flag: 0,
    keypad_flag: 0,
    wrap_flag: 1,
    origin_flag: 0,
    pane_height: rows,
    history_size: 0,
    scroll_region_upper: 0,
    scroll_region_lower: rows - 1,
    pane_width: 80,
    pane_pid: SEED_PANE_PID,
    alternate_saved_x: 0xffffffff,
    alternate_saved_y: 0xffffffff,
    ...fields,
  };
  return recordFormat(SEED_STATE_FIELDS.map((f) => String(values[f])));
}

/** Draw a scripted capture through the same parser and builder as PaneStream. */
export function seedFromCapture(
  lines: readonly string[],
  state: SeedState,
  history: number,
) {
  const capture = readSeedCapture(lines, state, history);
  if (capture === null) throw new Error("malformed seed fixture");
  return buildSeed(capture);
}

/** PaneStream's subscription report of a pane's size and process. */
export function paneReport(
  cols: number,
  rows: number,
  pid: number = SEED_PANE_PID,
): string {
  return recordFormat([cols, rows, pid].map(String));
}

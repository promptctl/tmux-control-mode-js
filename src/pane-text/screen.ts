import headless from "@xterm/headless";
import { countCellsAsTmux } from "../window-terminal/cells/tmux-cells.js";

// @xterm/headless is CommonJS: Node gives it to an ES module whole, as its
// default export.
const { Terminal } = headless;
export type HeadlessTerminal = InstanceType<typeof Terminal>;

/** The screen's rows, and for each row the cell of each UTF-16 code unit. */
// [LAW:one-source-of-truth] Read in one pass at one moment: a row's text
//   and its cells cannot come from two reads of the terminal.
export interface Picture {
  readonly rows: readonly string[];
  readonly columns: readonly (readonly number[])[];
}

export function createScreen(): HeadlessTerminal {
  const terminal = new Terminal({ scrollback: 0, allowProposedApi: true });
  try {
    countCellsAsTmux(terminal.unicode);
  } catch (error) {
    terminal.dispose();
    throw error;
  }
  return terminal;
}

// Each row's text, a cell's characters or a space for an empty one, and the
// cell of each of its UTF-16 code units, as `indexOf` counts them.
export function readPicture(terminal: HeadlessTerminal): Picture {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  const rows: string[] = [];
  const columns: number[][] = [];
  for (let y = 0; y < terminal.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y);
    if (line === undefined) {
      throw new Error(`screen row ${y} is missing from the terminal buffer`);
    }
    let row = "";
    const at: number[] = [];
    for (let x = 0; x < line.length; x++) {
      line.getCell(x, cell);
      // The second cell of a wide character holds nothing of its own.
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      row += chars;
      for (let units = chars.length; units > 0; units--) at.push(x);
    }
    rows.push(row);
    columns.push(at);
  }
  return { rows, columns };
}

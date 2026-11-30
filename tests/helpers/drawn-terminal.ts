// tests/helpers/drawn-terminal.ts
//
// Headless xterm.js as the oracle for what a terminal shows: draw bytes into
// it, read its buffer back.

import { Terminal } from "@xterm/headless";
import type { Grid } from "../../src/window-terminal/engine/terminal-sink.js";

/** Write `data` into `term`, resolving once xterm.js has parsed it. */
export function draw(term: Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

/** Every line of `term`'s active buffer, scrollback first. */
export function rowsOf(term: Terminal): string[] {
  const buf = term.buffer.active;
  return Array.from({ length: buf.length }, (_, y) => {
    const line = buf.getLine(y);
    if (line === undefined) {
      throw new Error(`buffer line ${y} of ${buf.length} is missing`);
    }
    return line.translateToString(true);
  });
}

/**
 * What a terminal of `size` shows after drawing `seed`, raw bytes as a sink
 * gets them: every buffer line, scrollback first, and the cursor on the
 * screen.
 */
export async function drawnSeed(
  seed: Uint8Array,
  size: Grid,
): Promise<{ rows: string[]; cursor: { col: number; row: number } }> {
  const term = new Terminal({ ...size, allowProposedApi: true });
  await draw(term, seed);
  const buf = term.buffer.active;
  return { rows: rowsOf(term), cursor: { col: buf.cursorX, row: buf.cursorY } };
}

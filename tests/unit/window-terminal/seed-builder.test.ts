// tests/unit/window-terminal/seed-builder.test.ts
//
// Isolation tests for the pure tmux capture-grid reconstruction extracted
// from PaneStream.seed() (GM6 / tmux-complexity-lkg.8): `parseSeedState`
// reads the state reply, `buildSeed` turns a capture and that state into seed
// bytes. No client, async, or state dependency.
//
// [LAW:behavior-not-structure] Assertions target the returned values
//   (decoded bytes, cursor, size, accept/reject), never internals. The
//   PaneStream tests (pane-stream.test.ts) drive the same algorithm through
//   attach().

import { describe, it, expect } from "vitest";
import { Terminal } from "@xterm/headless";
import { recordFormat } from "../../../src/protocol/record.js";
import {
  parseSeedState,
  readSeedCapture,
  type SeedState,
  type SeedStateField,
} from "../../../src/window-terminal/engine/seed-builder.js";
import { draw, drawnSeed, rowsOf } from "../../helpers/drawn-terminal.js";
import {
  seedFromCapture as buildSeed,
  seedStateLine,
} from "../../helpers/seed-state.js";

const ESC = "\x1b";
// Seed bytes are raw (same kind as live write()); decode them to inspect the
// ASCII escapes in them as text.
const text = (bytes: Uint8Array): string =>
  new TextDecoder("latin1").decode(bytes);

// A state reply as tmux writes it, from its fields separated by `;` here for
// reading.
const reply = (fields: string, saved = "4294967295;4294967295"): string =>
  recordFormat(`${fields};${saved}`.split(";"));

const parsed = (line: string): SeedState => {
  const state = parseSeedState(line);
  if (state === null) throw new Error(`state line rejected: ${line}`);
  return state;
};
type Fields = Partial<Record<SeedStateField, number>>;
// The state tmux reports with `fields` (see seedStateLine), as parsed.
const paneState = (fields: Fields): SeedState => parsed(seedStateLine(fields));

describe("parseSeedState", () => {
  it("reads every field of the state reply", () => {
    expect(
      parseSeedState(reply("3;5;1;0;1;1;0;1;1;24;100;2;20;80;4242", "7;9")),
    ).toEqual({
      cursor: { kind: "cell", col: 3, row: 5 },
      size: { cols: 80, rows: 24 },
      pid: 4242,
      historySize: 100,
      alternateScreen: true,
      savedCursor: { kind: "cell", col: 7, row: 9 },
      cursorVisible: false,
      insertMode: true,
      applicationCursorKeys: true,
      applicationKeypad: false,
      autowrap: true,
      originMode: true,
      scrollRegion: { top: 2, bottom: 20 },
    });
  });

  it("reads a cursor at the pane's width as a wrap pending", () => {
    expect(
      paneState({ pane_width: 10, cursor_x: 10, cursor_y: 2 }).cursor,
    ).toEqual({ kind: "wrap-pending", row: 2 });
  });

  it("reads an empty pid as a pane with no process", () => {
    expect(
      parseSeedState(reply("0;0;0;1;0;0;0;1;0;24;0;0;23;80;"))?.pid,
    ).toBeNull();
  });

  // [LAW:parse-dont-validate] Every malformed shape is a malformed reply, not
  // a picture with that field missing.
  it.each([
    ["cursor only", "0;0"],
    ["a field short", "0;0;0;1;0;0;0;1;0;24;0;0;23;80"],
    ["a field over", "0;0;0;1;0;0;0;1;0;24;0;0;23;80;4242;1"],
    ["an empty cursor_y", "5;;0;1;0;0;0;1;0;24;0;0;23;80;4242"],
    ["a negative cursor", "-1;0;0;1;0;0;0;1;0;24;0;0;23;80;4242"],
    ["an empty flag", "0;0;;1;0;0;0;1;0;24;0;0;23;80;4242"],
    ["a flag that is not 0/1", "0;0;2;1;0;0;0;1;0;24;0;0;23;80;4242"],
    ["an empty width", "0;0;0;1;0;0;0;1;0;24;0;0;23;;4242"],
    ["an empty height", "0;0;0;1;0;0;0;1;0;;0;0;23;80;4242"],
    ["a zero width", "0;0;0;1;0;0;0;1;0;24;0;0;23;0;4242"],
    ["a zero height", "0;0;0;1;0;0;0;1;0;0;0;0;23;80;4242"],
    ["an exponent", "0;0;0;1;0;0;0;1;0;24;0;0;23;8e1;4242"],
    ["a decimal point", "0;0;0;1;0;0;0;1;0;24.0;0;0;23;80;4242"],
    ["a leading space", "0;0;0;1;0;0;0;1;0; 24;0;0;23;80;4242"],
    ["an empty history_size", "0;0;0;1;0;0;0;1;0;24;;0;23;80;4242"],
    ["a region row that is not digits", "0;0;0;1;0;0;0;1;0;24;0;0;x;80;4242"],
    [
      "a region whose top is below its bottom",
      "0;0;0;1;0;0;0;1;0;24;0;5;3;80;4242",
    ],
    [
      "a region past the pane's last row",
      "0;0;0;1;0;0;0;1;0;24;0;0;24;80;4242",
    ],
    ["a one-row region on a taller pane", "0;0;0;1;0;0;0;1;0;24;0;5;5;80;4242"],
    [
      "a cursor below the pane's last row",
      "0;24;0;1;0;0;0;1;0;24;0;0;23;80;4242",
    ],
    [
      "a cursor past the pending-wrap column",
      "81;0;0;1;0;0;0;1;0;24;0;0;23;80;4242",
    ],
    ["a pid that is not digits", "0;0;0;1;0;0;0;1;0;24;0;0;23;80;x"],
    ["a trailing newline", "0;0;0;1;0;0;0;1;0;24;0;0;23;80;4242\n"],
  ])("rejects %s", (_, line) => {
    expect(parseSeedState(reply(line))).toBeNull();
  });

  it("rejects an empty reply, and one whose last field ends with no tab", () => {
    expect(parseSeedState("")).toBeNull();
    expect(
      parseSeedState(reply("0;0;0;1;0;0;0;1;0;24;0;0;23;80;4242").slice(0, -1)),
    ).toBeNull();
  });
});

describe("buildSeed: byte fidelity", () => {
  it("round-trips raw 8-bit bytes without UTF-8 substitution", () => {
    const { captured } = buildSeed(
      ["\x80\xff\x00"],
      paneState({ pane_width: 20, pane_height: 1 }),
      2000,
    );
    expect(
      Buffer.from(captured).includes(Buffer.from([0x80, 0xff, 0x00])),
    ).toBe(true);
  });

  it("draws the capture's UTF-8 bytes as the characters they encode", async () => {
    // "─" is E2 94 80, one Latin-1 code unit per byte in the capture.
    const state = paneState({ pane_width: 10, pane_height: 1 });
    const { captured } = buildSeed(["\xe2\x94\x80x"], state, 0);
    expect(await drawnSeed(captured, state.size)).toEqual({
      rows: ["─x"],
      cursor: { col: 0, row: 0 },
    });
  });
});

describe("buildSeed: trailing-artifact strip", () => {
  it("drops the single trailing empty row (capture-pane's trailing \\n)", async () => {
    const state = paneState({ pane_width: 20, pane_height: 2 });
    const { captured } = buildSeed(["row-0", "row-1", ""], state, 0);
    expect((await drawnSeed(captured, state.size)).rows).toEqual([
      "row-0",
      "row-1",
    ]);
  });
});

describe("buildSeed: cursor and size", () => {
  it("ends at the cursor, and is the pane size, the capture was taken at", async () => {
    const state = paneState({ cursor_x: 3, cursor_y: 5 });
    const { captured, size } = buildSeed([], state, 0);
    expect((await drawnSeed(captured, size)).cursor).toEqual({
      col: 3,
      row: 5,
    });
    expect(size).toEqual({ cols: 80, rows: 24 });
  });
});

describe("buildSeed: row-exact normalization", () => {
  it("pads trailing blank rows up to history+height so the grid is exact", async () => {
    // pane_height=8, history_size=0. Two content rows → 6 padded blanks →
    // exactly 8 rows, so a bottom-anchored viewport aligns the cursor.
    const state = paneState({ pane_height: 8, cursor_y: 7 });
    const { captured } = buildSeed(["AA", "BB"], state, 2000);
    expect(await drawnSeed(captured, state.size)).toEqual({
      rows: ["AA", "BB", "", "", "", "", "", ""],
      cursor: { col: 0, row: 7 },
    });
  });

  it("caps padded history rows at min(historyLines, history_size)", async () => {
    // history_size=100 but the caller only asked for 3 scrollback lines, so
    // targetRows = min(3,100) + height(2) = 5.
    const state = paneState({ pane_height: 2, history_size: 100 });
    const { captured } = buildSeed(["X"], state, 3);
    expect((await drawnSeed(captured, state.size)).rows).toEqual([
      "X",
      "",
      "",
      "",
      "",
    ]);
  });
});

describe("buildSeed: terminal modes", () => {
  const term = (): Terminal =>
    new Terminal({ cols: 20, rows: 3, allowProposedApi: true });

  it("draws a main-screen pane into the main buffer, from an alternate screen", async () => {
    const t = term();
    await draw(t, `${ESC}[?1049hstale`);
    await draw(t, buildSeed(["hi"], paneState({ pane_height: 3 }), 0).captured);
    expect(t.buffer.active.type).toBe("normal");
    expect(rowsOf(t)[0]).toBe("hi");
  });

  it("draws an alternate-screen pane into the alternate buffer", async () => {
    const t = term();
    const state = paneState({ pane_height: 3, alternate_on: 1 });
    expect(state.savedCursor).toBeNull();
    await draw(
      t,
      buildSeed(["hi", "", "", "hi", "", "", "saved", "", ""], state, 0)
        .captured,
    );
    expect(t.buffer.active.type).toBe("alternate");
    expect(rowsOf(t)[0]).toBe("hi");
  });

  it("restores the saved main cursor and history immediately on alternate exit", async () => {
    const t = term();
    const state = paneState({
      alternate_on: 1,
      alternate_saved_x: 4,
      alternate_saved_y: 1,
      cursor_x: 1,
      cursor_y: 2,
      history_size: 1,
      pane_height: 3,
      pane_width: 20,
    });
    const alt = ["", "ALT", ""];
    const seed = buildSeed(
      [`${ESC}[31mhistory\x0eq`, ...alt, ...alt, "q-main", "", "prompt"],
      state,
      1,
    );
    await draw(t, seed.captured);
    await draw(t, seed.captured);
    expect(rowsOf(t)).toEqual(alt);
    await draw(t, `${ESC}[?1049l`);
    expect(rowsOf(t)).toEqual(["history─", "q-main", "", "prompt"]);
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([4, 1]);
    expect(t.buffer.active.getLine(1)?.getCell(0)?.isFgDefault()).toBe(true);
  });

  it("rejects an alternate capture with no saved viewport", () => {
    const state = paneState({ alternate_on: 1, pane_height: 2 });
    expect(readSeedCapture(["alt", "", "alt", ""], state, 0)).toBeNull();
  });

  // Each case starts from a terminal the live stream left in the other modes.
  it.each([
    ["set", 1, `${ESC}[?7l${ESC}[?25l`],
    ["reset", 0, `${ESC}[4h${ESC}[?1h${ESC}=${ESC}[?6h${ESC}[?25l`],
  ])("leaves the modes tmux reports %s", async (_, on, left) => {
    const t = term();
    await draw(t, left);
    const seed = buildSeed(
      ["x"],
      paneState({
        pane_height: 3,
        insert_flag: on,
        keypad_cursor_flag: on,
        keypad_flag: on,
        origin_flag: on,
        wrap_flag: 1 - on,
        cursor_flag: 1 - on,
      }),
      0,
    );
    await draw(t, seed.captured);
    expect(t.modes).toMatchObject({
      insertMode: on === 1,
      applicationCursorKeysMode: on === 1,
      applicationKeypadMode: on === 1,
      originMode: on === 1,
      wraparoundMode: on === 0,
    });
    // xterm.js exposes no cursor visibility to read back.
    expect(text(seed.captured)).toContain(on ? `${ESC}[?25l` : `${ESC}[?25h`);
  });
});

// [LAW:behavior-not-structure] The seed's contract is what a terminal shows
// after drawing it, so these write it into a real xterm.js (headless) and read
// the buffer back.
describe("buildSeed: drawn into xterm.js", () => {
  const newTerm = (): Terminal =>
    new Terminal({
      cols: 20,
      rows: 3,
      scrollback: 100,
      allowProposedApi: true,
    });
  // A 20x3 main-screen pane with 5 history rows, cursor on its last row.
  const PANE: Fields = {
    pane_width: 20,
    pane_height: 3,
    cursor_y: 2,
    history_size: 5,
  };
  const state = paneState(PANE);
  const history = ["h0", "h1", "h2", "h3", "h4"];

  it("holds the pane's history once, however often it is reseeded", async () => {
    const term = newTerm();
    const seed = buildSeed([...history, "s0", "s1", "s2", ""], state, 2000);
    for (let i = 0; i < 3; i++) await draw(term, seed.captured);
    expect(rowsOf(term)).toEqual([...history, "s0", "s1", "s2"]);
  });

  it("leaves no tail of an old row under a shorter new one", async () => {
    const term = newTerm();
    await draw(term, buildSeed(["long-old-row", "", ""], state, 0).captured);
    await draw(term, buildSeed(["new", "", ""], state, 0).captured);
    expect(rowsOf(term)[0]).toBe("new");
  });

  it("holds the history once under a scroll region the live stream left set", async () => {
    const term = newTerm();
    // A program set a region below the top row; rows written inside it would
    // never scroll into the scrollback.
    await draw(term, `${ESC}[2;3r`);
    const seed = buildSeed([...history, "s0", "s1", "s2", ""], state, 2000);
    for (let i = 0; i < 2; i++) await draw(term, seed.captured);
    expect(rowsOf(term)).toEqual([...history, "s0", "s1", "s2"]);
  });

  it("leaves tmux's scroll region in force, with the cursor where tmux has it", async () => {
    const term = newTerm();
    const seed = buildSeed(
      [...history, "s0", "s1", "s2", ""],
      paneState({ ...PANE, scroll_region_upper: 1 }),
      2000,
    );
    await draw(term, seed.captured);
    expect(term.buffer.active.cursorY).toBe(2);
    // A line feed on the region's bottom row scrolls the region alone.
    await draw(term, "\r\nnew");
    expect(rowsOf(term)).toEqual([...history, "s0", "s2", "new"]);
  });

  it("restores origin mode, so the program's later CUP lands where tmux puts it", async () => {
    const term = newTerm();
    const seed = buildSeed(
      [...history, "s0", "s1", "s2", ""],
      paneState({
        ...PANE,
        cursor_y: 1,
        origin_flag: 1,
        scroll_region_upper: 1,
      }),
      2000,
    );
    await draw(term, seed.captured);
    expect(term.modes.originMode).toBe(true);
    expect(term.buffer.active.cursorY).toBe(1);
    // Under DECOM, row 1 is the region's top: screen row 1, as in tmux.
    await draw(term, `${ESC}[1;1Hz`);
    expect(rowsOf(term)).toEqual([...history, "s0", "z1", "s2"]);
  });

  it("puts a cursor tmux holds above the region under DECOM on the region's top", async () => {
    const term = newTerm();
    // tmux's DECSTBM homes to the screen's top-left even under DECOM; xterm.js
    // can hold no row outside the region then, so the nearest is its top.
    const seed = buildSeed(
      [...history, "s0", "s1", "s2", ""],
      paneState({
        ...PANE,
        cursor_y: 0,
        origin_flag: 1,
        scroll_region_upper: 1,
      }),
      2000,
    );
    await draw(term, seed.captured);
    expect(term.buffer.active.cursorY).toBe(1);
  });

  it("scrolls each row in with the default background, keeping the pen across rows", async () => {
    const term = newTerm();
    // capture-pane carries the pen: h2 ends on red and the SGR that ends it
    // comes before h3's first cell, after the line feed scrolled h3's line
    // in. Every row below h2 is default past its cells, in history and on
    // screen alike, and so are the padding rows below the capture.
    const seed = buildSeed(
      ["h0", "h1", `h2${ESC}[41mr`, `${ESC}[49mh3`, "h4", "s0", ""],
      state,
      2000,
    );
    await draw(term, seed.captured);
    const buf = term.buffer.active;
    expect(rowsOf(term)).toEqual(["h0", "h1", "h2r", "h3", "h4", "s0", "", ""]);
    expect(buf.getLine(3)?.getCell(0)?.isBgDefault()).toBe(true);
    expect(buf.getLine(3)?.getCell(1)?.isBgDefault()).toBe(true);
    for (let y = 3; y < buf.length; y++)
      expect(buf.getLine(y)?.getCell(10)?.isBgDefault()).toBe(true);
  });

  it("draws each row on its own line while xterm trims a full scrollback", async () => {
    // Five history rows into a two-row scrollback: each feed past the third
    // row trims the oldest line instead of growing the buffer.
    const term = new Terminal({
      cols: 20,
      rows: 3,
      scrollback: 2,
      allowProposedApi: true,
    });
    const seed = buildSeed([...history, "s0", "s1", "s2", ""], state, 2000);
    await draw(term, seed.captured);
    expect(rowsOf(term)).toEqual(["h3", "h4", "s0", "s1", "s2"]);
    expect(term.buffer.active.cursorY).toBe(2);
  });

  it("joins the rows from the cursor's down without painting their tails", async () => {
    const term = newTerm();
    // x's row ends on a red that continues into the rows below the cursor's.
    // Their lines are on the screen before they are drawn, so no line feed
    // between them scrolls in a line filled with the red.
    const seed = buildSeed(
      ["h0", "h1", `x${ESC}[41m`, "y", "z", ""],
      paneState({ ...PANE, cursor_y: 0, history_size: 2 }),
      2000,
    );
    await draw(term, seed.captured);
    const buf = term.buffer.active;
    expect(rowsOf(term)).toEqual(["h0", "h1", "x", "y", "z"]);
    for (const y of [3, 4]) {
      expect(buf.getLine(y)?.getCell(0)?.isBgDefault()).toBe(false);
      expect(buf.getLine(y)?.getCell(1)?.isBgDefault()).toBe(true);
    }
  });

  it("carries the pen into a row whose first cell continues it", async () => {
    const term = newTerm();
    // h2's red continues into h3's first cell with no SGR between them.
    const seed = buildSeed([`h2${ESC}[41mr`, "x", ""], state, 0);
    await draw(term, seed.captured);
    expect(term.buffer.active.getLine(1)?.getCell(0)?.isBgDefault()).toBe(
      false,
    );
  });

  it("draws ASCII through a line-drawing charset a DECRC restores", async () => {
    const term = newTerm();
    // DECSC saves G0 = DEC Special Graphics; the seed's ?1049l restores it.
    await draw(term, `${ESC}(0${ESC}7${ESC}(B`);
    await draw(term, buildSeed(["qq", "", ""], state, 0).captured);
    expect(rowsOf(term)[0]).toBe("qq");
  });

  it("draws the capture's SO … SI cells as line drawing", async () => {
    const term = newTerm();
    await draw(term, buildSeed(["a\x0eqq\x0fb", "", ""], state, 0).captured);
    expect(rowsOf(term)[0]).toBe("a──b");
  });

  it("hands the live stream tmux's initial shift and pen, not the capture's last", async () => {
    const term = newTerm();
    // capture-pane leaves its last cell's SGR and SO in force.
    const seed = buildSeed([`${ESC}[41mx\x0eq`, "", ""], state, 0);
    await draw(term, seed.captured);
    await draw(term, "q");
    expect(rowsOf(term)[2]).toBe("q");
    expect(term.buffer.active.getLine(2)?.getCell(0)?.isBgDefault()).toBe(true);
  });

  it("clears with the default background, not attributes DECRC restores", async () => {
    const term = newTerm();
    // A red background is current when the program enters the alt screen, so
    // ?1049h saves it and the seed's ?1049l restores it.
    await draw(term, `${ESC}[41m${ESC}[?1049h`);
    await draw(term, buildSeed(["x", "", ""], state, 0).captured);
    const cell = term.buffer.active.getLine(2)?.getCell(5);
    expect(cell?.isBgDefault()).toBe(true);
  });

  // tmux reports cursor_x == pane_width while a wrap is pending: the program
  // printed into the last column, and its next character starts the next row.
  describe("a wrap tmux has pending", () => {
    const pending = (fields: Fields = {}): SeedState =>
      paneState({
        pane_width: 10,
        pane_height: 3,
        cursor_x: 10,
        cursor_y: 1,
        history_size: 2,
        ...fields,
      });
    const wrapTerm = (scrollback = 100): Terminal =>
      new Terminal({ cols: 10, rows: 3, scrollback, allowProposedApi: true });
    // s1 fills the row under a red the capture carried in from s0; s2 ends it.
    const capture = [
      "h0",
      "h1",
      `s0${ESC}[41m`,
      "0123456789",
      `${ESC}[49ms2`,
      "",
    ];

    it("lands the program's next character at the start of the next row", async () => {
      const term = wrapTerm();
      await draw(term, buildSeed(capture, pending(), 2000).captured);
      await draw(term, "X");
      expect(rowsOf(term)).toEqual(["h0", "h1", "s0", "0123456789", "X2"]);
      const s1 = term.buffer.active.getLine(3);
      for (let x = 0; x < 10; x++)
        expect(s1?.getCell(x)?.isBgDefault()).toBe(false);
      expect(term.buffer.active.getLine(4)?.getCell(0)?.isBgDefault()).toBe(
        true,
      );
    });

    it("reprints a row a line-drawing shift carries into as line drawing", async () => {
      const term = wrapTerm();
      const seed = buildSeed(
        ["ab\x0eqq", "qqqqqqqqqq", "\x0fz", ""],
        pending({ history_size: 0 }),
        0,
      );
      await draw(term, seed.captured);
      await draw(term, "X");
      expect(rowsOf(term)).toEqual(["ab──", "──────────", "X"]);
    });

    it("keeps the row and the wrap with insert mode on", async () => {
      const term = wrapTerm();
      await draw(
        term,
        buildSeed(capture, pending({ insert_flag: 1 }), 2000).captured,
      );
      await draw(term, "X");
      expect(rowsOf(term)).toEqual(["h0", "h1", "s0", "0123456789", "Xs2"]);
    });

    it("keeps the rows and the wrap while xterm trims a full scrollback", async () => {
      const term = wrapTerm(1);
      await draw(term, buildSeed(capture, pending(), 2000).captured);
      await draw(term, "X");
      expect(rowsOf(term)).toEqual(["h1", "s0", "0123456789", "X2"]);
    });

    it("keeps the wrap under origin mode, on the region's row", async () => {
      const term = wrapTerm();
      const seed = buildSeed(
        capture,
        pending({ origin_flag: 1, scroll_region_upper: 1 }),
        2000,
      );
      await draw(term, seed.captured);
      expect(term.modes.originMode).toBe(true);
      await draw(term, "X");
      expect(rowsOf(term)).toEqual(["h0", "h1", "s0", "0123456789", "X2"]);
    });

    it("reprints with insert mode off, whatever the live stream left", async () => {
      // A bare line feed keeps tmux's wrap pending onto a row that is not
      // full, which insert mode would push along under its own reprint.
      const term = wrapTerm();
      await draw(term, `${ESC}[4h`);
      const seed = buildSeed(
        ["0123456789", "ab", "c", ""],
        pending({ history_size: 0 }),
        0,
      );
      await draw(term, seed.captured);
      expect(rowsOf(term)).toEqual(["0123456789", "ab", "c"]);
    });
  });
});

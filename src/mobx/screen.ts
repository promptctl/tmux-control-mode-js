// src/mobx/screen.ts
// A pane's screen as text: tmux's picture of it, drawn into a headless
// terminal that counts cells as tmux does, read only while observed.

import headless from "@xterm/headless";
import {
  compareStructural,
  computed,
  createAtom,
  onBecomeUnobserved,
  type IAtom,
  type IComputedValue,
} from "mobx";
import { TMUX_CELLS } from "../window-terminal/cells/tmux-cells.js";
import {
  PaneStream,
  type TerminalConnection,
} from "../window-terminal/engine/pane-stream.js";
import type { TerminalSink } from "../window-terminal/engine/terminal-sink.js";
import type { Cell } from "./placement.js";

// @xterm/headless is CommonJS: Node gives it to an ES module whole, as its
// default export.
const { Terminal } = headless;
type HeadlessTerminal = InstanceType<typeof Terminal>;

/** What a screen needs from the model that draws it. */
export interface ScreenHost {
  /** Whether the pane's output reaches the model, so the screen can be drawn. */
  shows(paneId: number): boolean;
  /** The screen is observed: draw it once the current task's edits are done. */
  observe(screen: PaneScreen): void;
  /** The screen is no longer observed: stop drawing it. */
  unobserve(screen: PaneScreen): void;
  /** A failure of drawing this screen, or undefined once it draws again. */
  report(screen: PaneScreen, failure: Error | undefined): void;
}

/** The screen's rows, and for each row the cell of each UTF-16 code unit. */
interface Text {
  readonly rows: readonly string[];
  readonly columns: readonly (readonly number[])[];
}

/**
 * A pane's screen, as text tmux would show. `rows` and `find` are undefined
 * until tmux's picture of the pane is drawn, and while a picture failed to
 * be taken.
 */
export interface Screen {
  /** Each row of the screen as text; an empty cell is a space. */
  readonly rows: readonly string[] | undefined;
  find(text: string): readonly Cell[] | undefined;
}

/** A screen the model draws while it is observed. */
export class PaneScreen implements Screen {
  private readonly atom: IAtom;
  private drawing: Drawing | undefined;
  private readonly text: IComputedValue<Text | undefined>;
  private readonly found = new Map<
    string,
    IComputedValue<readonly Cell[] | undefined>
  >();

  constructor(
    readonly paneId: number,
    private readonly host: ScreenHost,
  ) {
    // [LAW:single-enforcer] The atom is observed exactly while the screen is
    //   both observed and one the model can draw, so its observation alone
    //   starts and stops the drawing.
    this.atom = createAtom(
      `screen %${paneId}`,
      () => host.observe(this),
      () => host.unobserve(this),
    );
    this.text = computed(
      () => {
        if (!host.shows(paneId)) return undefined;
        this.atom.reportObserved();
        return this.drawing?.read();
      },
      { equals: compareStructural },
    );
  }

  get rows(): readonly string[] | undefined {
    return this.text.get()?.rows;
  }

  /**
   * Every place `text` appears within a row: its row, and the column of the
   * cell its first character is in. "Saw this string" is a non-empty answer.
   *
   * @throws RangeError for empty `text`.
   */
  find(text: string): readonly Cell[] | undefined {
    if (text === "") throw new RangeError("find needs text to find");
    const held = this.found.get(text);
    if (held !== undefined) return held.get();
    const found = computed(
      () => {
        const screen = this.text.get();
        return screen && positions(screen, text);
      },
      { equals: compareStructural },
    );
    onBecomeUnobserved(found, () => this.found.delete(text));
    this.found.set(text, found);
    return found.get();
  }

  /** Start drawing over `connection`. Called by the model's reconcile. */
  start(connection: TerminalConnection): void {
    this.drawing = new Drawing(
      this.paneId,
      connection,
      () => this.atom.reportChanged(),
      (failure) => this.host.report(this, failure),
    );
    this.atom.reportChanged();
  }

  /** Stop drawing. Called by the model's reconcile. */
  stop(): void {
    this.drawing?.dispose();
    this.drawing = undefined;
    this.host.report(this, undefined);
    this.atom.reportChanged();
  }
}

function positions(screen: Text, text: string): Cell[] {
  const cells: Cell[] = [];
  for (const [row, line] of screen.rows.entries()) {
    for (let i = line.indexOf(text); i !== -1; i = line.indexOf(text, i + 1)) {
      cells.push({ row, column: screen.columns[row][i] });
    }
  }
  return cells;
}

/**
 * One drawing of a pane: a stream of its picture and output into a headless
 * terminal. Its picture counts as drawn from the first seed parsed until a
 * capture fails.
 */
class Drawing {
  private readonly terminal: HeadlessTerminal;
  private readonly sink: TerminalSink;
  private readonly stream: PaneStream;
  private drawn = false;

  constructor(
    paneId: number,
    connection: TerminalConnection,
    changed: () => void,
    report: (failure: Error | undefined) => void,
  ) {
    const terminal = new Terminal({ scrollback: 0, allowProposedApi: true });
    terminal.unicode.register(TMUX_CELLS);
    terminal.unicode.activeVersion = TMUX_CELLS.version;
    // [LAW:no-silent-failure] A terminal not counting as tmux does puts every
    //   character after a wide one in the wrong column.
    if (terminal.unicode.activeVersion !== TMUX_CELLS.version) {
      terminal.dispose();
      throw new Error(
        `@xterm/headless counts cells with ${terminal.unicode.activeVersion}, not ${TMUX_CELLS.version}`,
      );
    }
    terminal.onWriteParsed(changed);
    terminal.onResize(changed);
    this.terminal = terminal;
    const sink: TerminalSink = {
      seed: (captured, trailing) => {
        terminal.write(captured, () => {
          this.drawn = true;
          report(undefined);
          changed();
        });
        for (const chunk of trailing) terminal.write(chunk);
      },
      write: (data) => terminal.write(data),
      resize: (cols, rows) => terminal.resize(cols, rows),
      isVisible: () => true,
      dispose: () => terminal.dispose(),
    };
    this.stream = new PaneStream({
      client: connection,
      paneId,
      historyLines: 0,
    });
    this.stream.on("error", ({ phase, cause }) => {
      if (phase === "seed") this.drawn = false;
      report(cause instanceof Error ? cause : new Error(String(cause)));
      changed();
    });
    this.stream.attach(sink);
    this.sink = sink;
  }

  /** The screen as text, or undefined while it is not drawn. */
  read(): Text | undefined {
    return this.drawn ? readText(this.terminal) : undefined;
  }

  dispose(): void {
    this.stream.dispose();
    this.sink.dispose();
  }
}

function readText(terminal: HeadlessTerminal): Text {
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
      // A column per UTF-16 code unit, as `indexOf` counts them.
      at.push(...new Array<number>(chars.length).fill(x));
    }
    rows.push(row);
    columns.push(at);
  }
  return { rows, columns };
}

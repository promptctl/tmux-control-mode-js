// src/mobx/screen.ts
// A pane's screen as text: tmux's picture of it, drawn into a headless
// terminal that counts cells as tmux does, read only while observed.

import headless, { type IBufferLine } from "@xterm/headless";
import {
  compareStructural,
  computed,
  createAtom,
  observable,
  onBecomeUnobserved,
  runInAction,
  type IAtom,
  type IComputedValue,
} from "mobx";
import { asError } from "../errors.js";
import { countCellsAsTmux } from "../window-terminal/cells/tmux-cells.js";
import {
  PaneStream,
  type TerminalConnection,
} from "../window-terminal/engine/pane-stream.js";
import type { TerminalSink } from "../window-terminal/engine/terminal-sink.js";
import { observedEntry } from "./observed-entry.js";
import type { Cell } from "./placement.js";

// @xterm/headless is CommonJS: Node gives it to an ES module whole, as its
// default export.
const { Terminal } = headless;
type HeadlessTerminal = InstanceType<typeof Terminal>;

/** What a screen needs from the model that draws it. */
export interface ScreenHost {
  /** Whether the pane's output reaches the model, so the screen can be drawn. */
  shows(paneId: number): boolean;
  /** The screen's observation changed: reconcile once the current task's edits are done. */
  schedule(): void;
}

/** The screen's rows, as the drawing that holds them reads them. */
interface Picture {
  readonly rows: readonly string[];
  readonly drawing: Drawing;
}

// One drawing's rows read again are the same picture when their text is:
// a row's text places its cells.
function samePicture(a: Picture | undefined, b: Picture | undefined): boolean {
  return a?.drawing === b?.drawing && compareStructural(a?.rows, b?.rows);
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

// Whether the screen draws: not, into a drawing, or not because its drawing
// could not start, which it tries again only once observed again.
type Drawn =
  | { readonly kind: "idle" }
  | { readonly kind: "drawing"; readonly drawing: Drawing }
  | { readonly kind: "failed" };

/** A screen the model draws while it is observed. */
export class PaneScreen implements Screen {
  private readonly atom: IAtom;
  // [LAW:single-enforcer] The atom is observed exactly while the screen is
  //   both observed and one the model can draw, so its observation alone
  //   says whether to draw, and `reconcile` alone starts and stops it.
  private observed = false;
  private drawn: Drawn = { kind: "idle" };
  private readonly failureBox = observable.box<Error | undefined>(undefined, {
    deep: false,
  });
  private readonly picture: IComputedValue<Picture | undefined>;
  private readonly found = new Map<
    string,
    IComputedValue<readonly Cell[] | undefined>
  >();

  constructor(
    readonly paneId: number,
    host: ScreenHost,
  ) {
    this.atom = createAtom(
      `screen %${paneId}`,
      () => {
        this.observed = true;
        host.schedule();
      },
      () => {
        this.observed = false;
        host.schedule();
      },
    );
    this.picture = computed(
      () => {
        if (!host.shows(paneId)) return undefined;
        this.atom.reportObserved();
        return this.drawn.kind === "drawing"
          ? this.drawn.drawing.read()
          : undefined;
      },
      { equals: samePicture },
    );
  }

  get rows(): readonly string[] | undefined {
    return this.picture.get()?.rows;
  }

  /** What drawing the pane failed at, while it has not recovered. */
  get failure(): Error | undefined {
    return this.failureBox.get();
  }

  /**
   * Every place `text` appears within a row: its row, and the column of the
   * cell its first character is in. "Saw this string" is a non-empty answer.
   *
   * @throws RangeError for empty `text`.
   */
  find(text: string): readonly Cell[] | undefined {
    if (text === "") throw new RangeError("find needs text to find");
    const found = observedEntry(this.found, text, () => {
      const answer = computed(
        () => {
          const picture = this.picture.get();
          return picture && positions(picture, text);
        },
        { equals: compareStructural },
      );
      onBecomeUnobserved(answer, () => this.found.delete(text));
      return answer;
    });
    // A read outside a derivation keeps nothing: only an observed answer
    // has anything to update.
    if (found !== undefined) return found.get();
    const picture = this.picture.get();
    return picture && positions(picture, text);
  }

  /**
   * Draw over `connection` while observed, and stop once not. Called by the
   * model's reconcile, in an action.
   */
  reconcile(connection: TerminalConnection): void {
    if (this.observed && this.drawn.kind === "idle") this.start(connection);
    else if (!this.observed && this.drawn.kind !== "idle") this.stop();
  }

  /**
   * The pane's cell in its window's layout changed: take its picture again,
   * at the size tmux now draws it. Called by the model, in an action.
   */
  resized(): void {
    if (this.drawn.kind === "drawing") this.drawn.drawing.resized();
  }

  /** Stop drawing. Called by the reconcile, and as the model closes. */
  stop(): void {
    if (this.drawn.kind === "drawing") this.drawn.drawing.dispose();
    this.drawn = { kind: "idle" };
    this.failureBox.set(undefined);
    this.atom.reportChanged();
  }

  private start(connection: TerminalConnection): void {
    const report = (failure: Error | undefined): void =>
      runInAction(() => this.failureBox.set(failure));
    // [LAW:no-silent-failure] A drawing that cannot start is this screen's
    //   failure, and the reconcile goes on to the rest.
    try {
      this.drawn = {
        kind: "drawing",
        drawing: new Drawing(
          this.paneId,
          connection,
          () => this.atom.reportChanged(),
          report,
        ),
      };
    } catch (error) {
      this.drawn = { kind: "failed" };
      this.failureBox.set(asError(error));
    }
    this.atom.reportChanged();
  }
}

// Only a row the text is in has its cells read: every output re-reads the
// rows, and most rows hold no answer.
function positions(picture: Picture, text: string): Cell[] {
  const cells: Cell[] = [];
  for (const [row, line] of picture.rows.entries()) {
    let columns: readonly number[] | undefined;
    for (let i = line.indexOf(text); i !== -1; i = line.indexOf(text, i + 1)) {
      columns ??= picture.drawing.columns(row);
      cells.push({ row, column: columns[i] });
    }
  }
  return cells;
}

/**
 * One drawing of a pane: a stream of its picture and output into a headless
 * terminal. Its picture counts as drawn from a seed's parse until a capture
 * next fails: only a new seed is known to be whole.
 */
class Drawing {
  private readonly terminal: HeadlessTerminal;
  private readonly stream: PaneStream;
  private drawn = false;

  constructor(
    paneId: number,
    connection: TerminalConnection,
    changed: () => void,
    report: (failure: Error | undefined) => void,
  ) {
    const terminal = new Terminal({ scrollback: 0, allowProposedApi: true });
    try {
      countCellsAsTmux(terminal.unicode);
    } catch (error) {
      terminal.dispose();
      throw error;
    }
    terminal.onWriteParsed(changed);
    terminal.onResize(changed);
    this.terminal = terminal;
    // [LAW:one-source-of-truth] What failed is the stream's record of the
    //   failures it has not recovered from, read as it reports one and as it
    //   recovers from one.
    const outstanding = (): void => {
      const failure = this.stream.lastError;
      report(failure === null ? undefined : asError(failure.cause));
    };
    const sink: TerminalSink = {
      seed: (captured, trailing) => {
        terminal.write(captured, () => {
          this.drawn = true;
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
    this.stream.on("error", ({ phase }) => {
      if (phase === "seed") this.drawn = false;
      outstanding();
      changed();
    });
    this.stream.on("recovered", outstanding);
    try {
      this.stream.attach(sink);
    } catch (error) {
      this.stream.dispose();
      terminal.dispose();
      throw error;
    }
  }

  /** The screen's rows, or undefined while it is not drawn. */
  read(): Picture | undefined {
    return this.drawn
      ? { rows: readRows(this.terminal), drawing: this }
      : undefined;
  }

  /**
   * The cell of each UTF-16 code unit of `row`, as `indexOf` counts them.
   * Read in the derivation that read the rows: the terminal parses output
   * only between tasks, and each parse marks the rows changed.
   */
  columns(row: number): number[] {
    const line = screenLine(this.terminal, row);
    const cell = this.terminal.buffer.active.getNullCell();
    const at: number[] = [];
    for (let x = 0; x < line.length; x++) {
      line.getCell(x, cell);
      // The second cell of a wide character holds nothing of its own.
      if (cell.getWidth() === 0) continue;
      const units = (cell.getChars() || " ").length;
      for (let unit = 0; unit < units; unit++) at.push(x);
    }
    return at;
  }

  resized(): void {
    this.stream.resized();
  }

  dispose(): void {
    this.stream.dispose();
    this.terminal.dispose();
  }
}

// Each row's text as xterm reads it: a cell's characters, a space for an
// empty cell, and nothing for the second cell of a wide character.
function readRows(terminal: HeadlessTerminal): string[] {
  return Array.from({ length: terminal.rows }, (_, row) =>
    screenLine(terminal, row).translateToString(false),
  );
}

function screenLine(terminal: HeadlessTerminal, row: number): IBufferLine {
  const buffer = terminal.buffer.active;
  const line = buffer.getLine(buffer.baseY + row);
  if (line === undefined) {
    throw new Error(`screen row ${row} is missing from the terminal buffer`);
  }
  return line;
}

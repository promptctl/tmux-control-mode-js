// src/mobx/screen.ts
// A pane's screen as text: tmux's picture of it, drawn into a headless
// terminal that counts cells as tmux does, read only while observed.

import headless from "@xterm/headless";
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
  private readonly text: IComputedValue<Text | undefined>;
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
    this.text = computed(
      () => {
        if (!host.shows(paneId)) return undefined;
        this.atom.reportObserved();
        return this.drawn.kind === "drawing"
          ? this.drawn.drawing.read()
          : undefined;
      },
      { equals: compareStructural },
    );
  }

  get rows(): readonly string[] | undefined {
    return this.text.get()?.rows;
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
          const screen = this.text.get();
          return screen && positions(screen, text);
        },
        { equals: compareStructural },
      );
      onBecomeUnobserved(answer, () => this.found.delete(text));
      return answer;
    });
    // A read outside a derivation keeps nothing: only an observed answer
    // has anything to update.
    if (found !== undefined) return found.get();
    const screen = this.text.get();
    return screen && positions(screen, text);
  }

  /**
   * Draw over `connection` while observed, and stop once not. Called by the
   * model's reconcile, in an action.
   */
  reconcile(connection: TerminalConnection): void {
    if (this.observed && this.drawn.kind === "idle") this.start(connection);
    else if (!this.observed && this.drawn.kind !== "idle") this.stop();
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
    //   failures it has not recovered from, read as it reports one and as a
    //   seed draws, which clears the seed's own.
    const outstanding = (): void => {
      const failure = this.stream.lastError;
      report(failure === null ? undefined : asError(failure.cause));
    };
    const sink: TerminalSink = {
      seed: (captured, trailing) => {
        terminal.write(captured, () => {
          this.drawn = true;
          outstanding();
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
    try {
      this.stream.attach(sink);
    } catch (error) {
      this.stream.dispose();
      terminal.dispose();
      throw error;
    }
  }

  /** The screen as text, or undefined while it is not drawn. */
  read(): Text | undefined {
    return this.drawn ? readText(this.terminal) : undefined;
  }

  dispose(): void {
    this.stream.dispose();
    this.terminal.dispose();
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

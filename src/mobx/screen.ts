// src/mobx/screen.ts
// A pane's screen as text: tmux's picture of it, drawn into a headless
// terminal that counts cells as tmux does, read only while observed.

import headless, { type IBufferLine } from "@xterm/headless";
import {
  compareStructural,
  computed,
  createAtom,
  observable,
  onBecomeObserved,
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
import {
  cellResized,
  type PaneRect,
} from "../window-terminal/engine/window-model.js";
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

/** The screen's rows, and every place each text sought appears on them. */
// [LAW:one-source-of-truth] Read in one pass at one moment: a row's text
//   and the cells of what is found on it cannot come from two reads of the
//   terminal.
interface Picture {
  readonly rows: readonly string[];
  readonly found: ReadonlyMap<string, readonly Cell[]>;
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
  //   says whether to draw: `reconcile` alone starts it. It stops as the
  //   reconcile finds it unobserved, as its pane goes, or as the model closes.
  private observed = false;
  private drawn: Drawn = { kind: "idle" };
  // The pane's cell in the last layout of its window tmux sent, drawn or
  // not, so a drawing starts knowing it.
  private cell: PaneRect | undefined;
  private readonly failureBox = observable.box<Error | undefined>(undefined, {
    deep: false,
  });
  // The texts an observed answer looks for, which the picture finds as it
  // reads the rows.
  private readonly sought = observable.set<string>([], { deep: false });
  private readonly picture: IComputedValue<Picture | undefined>;
  private readonly answers = new Map<
    string,
    IComputedValue<readonly Cell[] | undefined>
  >();

  constructor(
    readonly paneId: number,
    private readonly host: ScreenHost,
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
    this.picture = computed(() => this.read(this.sought), {
      equals: compareStructural,
    });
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
    // MobX reports an answer observed before it first reads the picture, so
    // the picture already seeks its text.
    const answer = observedEntry(this.answers, text, () => {
      const made = computed(() => this.picture.get()?.found.get(text), {
        equals: compareStructural,
      });
      onBecomeObserved(made, () => runInAction(() => this.sought.add(text)));
      onBecomeUnobserved(made, () => {
        runInAction(() => this.sought.delete(text));
        this.answers.delete(text);
      });
      return made;
    });
    // A read MobX does not observe keeps nothing: it reads the screen once,
    // for its own text.
    return answer === undefined
      ? this.read([text])?.found.get(text)
      : answer.get();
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
   * tmux laid the pane's window out again, with the pane in `cell`. Called
   * by the model, in an action.
   */
  laidOut(cell: PaneRect): void {
    const was = this.cell;
    this.cell = cell;
    // [LAW:one-source-of-truth] The window engine's rule, `cellResized`. A
    //   screen that has heard no layout of its pane cannot tell whether
    //   this one moved it, so it takes the pane again.
    if (
      this.drawn.kind === "drawing" &&
      (was === undefined || cellResized(was, cell))
    ) {
      this.drawn.drawing.resized();
    }
  }

  /** Stop drawing. Called by the reconcile, and as the model closes. */
  stop(): void {
    if (this.drawn.kind === "drawing") this.drawn.drawing.dispose();
    this.drawn = { kind: "idle" };
    this.failureBox.set(undefined);
    this.atom.reportChanged();
  }

  private read(sought: Iterable<string>): Picture | undefined {
    if (!this.host.shows(this.paneId)) return undefined;
    this.atom.reportObserved();
    return this.drawn.kind === "drawing"
      ? this.drawn.drawing.read(sought)
      : undefined;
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

  /** The screen, seeking `sought`, or undefined while it is not drawn. */
  read(sought: Iterable<string>): Picture | undefined {
    return this.drawn ? readPicture(this.terminal, sought) : undefined;
  }

  /** The pane may have changed size: take its picture again. */
  resized(): void {
    this.stream.resized();
  }

  dispose(): void {
    this.stream.dispose();
    this.terminal.dispose();
  }
}

// Each row's text as xterm reads it, a cell's characters or a space for an
// empty one, and every place each text sought appears.
function readPicture(
  terminal: HeadlessTerminal,
  sought: Iterable<string>,
): Picture {
  const buffer = terminal.buffer.active;
  const lines: IBufferLine[] = [];
  for (let y = 0; y < terminal.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y);
    if (line === undefined) {
      throw new Error(`screen row ${y} is missing from the terminal buffer`);
    }
    lines.push(line);
  }
  const rows = lines.map((line) => line.translateToString(false));
  return {
    rows,
    found: new Map(
      Array.from(sought, (text) => [text, positions(lines, rows, text)]),
    ),
  };
}

// Every place `text` appears within a row: its row, and the cell its first
// code unit is in. Only a row it appears in has a cell worked out.
function positions(
  lines: readonly IBufferLine[],
  rows: readonly string[],
  text: string,
): Cell[] {
  const cells: Cell[] = [];
  for (const [row, line] of rows.entries()) {
    for (let i = line.indexOf(text); i !== -1; i = line.indexOf(text, i + 1)) {
      cells.push({ row, column: cellOf(lines[row], i) });
    }
  }
  return cells;
}

// The cell of the row's UTF-16 code unit `unit`: the last cell before which
// the row's text is no longer than `unit`. xterm steps over a wide
// character's second cell and reads an empty cell as a space, so that text
// never shrinks as the cell moves right.
// [LAW:one-source-of-truth] xterm's own reading of the row, the one `rows`
//   holds: no second rule maps cells to text.
function cellOf(line: IBufferLine, unit: number): number {
  let low = 0;
  let high = line.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (line.translateToString(false, 0, mid).length <= unit) low = mid;
    else high = mid - 1;
  }
  return low;
}

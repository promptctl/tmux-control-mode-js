// src/mobx/screen.ts
// A pane's screen as text: tmux's picture of it, drawn into a headless
// terminal that counts cells as tmux does, read only while observed.

import headless from "@xterm/headless";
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
import type { TmuxEventMap } from "../emitter.js";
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

import type { Cell } from "./placement.js";

// @xterm/headless is CommonJS: Node gives it to an ES module whole, as its
// default export.
const { Terminal } = headless;
type HeadlessTerminal = InstanceType<typeof Terminal>;

/** What a screen needs from the model that draws it. */
export interface ScreenHost {
  connectionFor(paneId: number): TerminalConnection | undefined;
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

// A failed start is retried only when the screen is observed again.
type Drawn =
  | { readonly kind: "idle" }
  | { readonly kind: "starting"; readonly connection: TerminalConnection }
  | {
      readonly kind: "drawing";
      readonly connection: TerminalConnection;
      readonly drawing: Drawing;
    }
  | { readonly kind: "failed"; readonly connection: TerminalConnection };

/** A screen the model draws while it is observed. */
export class PaneScreen implements Screen {
  private readonly atom: IAtom;
  // [LAW:single-enforcer] The atom is observed exactly while the screen is
  //   both observed and one the model can draw, so its observation alone
  //   says whether to draw: `reconcile` alone starts it. It stops as the
  //   reconcile finds it unobserved, as its pane goes, or as the model closes.
  private observed = false;
  private interrupted: TerminalConnection | undefined;
  private drawn: Drawn = { kind: "idle" };
  // The pane's cell in the last layout of its window tmux sent, drawn or
  // not, so a layout heard once a drawing starts tells whether it resized
  // the pane.
  private cell: PaneRect | undefined;
  private readonly failureBox = observable.box<Error | undefined>(undefined, {
    deep: false,
  });
  // [LAW:one-source-of-truth] The texts the picture seeks are the keys of
  //   `answers`, each an observed answer; `sought` reports each change to
  //   them.
  private readonly answers = new Map<
    string,
    IComputedValue<readonly Cell[] | undefined>
  >();
  private readonly sought: IAtom;
  private readonly picture: IComputedValue<Picture | undefined>;
  private readonly rowsValue: IComputedValue<readonly string[] | undefined>;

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
    this.sought = createAtom(`screen %${paneId} sought`);
    // [LAW:decomposition] A picture is one read of the terminal. Each value
    //   taken from it, the rows and each answer, keeps its own equality, so
    //   none re-runs for a change only to another.
    this.picture = computed(() => {
      this.sought.reportObserved();
      return this.read(this.answers.keys());
    });
    this.rowsValue = computed(() => this.picture.get()?.rows, {
      equals: compareStructural,
    });
  }

  get rows(): readonly string[] | undefined {
    return this.rowsValue.get();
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
    return (this.answers.get(text) ?? this.answer(text)).get();
  }

  lost(source: TerminalConnection): void {
    if (this.drawn.kind === "idle" || this.drawn.connection !== source) return;
    this.interrupted = source;
    this.stop();
    this.host.schedule();
  }

  /** A new source starts from a fresh capture. */
  reconcile(): void {
    const connection = this.observed
      ? this.host.connectionFor(this.paneId)
      : undefined;
    if (this.drawn.kind !== "idle" && this.drawn.connection !== connection)
      this.stop();
    if (connection && this.drawn.kind === "idle") this.start(connection);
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
    const previous = this.drawn;
    this.drawn = { kind: "idle" };
    if (previous.kind === "drawing") previous.drawing.dispose();
    runInAction(() => {
      this.failureBox.set(undefined);
      this.atom.reportChanged();
    });
  }

  // [LAW:single-enforcer] Only a tracked search contributes to the
  // next picture. An untracked lookup reads once without keeping a key.
  private answer(text: string): IComputedValue<readonly Cell[] | undefined> {
    const answer = computed<readonly Cell[] | undefined>(
      () =>
        (this.answers.has(text)
          ? this.picture.get()
          : this.read([text])
        )?.found.get(text),
      { equals: compareStructural },
    );
    onBecomeObserved(answer, () => {
      this.answers.set(text, answer);
      this.sought.reportChanged();
    });
    onBecomeUnobserved(answer, () => {
      this.answers.delete(text);
      this.sought.reportChanged();
    });
    return answer;
  }

  private read(sought: Iterable<string>): Picture | undefined {
    const connection = this.host.connectionFor(this.paneId);
    if (!connection) return undefined;
    this.atom.reportObserved();
    if (this.drawn.kind !== "idle" && this.drawn.connection !== connection)
      this.host.schedule();
    return this.drawn.kind === "drawing" && this.drawn.connection === connection
      ? this.drawn.drawing.read(sought)
      : undefined;
  }

  private start(connection: TerminalConnection): void {
    const report = (failure: Error | undefined): void =>
      runInAction(() => this.failureBox.set(failure));
    // [LAW:no-ambient-temporal-coupling] Attaching a sink can deliver
    //   a listing that removes this pane or a switch away and back.
    //   Only this start can claim its drawing or its failure.
    const starting: Drawn = { kind: "starting", connection };
    this.drawn = starting;
    let drawing: Drawing;
    // [LAW:no-silent-failure] A drawing that cannot start is this screen's
    //   failure, and the reconcile goes on to the rest.
    try {
      drawing = new Drawing(
        this.paneId,
        connection,
        () => this.atom.reportChanged(),
        report,
        this.interrupted === connection,
      );
    } catch (error) {
      if (this.drawn !== starting) return;
      this.drawn = { kind: "failed", connection };
      report(asError(error));
      this.atom.reportChanged();
      return;
    }
    if (this.drawn !== starting) return drawing.dispose();
    this.drawn = { kind: "drawing", connection, drawing };
    if (this.interrupted === connection) this.interrupted = undefined;
    this.atom.reportChanged();
  }
}

/**
 * One drawing of a pane: a stream of its picture and output into a headless
 * terminal. Its picture counts as drawn from a seed's parse until a capture
 * fails or output is interrupted. Only a new seed is known to be whole.
 */
// [LAW:no-ambient-temporal-coupling] Whether the picture is drawn moves in
//   the terminal's own write order: a seed's parse draws it, and a failed
//   capture undraws it once the terminal has parsed what came before, so a
//   seed parsed after a later capture failed never draws it.
class Drawing {
  private readonly terminal: HeadlessTerminal;
  private readonly stream: PaneStream;
  private readonly stopListening: () => void;
  private drawn = false;
  private disposed = false;

  constructor(
    paneId: number,
    connection: TerminalConnection,
    changed: () => void,
    report: (failure: Error | undefined) => void,
    resumed: boolean,
  ) {
    const terminal = new Terminal({ scrollback: 0, allowProposedApi: true });
    // [LAW:no-ambient-temporal-coupling] A pause can overtake a seed
    // already queued in xterm. Only a later seed may restore the screen.
    let generation = 0;
    let interruption: Error | undefined;
    let enabled = false;
    const continued = (event: TmuxEventMap["continue"]) => {
      if (event.paneId === paneId) enabled = true;
    };
    const interrupt = (error?: Error) =>
      runInAction(() => {
        generation++;
        // A helper pauses idle panes before enabling the one we chose.
        // Once enabled, even a pause during the first capture is a gap.
        if (!enabled && !error) return;
        this.drawn = false;
        interruption = error ?? new Error(`Output paused for pane %${paneId}`);
        report(interruption);
        changed();
      });
    const refused = ({ error }: TmuxEventMap["topology-error"]) => {
      if (error.paneId === paneId) interrupt(error);
    };
    connection.on("topology-error", refused);
    connection.on("continue", continued);
    this.stopListening = () => {
      connection.off("continue", continued);
      connection.off("topology-error", refused);
    };
    let stream: PaneStream;
    try {
      countCellsAsTmux(terminal.unicode);
      stream = new PaneStream({
        client: connection,
        paneId,
        historyLines: 0,
      });
    } catch (error) {
      this.stopListening();
      terminal.dispose();
      throw error;
    }
    terminal.onWriteParsed(changed);
    terminal.onResize(changed);
    this.terminal = terminal;
    this.stream = stream;
    stream.on("interrupted", (until) =>
      interrupt(
        until === "continue"
          ? undefined
          : new Error(`Output interrupted for pane %${paneId}`),
      ),
    );
    // [LAW:no-ambient-temporal-coupling] Publish a seed's picture and
    // failure together at its place in the terminal's write queue.
    const update = (drawn?: boolean) => {
      const failure = stream.lastError;
      const issued = generation;
      return () =>
        runInAction(() => {
          if (this.disposed || issued !== generation) return;
          if (drawn !== undefined) this.drawn = drawn;
          if (drawn) interruption = undefined;
          report(failure === null ? interruption : asError(failure.cause));
          changed();
        });
    };
    const sink: TerminalSink = {
      seed: (captured, trailing) => {
        enabled = true;
        terminal.write(captured, update(true));
        for (const chunk of trailing) terminal.write(chunk);
      },
      write: (data) => terminal.write(data),
      resize: (cols, rows) => terminal.resize(cols, rows),
      isVisible: () => true,
      dispose: () => terminal.dispose(),
    };
    stream.on("error", ({ phase }) => {
      terminal.write("", update(phase === "seed" ? false : undefined));
    });
    stream.on("recovered", (phase) => {
      if (phase !== "seed") terminal.write("", update());
    });
    try {
      if (resumed) stream.suspendCoverage();
      stream.attach(sink);
    } catch (error) {
      this.stopListening();
      stream.dispose();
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
    this.disposed = true;
    this.stopListening();
    this.stream.dispose();
    this.terminal.dispose();
  }
}

// Each row's text as xterm reads it, a cell's characters or a space for an
// empty one, and every place each text sought appears within a row: its
// row, and the cell its first code unit is in. Only a row something appears
// in has its cells worked out, once.
function readPicture(
  terminal: HeadlessTerminal,
  sought: Iterable<string>,
): Picture {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  const rows: string[] = [];
  const found = Array.from(sought, (text) => [text, [] as Cell[]] as const);
  for (let row = 0; row < terminal.rows; row++) {
    const line = buffer.getLine(buffer.baseY + row);
    if (line === undefined) {
      throw new Error(`screen row ${row} is missing from the terminal buffer`);
    }
    // [LAW:one-source-of-truth] Walk the row once, stepping by the cell's
    // width as xterm does. Save only the exceptions to one unit per cell.
    let shown = "";
    const spans: {
      start: number;
      end: number;
      column: number;
      width: number;
    }[] = [];
    for (let column = 0; column < line.length; ) {
      line.getCell(column, cell);
      const chars = cell.getChars() || " ";
      const width = cell.getWidth() || 1;
      if (found.length && (chars.length !== 1 || width !== 1)) {
        spans.push({
          start: shown.length,
          end: shown.length + chars.length,
          column,
          width,
        });
      }
      shown += chars;
      column += width;
    }
    rows.push(shown);
    for (const [text, cells] of found) {
      let next = 0;
      let offset = 0;
      for (
        let i = shown.indexOf(text);
        i !== -1;
        i = shown.indexOf(text, i + 1)
      ) {
        while (next < spans.length && spans[next].end <= i) {
          const span = spans[next++];
          offset = span.column + span.width - span.end;
        }
        const span = spans[next];
        cells.push({
          row,
          column: span && span.start <= i ? span.column : i + offset,
        });
      }
    }
  }
  return { rows, found: new Map(found) };
}

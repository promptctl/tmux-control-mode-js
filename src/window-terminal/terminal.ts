// src/window-terminal/terminal.ts
//
// The window terminal's composition, with the page's effects (cell
// measurement, frames, the clock) as ports, so tests drive it without a
// layout engine. `mountWindowTerminal` (index.ts) supplies the page's.
//
// The engine follows the window and runs a stream per pane; the renderer
// draws the panes and reports the box; on any change one frame solves the
// sizing (font, cell, claim), applies the plan, and hands the claim to the
// declarer — only while live, since a stale picture is no ground for
// resizing anyone's window.
//
// [LAW:single-enforcer] One scheduled frame per change, whatever changed
//   (state, box, settings, font metrics): the one path from facts to pixels
//   and to the size claim.
// [LAW:parse-dont-validate] Every option is parsed at the call that passed
//   it, mount or `update`; a bad value throws `RangeError` there and changes
//   nothing.

import { WindowEngine } from "./engine/window-engine.js";
import { cleanup, rollback } from "./cleanup.js";
import type { TerminalConnection } from "./engine/pane-stream.js";
import type {
  WindowTerminalError,
  WindowTerminalState,
} from "./engine/window-model.js";
import {
  terminalPane,
  terminalWindow,
  type PaneId,
  type WindowId,
} from "./ids.js";
import {
  DEFAULT_SIZING,
  parseHistory,
  parseSizing,
  type ResolvedSizing,
  type Sizing,
} from "./options.js";
import {
  givenOptions,
  parseXtermOptions,
  sameOption,
  type ParsedXterm,
  type XtermAddons,
  type XtermOptions,
} from "./render/xterm-options.js";
import { renderPlan } from "./render/render-plan.js";
import { WindowRenderer } from "./render/window-renderer.js";
import type { CellMeasure } from "./sizing/cell-metrics.js";
import { invoke, Listeners } from "../deliver.js";
import { DeliveryQueue } from "../delivery-queue.js";
import { ClientSizeDeclarer } from "./sizing/client-size.js";
import { solve, type Box } from "./sizing/solve.js";

export interface WindowTerminalOptions {
  /** `TmuxClient`, `WebSocketTmuxClient` or the Electron renderer client. */
  readonly connection: TerminalConnection;
  readonly window: WindowId | number;
  /**
   * Scrollback lines per pane, taken from tmux each time the pane is
   * captured (arrival, resize, `%continue`, reconnect). Default 2000.
   */
  readonly history?: number;
  /** Default `{ window: "box", font: 14 }`. */
  readonly sizing?: Sizing;
  /** xterm.js's options for every pane, less the ones the terminal owns. */
  readonly xterm?: XtermOptions;
  /** The addons every pane's xterm loads. Fixed at mount. */
  readonly addons?: XtermAddons;
}

export interface WindowTerminal {
  /**
   * Change the settings; a setting left out is unchanged. Identity
   * (connection, window, history) and the addons are fixed.
   */
  update(settings: {
    readonly sizing?: Sizing;
    readonly xterm?: XtermOptions;
  }): void;
  readonly state: WindowTerminalState;
  /** Calls `cb` with the current state now, then on every change. */
  onState(cb: (state: WindowTerminalState) => void): () => void;
  onError(cb: (error: WindowTerminalError) => void): () => void;
  /** Send this browser's keys to `pane`. Never moves tmux's active pane. */
  focus(pane: PaneId | number): void;
  dispose(): void;
}

/** What the composition takes from the page; a test passes its own. */
export interface WindowTerminalPorts {
  /** Called once the options have parsed; the terminal disposes what it returns. */
  readonly measure: () => CellMeasure;
  readonly frame: (cb: () => void) => () => void;
  readonly now: () => number;
}

export function createWindowTerminal(
  element: HTMLElement,
  options: WindowTerminalOptions,
  ports: WindowTerminalPorts,
): WindowTerminal {
  const { connection } = options;
  const windowId = terminalWindow(options.window);
  const history = parseHistory(options.history);
  let sizing: ResolvedSizing = parseSizing(options.sizing ?? DEFAULT_SIZING);
  let xterm: ParsedXterm = parseXtermOptions(options.xterm);
  const measure = ports.measure();
  let box: Box = { width: 0, height: 0 };
  let cancelFrame: (() => void) | null = null;
  let disposed = false;
  let observingErrors = true;

  const deliveries = new DeliveryQueue();
  const errorListeners = new Listeners<WindowTerminalError>();
  const deliverError = (
    error: WindowTerminalError,
    duringSizeCleanup = false,
  ): void => {
    for (const listener of errorListeners.snapshot()) {
      if (disposed && !duringSizeCleanup) return;
      invoke(listener, error);
    }
  };
  const reportErrors = (
    errors: readonly WindowTerminalError[],
    duringSizeCleanup = false,
  ): void => {
    if (errors.length === 0) return;
    deliveries.step(() => {
      for (const error of errors) {
        deliveries.post(
          () => deliverError(error, duringSizeCleanup),
          undefined,
        );
      }
    });
  };

  let renderer: WindowRenderer;
  try {
    renderer = new WindowRenderer(element, {
      history,
      xterm: xterm.given,
      addons: options.addons,
      font: sizing.font.max,
      onBox: (b) => {
        box = b;
        schedule();
      },
      onFocusPane: (pane) => engine.focus(pane),
      onRenderer: () => schedule(),
    });
  } catch (error) {
    disposed = true;
    rollback(error, stopFrame, () => measure.dispose());
  }
  const declarer = new ClientSizeDeclarer({
    connection,
    windowId,
    onError: (cause, retry) =>
      reportErrors(
        [
          {
            seam: "declare-size",
            windowId,
            cause,
            ...(retry === undefined ? {} : { retry }),
          },
        ],
        disposed,
      ),
  });
  const engine = new WindowEngine({
    connection,
    windowId,
    history,
    surfaces: renderer,
    now: ports.now,
    deliveries,
  });

  function stopFrame(): void {
    const cancel = cancelFrame;
    cancelFrame = null;
    cancel?.();
  }

  function schedule(): void {
    if (disposed || cancelFrame !== null) return;
    cancelFrame = ports.frame(() => {
      cancelFrame = null;
      // [LAW:single-enforcer] The frame is where drawing runs, so its failure
      //   reaches onError here, not the page's global handler.
      try {
        render();
      } catch (cause) {
        reportErrors([{ seam: "render", windowId, cause }]);
      }
    });
  }

  function render(): void {
    const state = engine.state;
    if (state.phase !== "live" && state.phase !== "stale") return;
    const cell = measure.cellAt(xterm.font, renderer.renderer);
    const solution = solve(sizing, box, cell, state.window.size);
    renderer.apply(renderPlan(state.window, solution));
    void declarer.apply(
      state.phase === "live" ? solution.claim : { kind: "hold" },
    );
  }

  // Engine reports are already inside the delivery of their associated state.
  const offEngineError = engine.onError((error) => deliverError(error));
  const offState = engine.onState(schedule);
  const offMetrics = measure.onChange(() => {
    renderer.remeasure();
    schedule();
  });

  return {
    update(settings) {
      // Both parsed before either applies: a bad value changes nothing.
      const nextSizing =
        settings.sizing === undefined ? sizing : parseSizing(settings.sizing);
      // The options in use are already parsed: a host passing an equal set
      // (an inline object, every render) costs no probe terminal.
      const nextXterm =
        settings.xterm === undefined ||
        sameOption(givenOptions(settings.xterm), xterm.given)
          ? xterm
          : parseXtermOptions(settings.xterm);
      if (disposed) return;
      sizing = nextSizing;
      xterm = nextXterm;
      // Each pane writes only the options that changed. Its failures reach
      // the host once every pane has the options: a listener that calls
      // `update` again starts from a whole window.
      const failures = renderer.setOptions(xterm.given);
      schedule();
      reportErrors(
        failures.map(({ pane, cause }) => ({
          seam: "render",
          windowId,
          paneId: pane,
          cause,
        })),
      );
    },
    get state() {
      return engine.state;
    },
    onState: (cb) => engine.onState(cb),
    onError: (cb) =>
      observingErrors ? errorListeners.add(cb) : () => undefined,
    focus(pane) {
      engine.focus(terminalPane(pane), (id) => {
        try {
          renderer.moveFocus(id);
        } catch (cause) {
          // This effect already runs inside the focus publication.
          deliverError({ seam: "render", windowId, paneId: id, cause });
        }
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup(
        stopFrame,
        offState,
        offEngineError,
        offMetrics,
        () => {
          // The error observers still own the outcome of size cleanup.
          void declarer.dispose().finally(() => {
            observingErrors = false;
            errorListeners.clear();
          });
        },
        () => engine.dispose(),
        () => renderer.dispose(),
        () => measure.dispose(),
      );
    },
  };
}

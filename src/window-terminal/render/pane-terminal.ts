import { invoke } from "../../deliver.js";
import { cleanup, rollback } from "../cleanup.js";
import { terminalInput } from "../engine/terminal-input.js";
import {
  preparePaneWatch,
  type PaneConnection,
  type PaneAvailability,
  type PaneWatch,
} from "../engine/prepare-pane-watch.js";
import type { PaneId } from "../ids.js";
import { FittedXtermSink } from "./fitted-xterm-sink.js";
import { parseXtermOptions, type XtermOptions } from "./xterm-options.js";

export interface PaneTerminalOptions {
  readonly connection: PaneConnection;
  readonly pane: PaneId | number;
  readonly history?: number;
  readonly onAvailability?: (state: PaneAvailability) => void;
  /** Maximum font size in pixels. The grid belongs to tmux. */
  readonly fontSize?: number;
  readonly xterm?: XtermOptions;
  /** Input stays local by default. Forwarding outside a live view reports onError. */
  readonly input?: "forward" | "read-only";
  readonly onError: (cause: unknown) => void;
}

export interface PaneTerminal {
  setFont(maxPixels: number): void;
  dispose(): void;
}

/** View a pane in the borrowed connection's attached session as soon as it is ready. */
export function mountPaneTerminal(
  element: HTMLElement,
  options: PaneTerminalOptions,
): PaneTerminal {
  const { connection } = options;
  const onError = (cause: unknown) => invoke(options.onError, cause);
  const pane = preparePaneWatch(connection, options.pane, options.history);
  const sink = new FittedXtermSink(
    {
      container: element,
      scrollback: pane.history,
      fontSize: options.fontSize,
      xterm: parseXtermOptions(options.xterm).given,
    },
    onError,
  );
  // [LAW:one-source-of-truth] Forwarding itself needs the watch's coverage,
  // even when the host does not display an availability indicator.
  const forward = options.input === "forward";
  let availability: PaneAvailability = "acquiring";
  let disposed = false;
  let watch: PaneWatch | undefined;
  let offInput: (() => void) | undefined;
  try {
    // [LAW:effects-at-boundaries] A viewer never sends keystrokes unless
    // the embedding application explicitly requests forwarding.
    if (forward) {
      offInput = sink.onInput(
        terminalInput(
          connection,
          pane.paneId,
          () => (!disposed && availability === "live" ? sink : undefined),
          onError,
        ),
      );
    }
    watch = pane.attach({
      onAvailability: forward
        ? (state) => {
            availability = state;
            options.onAvailability?.(state);
          }
        : options.onAvailability,
      sink,
      onError(cause, phase) {
        if (phase === "renderer") {
          try {
            dispose();
          } catch (error) {
            cause = new AggregateError([cause, error], "Pane terminal failed");
          }
        }
        onError(cause);
      },
    });
    if (disposed) watch.dispose();
  } catch (error) {
    rollback(error, dispose);
  }
  // [LAW:no-ambient-temporal-coupling] Input and display end together,
  // including when the renderer fails before the host unmounts.
  function dispose() {
    if (disposed) return;
    disposed = true;
    cleanup(
      () => offInput?.(),
      () => watch?.dispose(),
      () => sink.dispose(),
    );
  }
  return { setFont: (px) => sink.setFont(px), dispose };
}

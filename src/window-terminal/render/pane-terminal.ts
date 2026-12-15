import { deliver } from "../../deliver.js";
import { sendKeyBytes } from "../../browser.js";
import { watchPane, type PaneConnection } from "../engine/watch-pane.js";
import { paneNumber, terminalPane, type PaneId } from "../ids.js";
import { parseHistory } from "../options.js";
import { FittedXtermSink } from "./fitted-xterm-sink.js";
import { parseXtermOptions, type XtermOptions } from "./xterm-options.js";

export interface PaneTerminalOptions {
  readonly connection: PaneConnection;
  readonly pane: PaneId | number;
  readonly history?: number;
  /** Maximum font size in pixels. The grid belongs to tmux. */
  readonly fontSize?: number;
  readonly xterm?: XtermOptions;
  /** Input stays local by default. */
  readonly input?: "forward" | "read-only";
  readonly onError: (cause: unknown) => void;
}

export interface PaneTerminal {
  setFont(maxPixels: number): void;
  dispose(): void;
}

/** View a pane in a ready connection's attached session without selecting it. */
export function mountPaneTerminal(
  element: HTMLElement,
  options: PaneTerminalOptions,
): PaneTerminal {
  const { connection } = options;
  const onError = (cause: unknown) => deliver([options.onError], cause);
  const pane = terminalPane(options.pane);
  const history = parseHistory(options.history);
  if (connection.connectionState.status !== "ready")
    throw new Error("Mount a pane on a ready tmux connection");
  const sink = new FittedXtermSink(
    {
      container: element,
      scrollback: history,
      fontSize: options.fontSize,
      xterm: parseXtermOptions(options.xterm).given,
    },
    onError,
  );
  const id = paneNumber(pane);
  const watch = watchPane(connection, id, { sink, history, onError });
  // [LAW:effects-at-boundaries] A viewer never sends keystrokes unless
  // the embedding application explicitly requests forwarding.
  const offInput =
    options.input === "forward"
      ? sink.onInput((bytes) => {
          void sendKeyBytes(connection, id, bytes).catch(onError);
        })
      : undefined;
  let disposed = false;
  return {
    setFont: (px) => sink.setFont(px),
    dispose() {
      if (disposed) return;
      disposed = true;
      offInput?.();
      watch.dispose();
      sink.dispose();
    },
  };
}

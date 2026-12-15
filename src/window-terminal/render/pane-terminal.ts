import type { TmuxEventMap } from "../../browser.js";
import { PaneStream, type TerminalConnection } from "../engine/pane-stream.js";
import { layoutPanes } from "../engine/window-model.js";
import { paneNumber, parsePaneId, type PaneId } from "../ids.js";
import { parseHistory } from "../options.js";
import { FittedXtermSink } from "./fitted-xterm-sink.js";
import { parseXtermOptions, type XtermOptions } from "./xterm-options.js";

export interface PaneTerminalOptions {
  readonly connection: TerminalConnection;
  readonly pane: PaneId;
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
  const { connection, onError } = options;
  const pane = parsePaneId(options.pane);
  const history = parseHistory(options.history);
  if (connection.connectionState.status !== "ready")
    throw new Error("Mount a pane on a ready tmux connection");
  const sink = new FittedXtermSink({
    container: element,
    scrollback: history,
    fontSize: options.fontSize,
    xterm: parseXtermOptions(options.xterm).given,
  });
  // [LAW:no-ambient-temporal-coupling] A zoom immediately undone may
  // never change the sampled size. Invalidate on each matching layout.
  const stream = new PaneStream({
    client: connection,
    paneId: paneNumber(pane),
    historyLines: history,
  });
  const layout = (event: TmuxEventMap["layout-change"]) => {
    const view = layoutPanes(event);
    if (view.kind === "malformed") onError(new Error(view.reason));
    else if (view.panes.some((cell) => cell.id === pane)) stream.resized();
  };
  connection.on("layout-change", layout);
  stream.on("error", ({ cause }) => onError(cause));
  // [LAW:effects-at-boundaries] A viewer never sends keystrokes unless
  // the embedding application explicitly requests forwarding.
  const offInput =
    options.input === "forward"
      ? sink.onInput((bytes) => {
          void stream.sendKeyBytes(bytes).catch(onError);
        })
      : undefined;
  stream.attach(sink);
  return {
    setFont: (px) => sink.setFont(px),
    dispose() {
      if (stream.state === "disposed") return;
      connection.off("layout-change", layout);
      offInput?.();
      stream.dispose();
      sink.dispose();
    },
  };
}

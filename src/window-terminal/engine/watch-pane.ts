import { deliver } from "../../deliver.js";
import type { TmuxEventMap } from "../../browser.js";
import {
  PaneStream,
  type PaneConnection,
  type PaneSink,
} from "./pane-stream.js";
import { cellResized, layoutPanes, type PaneRect } from "./window-model.js";
import { paneIdOf } from "../ids.js";
import { parseHistory } from "../options.js";

export type { PaneConnection, PaneSink };
export interface PaneWatch {
  /** Stop delivery immediately. The caller owns the sink and connection. */
  dispose(): void;
}
export interface PaneWatchOptions {
  readonly sink: PaneSink;
  readonly history?: number;
  readonly onError: (cause: unknown) => void;
}

/** Follow a pane in the ready client's attached session.
 * Apply each resize, then the ANSI snapshot (including cursor), then its
 * trailing chunks, then subsequent writes. A new seed replaces the picture.
 */
export function watchPane(
  connection: PaneConnection,
  paneId: number,
  options: PaneWatchOptions,
): PaneWatch {
  const pane = paneIdOf(paneId);
  const history = parseHistory(options.history);
  if (connection.connectionState.status !== "ready")
    throw new Error("Watch a pane on a ready tmux connection");
  const { sink } = options;
  const onError = (cause: unknown) => deliver([options.onError], cause);
  // [LAW:no-ambient-temporal-coupling] A zoom immediately undone may
  // never change the sampled size. Compare the preview cell across successive layouts.
  const stream = new PaneStream({
    client: connection,
    paneId,
    historyLines: history,
  });
  let previous: PaneRect | undefined;
  const layout = (event: TmuxEventMap["layout-change"]) => {
    const view = layoutPanes(event);
    if (view.kind === "malformed") return onError(new Error(view.reason));
    const rect = view.panes.find((cell) => cell.id === pane)?.rect;
    if (!rect) return;
    const changed = !previous || cellResized(previous, rect);
    previous = rect;
    if (changed) stream.resized();
  };
  connection.on("layout-change", layout);
  stream.on("error", ({ cause }) => onError(cause));

  function dispose() {
    if (stream.state === "disposed") return;
    connection.off("layout-change", layout);
    stream.dispose(onError);
  }
  // [LAW:no-silent-failure] A failed renderer cannot apply the rest of
  // the update. Stop its own watch and report the error to its owner.
  function failed(cause: unknown) {
    dispose();
    onError(cause);
  }
  stream.attach({
    resize(cols, rows) {
      try {
        sink.resize(cols, rows);
      } catch (error) {
        failed(error);
      }
    },
    seed(bytes, trailing) {
      try {
        sink.seed(bytes, trailing);
      } catch (error) {
        failed(error);
      }
    },
    write(bytes) {
      try {
        sink.write(bytes);
      } catch (error) {
        failed(error);
      }
    },
    isVisible() {
      try {
        return sink.isVisible?.() ?? true;
      } catch (error) {
        failed(error);
        return false;
      }
    },
  });
  return { dispose };
}

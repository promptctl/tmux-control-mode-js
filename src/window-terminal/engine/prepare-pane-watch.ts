import { deliver } from "../../deliver.js";
import type { TmuxEventMap } from "../../browser.js";
import {
  PaneStream,
  type PaneStreamErrorPhase,
  type PaneConnection,
  type PaneSink,
} from "./pane-stream.js";
import { cellResized, layoutPanes, type PaneRect } from "./window-model.js";
import { terminalPane, paneNumber, type PaneId } from "../ids.js";
import { parseHistory } from "../options.js";

export type { PaneConnection, PaneSink };
// [LAW:composability] The consumer owns the renderer and connection.
export interface PaneWatch {
  /** Stop delivery immediately. The caller owns the sink and connection. */
  dispose(): void;
}
export type PaneWatchPhase =
  | PaneStreamErrorPhase
  | "layout"
  | "renderer"
  | "cleanup";
export interface PaneWatchOptions {
  /** Consume borrowed bytes or enqueue a copy synchronously, in delivery order. */
  readonly sink: PaneSink;
  readonly history?: number;
  /** A renderer failure stops this watch. Capture and subscription failures do not. */
  readonly onError: (cause: unknown, phase: PaneWatchPhase) => void;
}

// [LAW:single-enforcer] Mounts need the validated history before creating
// their renderer. Validate once, before either side acquires resources.
export function preparePaneWatch(
  connection: PaneConnection,
  target: PaneId | number,
  lines?: number,
) {
  const pane = terminalPane(target);
  const paneId = paneNumber(pane);
  const history = parseHistory(lines);
  if (connection.connectionState.status !== "ready")
    throw new Error("Watch a pane on a ready tmux connection");
  return { history, paneId, attach };

  function attach({
    sink,
    onError,
  }: Pick<PaneWatchOptions, "sink" | "onError">): PaneWatch {
    const report = (cause: unknown, phase: PaneWatchPhase) =>
      deliver([() => onError(cause, phase)], undefined);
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
      if (view.kind === "malformed")
        return report(new Error(view.reason), "layout");
      const rect = view.panes.find((cell) => cell.id === pane)?.rect;
      if (!rect) return;
      const changed = !previous || cellResized(previous, rect);
      previous = rect;
      if (changed) stream.resized();
    };
    connection.on("layout-change", layout);
    stream.on("error", ({ cause, phase }) => report(cause, phase));

    function dispose() {
      if (stream.state === "disposed") return;
      connection.off("layout-change", layout);
      stream.dispose((cause) => report(cause, "cleanup"));
    }
    // [LAW:no-silent-failure] A failed renderer cannot apply the rest of
    // the update. Stop its own watch and report the error to its owner.
    function failed(cause: unknown) {
      dispose();
      report(cause, "renderer");
    }
    const visible = sink.isVisible?.bind(sink);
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
      isVisible:
        visible &&
        (() => {
          try {
            return visible();
          } catch (error) {
            failed(error);
            return false;
          }
        }),
    });
    return { dispose };
  }
}

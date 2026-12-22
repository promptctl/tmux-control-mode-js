import { watchServer, paneLocations } from "../../server-tree.js";
import { deliver } from "../../deliver.js";
import type { TmuxEventMap } from "../../emitter.js";
import type { PaneLocation } from "../../commands/index.js";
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
export type PaneAvailability =
  | "acquiring"
  | "live"
  | "snapshot-only"
  | "gone"
  | "disconnected";
export interface PaneWatchOptions {
  readonly onAvailability?: (state: PaneAvailability) => void;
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
  selection?: {
    location: PaneLocation;
    covered: (state: "live" | "lost" | "switched") => void;
  },
) {
  const pane = terminalPane(target);
  const paneId = paneNumber(pane);
  const history = parseHistory(lines);
  if (connection.connectionState.status !== "ready")
    throw new Error("Watch a pane on a ready tmux connection");
  return { history, paneId, attach, track };

  function attach({
    sink,
    onError,
    onAvailability,
  }: Pick<PaneWatchOptions, "sink" | "onError" | "onAvailability">) {
    const report = (cause: unknown, phase: PaneWatchPhase) =>
      deliver([() => onError(cause, phase)], undefined);
    const stream = new PaneStream({
      client: connection,
      paneId,
      historyLines: history,
    });
    stream.on("error", ({ cause, phase }) => report(cause, phase));
    // [LAW:no-silent-failure] A failed renderer cannot apply the rest of
    // the update. Stop its own watch and report the error to its owner.
    function failed(cause: unknown) {
      watch.dispose();
      report(cause, "renderer");
    }
    const visible = sink.isVisible?.bind(sink);
    let coverage: "live" | "snapshot-only" | undefined;
    let last: PaneAvailability | undefined;
    function publish(state: PaneAvailability) {
      if (onAvailability && last !== state && stream.state !== "disposed") {
        last = state;
        deliver([onAvailability], state);
      }
    }
    const renderer: PaneSink = {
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
    };

    if (onAvailability) {
      stream.on("state-changed", (state) => {
        // [LAW:no-ambient-temporal-coupling] A capture already due for
        // replacement is drawn while still seeding. Only a settled stream
        // with a real picture can advertise coverage.
        if (stream.hasPicture && coverage) publish(coverage);
        if (state === "seeding" && coverage) publish("acquiring");
      });
    }
    const watch = track({
      report,
      onAvailability: onAvailability && publish,
      resized: () => stream.resized(),
      suspendView() {
        coverage = undefined;
        stream.suspendCoverage();
      },
      activate(next) {
        coverage = next;
        stream.attach(renderer, next === "snapshot-only");
      },
      stop: () => stream.dispose((cause) => report(cause, "cleanup")),
    });
    return watch;
  }

  // [LAW:single-enforcer] The same layout and membership evidence governs
  // a text sample and an ANSI terminal. Each owns its own picture.
  function track({
    report,
    onAvailability,
    resized,
    suspendView,
    activate,
    stop,
  }: {
    report: PaneWatchOptions["onError"];
    onAvailability:
      | ((state: Exclude<PaneAvailability, "live" | "snapshot-only">) => void)
      | undefined;
    resized(): void;
    suspendView(): void;
    activate(coverage: "live" | "snapshot-only"): void;
    stop(): void;
  }): PaneWatch {
    let disposed = false;
    let coverage: "live" | "snapshot-only" | undefined;
    let last: PaneAvailability | undefined;
    function publish(
      state: Exclude<PaneAvailability, "live" | "snapshot-only">,
    ) {
      last = state;
      onAvailability?.(state);
    }
    let previous: PaneRect | undefined;
    let windowId: number | undefined;
    const layout = (event: TmuxEventMap["layout-change"]) => {
      const view = layoutPanes(event);
      if (view.kind === "malformed")
        return report(new Error(view.reason), "layout");
      const rect = view.panes.find((cell) => cell.id === pane)?.rect;
      if (!rect) {
        leftWindow(event);
        return;
      }
      if (windowId !== undefined && windowId !== event.windowId) {
        switched();
        return;
      }
      const changed = !previous || cellResized(previous, rect);
      previous = rect;
      if (changed) resized();
    };
    connection.on("layout-change", layout);
    let observer: ReturnType<typeof watchServer> | undefined;
    function releaseObserver() {
      void observer?.dispose().catch((cause) => report(cause, "cleanup"));
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      connection.off("layout-change", layout);
      if (onAvailability) {
        connection.off("session-changed", switched);
        connection.off("window-close", leftWindow);
        connection.off("unlinked-window-close", leftWindow);
      }
      releaseObserver();
      stop();
    }
    function leftWindow(event: { windowId: number }) {
      if (event.windowId === windowId) switched();
    }
    // A session switch, unlink or pane move can be reversed before the next report.
    // Invalidate immediately even when both snapshots look identical.
    function switched(event?: TmuxEventMap["session-changed"]) {
      suspend(event ? "switched" : "lost");
      publish(
        selection && event && event.sessionId !== selection.location.sessionId
          ? "gone"
          : "acquiring",
      );
    }
    function suspend(reason: "switched" | "lost" = "lost") {
      windowId = undefined;
      coverage = undefined;
      suspendView();
      selection?.covered(reason);
    }
    if (onAvailability) {
      connection.on("session-changed", switched);
      connection.on("window-close", leftWindow);
      connection.on("unlinked-window-close", leftWindow);
      observer = watchServer(connection, (state) => {
        // A tree refresh alone (e.g. a rename) does not interrupt output.
        if (state.status === "loading") {
          if (!coverage && last !== "gone") publish("acquiring");
          return;
        }
        if (state.status === "current") {
          const locations = paneLocations(
            state,
            paneId,
            selection?.location.windowIndex,
          );
          windowId = locations[0]?.windowId;
          // [LAW:one-source-of-truth] Admit text and lines from the same
          // tree. Moving a pane can preserve both its ID and its session.
          if (
            selection &&
            (state.sessionId !== selection.location.sessionId ||
              !locations.some(
                (l) =>
                  l.sessionId === state.sessionId &&
                  l.windowId === selection.location.windowId,
              ))
          ) {
            suspend();
            publish("gone");
            return;
          }
          const next = locations.some((l) => l.sessionId === state.sessionId)
            ? "live"
            : locations.length
              ? "snapshot-only"
              : undefined;
          if (next ? next === coverage : last === "gone") return;
          suspendView();
          if (next && (coverage || last === "gone")) publish("acquiring");
          if (disposed) return;
          coverage = next;
          if (selection) selection.covered("live");
          if (next) activate(next);
          else publish("gone");
          return;
        }
        suspend();
        publish(state.status === "waiting" ? "disconnected" : "acquiring");
        if (state.status === "error") report(state.error, "seed");
        if (state.status === "waiting" && state.state.status === "closed")
          dispose();
      });
      // An acquiring listener can close the connection inside watchServer.
      if (disposed) releaseObserver();
    } else activate("live");
    return { dispose };
  }
}

import { watchTree, paneLinks } from "../../server-tree.js";
import { deliver } from "../../deliver.js";
import type { TmuxEventMap } from "../../emitter.js";
import type { ConnectionState } from "../../connection-state.js";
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
  | "connection"
  | "layout"
  | "renderer"
  | "cleanup";
// [LAW:types-are-the-program] Preserve the connection's own account of an
// interruption, including a bridge refusal before the first picture.
export type PaneUnavailable =
  | { readonly status: "acquiring" }
  | { readonly status: "gone" }
  | {
      readonly status: "disconnected";
      readonly connection: Exclude<ConnectionState, { status: "ready" }>;
    };
export type PaneAvailability =
  | "live"
  | "snapshot-only"
  | PaneUnavailable["status"];

// Keep the original refusal for adapters with typed errors. The native
// connection carries its diagnostic as text alongside the close reason.
export function connectionFailure(
  state: Exclude<ConnectionState, { status: "ready" }>,
) {
  if ("error" in state) return state.error;
  if ("reason" in state)
    return new Error(state.detail ?? state.reason, { cause: state });
  if (state.status === "reconnecting") return state.lastError;
}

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
      onAvailability:
        onAvailability &&
        ((state) => {
          publish(state.status);
          if (
            state.status === "disconnected" &&
            state.connection.status === "closed" &&
            state.connection.reason !== "disposed"
          )
            report(connectionFailure(state.connection), "connection");
        }),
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
    onAvailability: ((state: PaneUnavailable) => void) | undefined;
    resized(event: TmuxEventMap["layout-change"]): void;
    suspendView(): void;
    activate(coverage: "live" | "snapshot-only"): void;
    stop(): void;
  }): PaneWatch {
    let disposed = false;
    let coverage: "live" | "snapshot-only" | undefined;
    let last: PaneUnavailable["status"] | undefined;
    function publish(state: PaneUnavailable) {
      last = state.status;
      onAvailability?.(state);
    }
    let previous: PaneRect | undefined;
    const exactLink = selection?.location.windowIndex !== undefined;
    let membership:
      | { windowId: number; tiled: boolean; mayHaveOtherLocalLinks: boolean }
      | undefined;
    const layout = (event: TmuxEventMap["layout-change"]) => {
      const view = layoutPanes(event);
      if (view.kind === "malformed")
        return report(new Error(view.reason), "layout");
      const rect = view.panes.find((cell) => cell.id === pane)?.rect;
      if (!rect) {
        // tmux omits floating panes from both layouts. Only a pane that
        // occupied a tiled cell can disappear from the tiled layout.
        if (membership?.tiled) leftWindow(event);
        return;
      }
      if (membership && membership.windowId !== event.windowId) {
        switched();
        return;
      }
      if (membership) membership.tiled = true;
      const changed = !previous || cellResized(previous, rect);
      previous = rect;
      if (changed) resized(event);
    };
    connection.on("layout-change", layout);
    let observer: ReturnType<typeof watchTree> | undefined;
    function releaseObserver() {
      void observer?.dispose().catch((cause) => report(cause, "cleanup"));
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      connection.off("layout-change", layout);
      if (!onAvailability) connection.off("connection-state", transition);
      releaseObserver();
      stop();
    }
    function leftWindow(event: { windowId: number }) {
      if (event.windowId === membership?.windowId) switched();
    }
    // A session switch, lost local link or pane move can be reversed before
    // the next listing. Keep the interruption even if both listings agree.
    function switched(event?: TmuxEventMap["session-changed"]) {
      suspend(event ? "switched" : "lost");
      publish({
        status:
          selection && event && event.sessionId !== selection.location.sessionId
            ? "gone"
            : "acquiring",
      });
    }
    function suspend(reason: "switched" | "lost" = "lost") {
      membership = undefined;
      coverage = undefined;
      suspendView();
      selection?.covered(reason);
    }
    // [LAW:no-ambient-temporal-coupling] A borrowed bridge can still be
    // opening. Only a connection that reached ready can lose coverage.
    let started = connection.connectionState.status === "ready";
    function waiting(state: Exclude<ConnectionState, { status: "ready" }>) {
      if (
        !started &&
        (state.status === "connecting" || state.status === "reconnecting")
      ) {
        if (last !== "acquiring") publish({ status: "acquiring" });
        return;
      }
      suspend();
      publish({ status: "disconnected", connection: state });
      if (state.status === "closed") {
        dispose();
        if (!onAvailability) report(connectionFailure(state), "connection");
      }
    }
    // A byte-only renderer needs no server tree. PaneStream handles
    // reseeding across reconnects once the initial capture has started.
    function transition({ state }: TmuxEventMap["connection-state"]) {
      if (state.status === "ready") {
        if (coverage) return;
        started = true;
        coverage = "live";
        activate("live");
      } else if (!started || state.status === "closed") waiting(state);
    }
    if (onAvailability) {
      let failure: Error | undefined;
      observer = watchTree(connection, (state, change) => {
        if (state.status === "waiting") return waiting(state.state);
        started = true;
        if (change?.type === "session-changed") switched(change);
        if (
          membership &&
          change &&
          "windowId" in change &&
          change.windowId === membership.windowId
        ) {
          // [LAW:domain-language] tmux sends window-close when at least one
          // link remains local. Only a selected index can still be uncertain.
          if (
            change.type === "unlinked-window-close" ||
            (change.type === "window-close" &&
              membership.mayHaveOtherLocalLinks)
          )
            switched();
          else if (change.type === "window-add" && exactLink)
            membership.mayHaveOtherLocalLinks = true;
        }
        if (disposed) return;
        // New layout facts can follow a failed listing. Suspend coverage
        // once and keep it suspended until the selected link is verified.
        const error = "error" in state ? state.error : undefined;
        if (error) {
          if (failure === error) return;
          failure = error;
          suspend();
          publish({ status: "acquiring" });
          report(error, "seed");
          return;
        }
        failure = undefined;
        // A direct change during a refresh cannot verify a lost or new link.
        // Keep existing coverage unless the change itself interrupted it.
        if (state.status === "loading" || state.status === "refreshing") {
          if (!coverage && last !== "gone" && last !== "acquiring")
            publish({ status: "acquiring" });
          return;
        }
        if (state.status === "current") {
          const links = paneLinks(
            state,
            paneId,
            selection?.location.windowIndex,
          );
          const local = links.find(
            ({ session, window }) =>
              session.id === state.sessionId &&
              (!selection || window.id === selection.location.windowId),
          );
          // [LAW:one-source-of-truth] Admit text and lines from the same
          // tree. Moving a pane can preserve both its ID and its session.
          if (
            selection &&
            (state.sessionId !== selection.location.sessionId || !local)
          ) {
            suspend();
            publish({ status: "gone" });
            return;
          }
          const link = local ?? links[0];
          membership = link && {
            windowId: link.window.id,
            tiled: !!link.pane.tiled,
            mayHaveOtherLocalLinks:
              exactLink &&
              !!local?.session.windows.some(
                (w) => w !== local.window && w.id === local.window.id,
              ),
          };
          const next = local ? "live" : link ? "snapshot-only" : undefined;
          if (next ? next === coverage : last === "gone") return;
          suspendView();
          // A shared tree may replay current without a loading notification.
          // The new view still has to acquire its own picture.
          if (next && (coverage || last !== "acquiring"))
            publish({ status: "acquiring" });
          if (disposed) return;
          coverage = next;
          if (selection) selection.covered("live");
          if (next) activate(next);
          else publish({ status: "gone" });
          return;
        }
      });
      // An acquiring listener can close the connection inside watchTree.
      if (disposed) releaseObserver();
    } else {
      connection.on("connection-state", transition);
      transition({
        type: "connection-state",
        state: connection.connectionState,
      });
    }
    return { dispose };
  }
}

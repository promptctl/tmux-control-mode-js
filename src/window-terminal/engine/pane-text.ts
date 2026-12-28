import { paneScope } from "../../pane-output.js";
import { type PaneLocation } from "../../commands/index.js";
import { type TmuxEventMap } from "../../emitter.js";
import { type LineHandler, type LineSinkOptions } from "../../line-sink.js";
import {
  observePaneFlow,
  type PaneFlowSink,
  type OutputBlock,
} from "../../pane-output.js";
import { lineDecoder } from "../../line-sink.js";
import { resourceId } from "../../protocol/targets.js";
import {
  paneSelection,
  previewOpener,
  type PaneSelection,
  type PreviewTarget,
} from "../../pane-origin.js";
import type { PaneTarget } from "../../panes.js";
import { deliver } from "../../deliver.js";
import {
  connectionFailure,
  preparePaneWatch,
  type PaneUnavailable,
  type PaneConnection,
  type PaneWatch,
  type PaneWatchPhase,
} from "./prepare-pane-watch.js";
import { readPaneText } from "../../pane-screen.js";
import { watchReports } from "../../watch-format.js";
import { PANE_REPORT_FORMAT } from "./pane-stream.js";

type Coverage = "live" | "snapshot-only";

// [LAW:types-are-the-program] A previous picture is never today's rows.
export type PaneTextState =
  | { readonly status: Coverage; readonly rows: readonly string[] }
  | PaneUnavailable
  | {
      readonly status: "error";
      readonly phase: PaneWatchPhase;
      readonly cause: unknown;
    };

// [LAW:one-source-of-truth] Startup can fail with the same evidence
// an established preview would deliver to its listener.
type Failure = Extract<
  PaneTextState,
  { status: "gone" | "disconnected" | "error" }
>;
export class PanePreviewError extends Error {
  constructor(readonly state: Failure) {
    const cause =
      state.status === "error"
        ? state.cause
        : state.status === "disconnected"
          ? connectionFailure(state.connection)
          : undefined;
    const message =
      state.status === "error"
        ? "Pane preview failed during " + state.phase
        : "Selected pane location is " + state.status;
    super(cause instanceof Error ? message + ": " + cause.message : message, {
      cause,
    });
    this.name = "PanePreviewError";
  }
}

/** Follow physical rows as soon as the borrowed connection is ready. Dispose to stop. */
export function watchPaneText(
  connection: PaneConnection,
  paneId: number,
  listener: (state: PaneTextState) => void,
): PaneWatch {
  return observe(connection, paneId, listener);
}

function observe(
  connection: PaneConnection,
  paneId: number,
  listener: (state: PaneTextState) => void,
  selection?: Parameters<typeof preparePaneWatch>[3],
): PaneWatch {
  const pane = preparePaneWatch(connection, paneId, 0, selection);
  interface Interval {
    status: Coverage;
    text?: string;
  }
  let interval: Interval | undefined;
  let reading = false;
  let pending = false;
  const publish = (state: PaneTextState) => deliver([listener], state);

  // [LAW:one-source-of-truth] tmux holds the physical rows even when a
  // control sequence spans a capture. Bytes invalidate a sample, never
  // reconstruct it. Keep at most one read and one pending refresh.
  async function sample() {
    if (!interval) return;
    pending = true;
    if (reading) return;
    reading = true;
    while (pending && interval) {
      pending = false;
      const current: Interval = interval;
      try {
        const text = await readPaneText(connection, paneId, {
          joinWrapped: false,
        });
        if (current !== interval || current.text === text) continue;
        current.text = text;
        publish({ status: current.status, rows: text.split("\n") });
      } catch (cause) {
        if (current !== interval) continue;
        current.text = undefined;
        publish({ status: "error", phase: "seed", cause });
      }
    }
    reading = false;
  }

  // [LAW:decomposition] Only live coverage requires a stream. A remote
  // snapshot is readable even while output on this client is disabled.
  let coverage: Coverage | undefined;
  let block: () => OutputBlock = () => undefined;
  let waiting = false;
  function refresh() {
    if (!coverage || (coverage === "live" && (waiting || block()))) return;
    interval ??= { status: coverage };
    void sample();
  }
  function resume(event: { paneId?: number }) {
    if (event.paneId !== undefined && event.paneId !== paneId) return;
    waiting = false;
    if (coverage === "live") refresh();
  }
  const sink: PaneFlowSink = {
    [observePaneFlow](read) {
      block = read;
    },
    write: resume,
    gap() {
      waiting = true;
      if (interval?.status !== "live") return;
      interval = undefined;
      publish({ status: "acquiring" });
    },
    end() {
      /* The membership watch owns teardown. */
    },
  };
  function refused({ error }: TmuxEventMap["topology-error"]) {
    if (error.paneId === paneId)
      publish({ status: "error", phase: "subscribe", cause: error });
  }
  // Attaching can trigger a synchronous continue. Register its listener
  // first and start the subscriptions only once the sink has a disposer.
  connection.on("topology-error", refused);
  let detach: () => void;
  try {
    detach = connection.attachBytesSink(sink, { scope: paneScope(paneId) });
  } catch (error) {
    connection.off("topology-error", refused);
    throw error;
  }
  // [LAW:one-source-of-truth] A silent respawn clears the grid and
  // border status changes the rows inside the same layout cell. tmux
  // reports both even when the byte stream is quiet.
  const reports = watchReports(
    connection,
    "%" + paneId,
    PANE_REPORT_FORMAT,
    (state) => {
      if (state.status === "value" && state.report.paneId === paneId) refresh();
      if (state.status === "error")
        publish({ status: "error", phase: "subscribe", cause: state.cause });
    },
  );
  connection.on("continue", resume);
  connection.on("output-enabled", resume);
  return pane.track({
    activate(status) {
      coverage = status;
      refresh();
    },
    suspendView() {
      coverage = undefined;
      interval = undefined;
      waiting = false;
    },
    resized: refresh,
    onAvailability: publish,
    report(cause, phase) {
      publish({ status: "error", phase, cause });
    },
    stop() {
      interval = undefined;
      coverage = undefined;
      connection.off("continue", resume);
      connection.off("output-enabled", resume);
      connection.off("topology-error", refused);
      void reports
        .dispose()
        .catch((cause) =>
          publish({ status: "error", phase: "cleanup", cause }),
        );
      detach();
    },
  });
}

export type { PreviewTarget };

type Source =
  | { readonly connection: PaneConnection; readonly open?: never }
  | {
      readonly connection?: never;
      readonly open: (
        target: PreviewTarget,
      ) => Promise<PaneConnection & { close(): void | Promise<void> }>;
    };

export type FollowPaneOptions = Source & Handlers;
type Handlers = {
  readonly onText: (state: PaneTextState) => void;
} & (
  | {
      readonly onLine?: never;
      readonly onGap?: never;
      readonly completeOnly?: never;
    }
  | ({ readonly onLine: LineHandler } & Pick<
      LineSinkOptions,
      "onGap" | "completeOnly"
    >)
);

function transcript(
  connection: PaneConnection,
  paneId: number,
  options: Handlers,
) {
  if (!options.onLine) return;
  // This reader's history is tied to one verified interval.
  // An unrelated pane reader on this client keeps its prefix.
  // A callback may close the watch in the middle of a multi-line chunk.
  const onLine = options.onLine;
  let active = true;
  const decoder = lineDecoder((line) => {
    if (active) onLine(line);
  }, options);
  const detach = connection.attachBytesSink(decoder, {
    scope: paneScope(paneId),
  });
  function stop() {
    active = false;
    detach();
  }
  return {
    stop,
    interrupt() {
      deliver([decoder.gap], paneId);
      stop();
    },
  };
}

/**
 * Follow one location until it goes away or this connection ends.
 * A watcher selection opens its own verified preview. Plain IDs require
 * an explicit borrowed connection or a dedicated opener.
 */
export function followPane(
  pane: PaneTarget,
  listener: (state: PaneTextState) => void,
): Promise<PaneWatch>;
export function followPane(
  location: PaneTarget | PaneSelection,
  options: Handlers & { open?: never; connection?: never },
): Promise<PaneWatch>;
export function followPane(
  location: PaneLocation,
  options: FollowPaneOptions,
): Promise<PaneWatch>;
export async function followPane(
  selected: PaneLocation | PaneTarget,
  receive: (Handlers & Partial<Source>) | ((state: PaneTextState) => void),
): Promise<PaneWatch> {
  const options = typeof receive === "function" ? { onText: receive } : receive;
  const location = "sessionId" in selected ? selected : paneSelection(selected);
  const opener = previewOpener(location);
  if (opener && (options.open || options.connection))
    throw new TypeError(
      "An issued selection already specifies the preview connection",
    );
  const { sessionId, windowId, paneId } = location;
  resourceId("session", sessionId);
  resourceId("window", windowId);
  resourceId("pane", paneId);
  let connection: PaneConnection;
  let release: (() => Promise<void>) | undefined;
  if (options.open && options.connection)
    throw new TypeError("Choose either open or connection");
  if (options.connection) connection = options.connection;
  else {
    const open = options.open ?? opener;
    if (!open)
      throw new TypeError("A plain pane location requires open or connection");
    try {
      const owned = await open.call(options, {
        targetSession: sessionId,
        onSessionEnd: "server-default",
      });
      connection = owned;
      release = async () => owned.close();
    } catch (cause) {
      throw new PanePreviewError({
        status: "error",
        phase: "connection",
        cause,
      });
    }
  }
  let view: PaneWatch | undefined;
  let log: ReturnType<typeof transcript>;
  let disposed = false;
  let closed: Promise<void> | undefined;
  let started = false;
  const report = (state: PaneTextState) => deliver([options.onText], state);
  function dispose() {
    if (disposed) return;
    disposed = true;
    view?.dispose();
    log?.stop();
    closed = release?.().catch((cause) =>
      report({ status: "error", phase: "cleanup", cause }),
    );
  }

  // [LAW:no-ambient-temporal-coupling] A link can disappear between a
  // lookup and an attach. The watch's own tree verifies the first location
  // and every subsequent one, before admitting either kind of output.
  try {
    return await new Promise<PaneWatch>((resolve, reject) => {
      function receive(state: PaneTextState) {
        if (disposed) {
          if (!release && state.status === "error" && state.phase === "cleanup")
            report(state);
          return;
        }
        if (
          state.status === "gone" ||
          state.status === "disconnected" ||
          (state.status === "error" && (!started || state.phase === "renderer"))
        ) {
          dispose();
          if (!started) {
            reject(new PanePreviewError(state));
            return;
          }
        }
        report(state);
      }
      view = observe(connection, paneId, receive, {
        location: {
          sessionId,
          windowId,
          paneId,
          windowIndex: location.windowIndex,
        },
        covered(state) {
          if (disposed) return;
          if (state !== "live") {
            const previous = log;
            log = undefined;
            // A switch already passed through the ordered byte stream.
            // Losing this particular link is local to this reader.
            if (state === "switched") previous?.stop();
            else previous?.interrupt();
            return;
          }
          try {
            log = transcript(connection, paneId, options);
            started = true;
            resolve({ dispose });
          } catch (cause) {
            receive({ status: "error", phase: "renderer", cause });
          }
        },
      });
      if (disposed) view.dispose();
    });
  } catch (cause) {
    dispose();
    await closed;
    throw cause instanceof PanePreviewError
      ? cause
      : new PanePreviewError({ status: "error", phase: "subscribe", cause });
  }
}

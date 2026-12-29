import { paneScope } from "../../pane-output.js";
import { type PaneLocation } from "../../commands/index.js";
import { type TmuxEventMap } from "../../emitter.js";
import {
  attachLineReader,
  type LineHandler,
  type LineSinkOptions,
} from "../../line-sink.js";
import {
  observePaneFlow,
  type PaneFlowSink,
  type OutputBlock,
} from "../../pane-output.js";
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
  const publish = (state: PaneTextState) => deliver([listener], state);
  const reader = retainPaneSampler(connection, paneId, publish);
  return pane.track({
    activate: reader.activate,
    suspendView: reader.suspend,
    resized: reader.resized,
    onAvailability(state) {
      publish(state);
      if (state.status === "acquiring") reader.reportSubscription();
    },
    report(cause, phase) {
      publish({ status: "error", phase, cause });
    },
    stop: reader.dispose,
  });
}

type TextListener = (state: PaneTextState) => void;
type ReportFailure = Extract<PaneTextState, { status: "error" }>;
interface Picture {
  readonly text: string;
  readonly state: Extract<PaneTextState, { status: Coverage }>;
}
interface SampleInterval {
  readonly status: Coverage;
  latest?: { readonly capture: number; readonly picture?: Picture };
}
interface Reader {
  readonly publish: TextListener;
  firstCapture: number;
  reportedSubscription?: ReportFailure;
  interval?: {
    readonly status: Coverage;
    picture?: Picture;
  };
}

// [LAW:no-shared-mutable-globals] Each connection and pane pair has a
// sampler only while at least one view owns a reader.
const paneSamplers = new WeakMap<
  PaneConnection,
  Map<number, ReturnType<typeof paneSampler>>
>();

function retainPaneSampler(
  connection: PaneConnection,
  paneId: number,
  publish: TextListener,
) {
  let panes = paneSamplers.get(connection);
  if (!panes) paneSamplers.set(connection, (panes = new Map()));
  const current = panes.get(paneId);
  if (current) return current.add(publish);
  const sampler = paneSampler(connection, paneId, () => {
    if (panes.get(paneId) === sampler) panes.delete(paneId);
  });
  panes.set(paneId, sampler);
  return sampler.add(publish);
}

function paneSampler(
  connection: PaneConnection,
  paneId: number,
  evict: () => void,
) {
  const readers = new Set<Reader>();
  let stop: ((publish: TextListener) => void) | undefined;
  let coverage: Coverage | undefined;
  let interval: SampleInterval | undefined;
  let reading: SampleInterval | undefined;
  let pending = false;
  let capture = 0;
  let block: () => OutputBlock = () => undefined;
  let waiting = false;
  let subscriptionFailure: ReportFailure | undefined;
  const layouts = new WeakSet<TmuxEventMap["layout-change"]>();

  function broadcast(state: PaneTextState) {
    for (const reader of [...readers])
      if (readers.has(reader)) reader.publish(state);
  }

  function show(
    view: NonNullable<Reader["interval"]>,
    reader: Reader,
    picture: Picture,
  ) {
    if (view.picture === picture) return;
    view.picture = picture;
    reader.publish(picture.state);
  }

  // [LAW:one-source-of-truth] tmux holds the physical rows even when a
  // control sequence spans a capture. Bytes invalidate a sample. Keep
  // at most one read and one pending refresh per pane on this connection.
  async function sample() {
    pending = true;
    if (reading) return;
    while (pending && interval) {
      const current: SampleInterval = interval;
      reading = current;
      pending = false;
      const serial = ++capture;
      let text: string;
      try {
        text = await readPaneText(connection, paneId, { joinWrapped: false });
      } catch (cause) {
        if (interval !== current) continue;
        current.latest = { capture: serial };
        for (const reader of [...readers]) {
          const view = reader.interval;
          if (interval !== current) break;
          if (view?.status !== current.status || serial < reader.firstCapture)
            continue;
          view.picture = undefined;
          reader.publish({ status: "error", phase: "seed", cause });
        }
        continue;
      }
      if (interval !== current) continue;
      const previous = current.latest?.picture;
      const picture =
        previous?.text === text
          ? previous
          : {
              text,
              state: Object.freeze({
                status: current.status,
                rows: Object.freeze(text.split("\n")),
              }),
            };
      current.latest = { capture: serial, picture };
      for (const reader of [...readers]) {
        const view = reader.interval;
        if (interval !== current) break;
        if (view?.status === current.status && serial >= reader.firstCapture)
          show(view, reader, picture);
      }
    }
    reading = undefined;
  }

  function canRead() {
    return (
      coverage === "snapshot-only" ||
      (coverage === "live" && !waiting && !block())
    );
  }
  function refresh() {
    if (!stop || subscriptionFailure || !coverage || !canRead()) return;
    interval ??= { status: coverage };
    void sample();
  }

  function selectCoverage(next: Coverage | undefined) {
    if (coverage === next) return;
    coverage = next;
    interval = undefined;
    if (!next) waiting = false;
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
      // A gap can retire an active capture. A reader still verifying
      // membership uses the current stream's block when it is admitted.
      if (interval?.status !== "live") return;
      waiting = true;
      interval = undefined;
      const affected = [...readers].map((reader) => ({
        reader,
        view: reader.interval,
      }));
      for (const { reader, view } of affected) {
        if (view?.status === "live" && reader.interval === view) {
          view.picture = undefined;
          reader.publish({ status: "acquiring" });
        }
      }
    },
    end() {
      /* The reader leases own teardown. */
    },
  };

  function refused({ error }: TmuxEventMap["topology-error"]) {
    if (error.kind === "flow" && error.paneId === paneId)
      broadcast({ status: "error", phase: "subscribe", cause: error });
  }
  function reportSubscription(reader: Reader) {
    if (
      !subscriptionFailure ||
      reader.reportedSubscription === subscriptionFailure
    )
      return;
    reader.reportedSubscription = subscriptionFailure;
    reader.publish(subscriptionFailure);
  }

  function start() {
    // Attaching can trigger a synchronous continue. Install its error
    // listener first and keep attachment refusal visible to the opening view.
    connection.on("topology-error", refused);
    let detach: () => void;
    try {
      detach = connection.attachBytesSink(sink, { scope: paneScope(paneId) });
    } catch (error) {
      connection.off("topology-error", refused);
      throw error;
    }
    // [LAW:one-source-of-truth] A silent respawn clears the grid and border
    // status changes rows in the same layout cell, even without output.
    const reports = watchReports(
      connection,
      "%" + paneId,
      PANE_REPORT_FORMAT,
      (state) => {
        if (state.status === "error") {
          interval = undefined;
          subscriptionFailure = {
            status: "error",
            phase: "subscribe",
            cause: state.cause,
          };
          for (const reader of [...readers])
            if (readers.has(reader)) reportSubscription(reader);
          return;
        }
        subscriptionFailure = undefined;
        if (state.status === "value" && state.report.paneId === paneId)
          refresh();
      },
    );
    connection.on("continue", resume);
    connection.on("output-enabled", resume);
    return (publish: TextListener) => {
      connection.off("continue", resume);
      connection.off("output-enabled", resume);
      connection.off("topology-error", refused);
      const fail = (cause: unknown) =>
        publish({ status: "error", phase: "cleanup", cause });
      void reports.dispose().catch(fail);
      try {
        detach();
      } catch (cause) {
        fail(cause);
      }
    };
  }

  return {
    add(publish: TextListener) {
      const reader: Reader = { publish, firstCapture: 0 };
      readers.add(reader);
      if (readers.size === 1) {
        try {
          stop = start();
        } catch (cause) {
          readers.delete(reader);
          evict();
          broadcast({ status: "error", phase: "subscribe", cause });
          throw cause;
        }
        refresh();
      }

      function suspend() {
        const previous = reader.interval;
        reader.interval = undefined;
        if (!previous) return;
        reader.firstCapture = capture + 1;
        if (previous.status !== coverage) return;
        for (const peer of readers)
          if (peer.interval?.status === coverage) return;
        const remaining = [...readers].find((peer) => peer.interval)?.interval;
        selectCoverage(remaining?.status);
        refresh();
      }

      return {
        reportSubscription: () => reportSubscription(reader),
        activate(status: Coverage) {
          // [LAW:no-ambient-temporal-coupling] Only a sample submitted
          // after this reader's last loss of coverage may admit it again.
          const view = { status };
          reader.interval = view;
          selectCoverage(status);
          const current = interval;
          if (current && canRead()) {
            // A cached picture predates any capture started or queued
            // since it settled. Join that work without scheduling more.
            const requireCurrent = () => {
              reader.firstCapture = Math.max(
                reader.firstCapture,
                pending ? capture + 1 : capture,
              );
            };
            requireCurrent();
            if (
              status === "live" &&
              current.latest?.picture &&
              current.latest.capture >= reader.firstCapture
            ) {
              // Preserve the async first picture for late readers too.
              void Promise.resolve().then(() => {
                if (reader.interval !== view || interval !== current) return;
                requireCurrent();
                const latest = current.latest;
                if (latest?.picture && latest.capture >= reader.firstCapture)
                  show(view, reader, latest.picture);
              });
              return;
            }
            if (
              pending ||
              (reading === current &&
                current.latest?.capture !== capture &&
                capture >= reader.firstCapture)
            )
              return;
          }
          refresh();
        },
        resized(event: TmuxEventMap["layout-change"]) {
          // Trackers verify their own membership but see the same report.
          if (!reader.interval || layouts.has(event)) return;
          layouts.add(event);
          refresh();
        },
        suspend,
        dispose() {
          if (!readers.delete(reader)) return;
          suspend();
          if (readers.size) return;
          evict();
          stop?.(publish);
        },
      };
    },
  };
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
    }
  | ({ readonly onLine: LineHandler } & Pick<LineSinkOptions, "onGap">)
);

function transcript(
  connection: PaneConnection,
  paneId: number,
  options: Handlers,
) {
  if (!options.onLine) return;
  // This reader's history is tied to one verified interval.
  // An unrelated pane reader on this client keeps its prefix.
  const reader = attachLineReader(connection, options.onLine, {
    scope: paneScope(paneId),
    onGap: options.onGap,
  });
  return {
    stop: reader.stop,
    interrupt() {
      deliver([reader.gap], paneId);
      reader.stop();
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
    const open: FollowPaneOptions["open"] = options.open ?? opener;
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

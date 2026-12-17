import {
  paneScope,
  type PaneLocation,
  type LineHandler,
  type LineSinkOptions,
} from "../browser.js";
import { lineDecoder } from "../line-sink.js";
import { resourceId } from "../protocol/targets.js";
import { deliver } from "../deliver.js";
import {
  preparePaneWatch,
  type PaneAvailability,
  type PaneConnection,
  type PaneWatch,
  type PaneWatchPhase,
} from "../window-terminal/engine/prepare-pane-watch.js";
import { createScreen, readPicture } from "./screen.js";

type Coverage = "live" | "snapshot-only";

// [LAW:types-are-the-program] A previous picture is never today's rows.
export type PaneTextState =
  | { readonly status: Coverage; readonly rows: readonly string[] }
  | { readonly status: Exclude<PaneAvailability, Coverage> }
  | {
      readonly status: "error";
      readonly phase: PaneWatchPhase;
      readonly cause: unknown;
    };

interface Frame {
  readonly size?: { cols: number; rows: number };
  readonly chunks: Uint8Array[];
}

/** Follow physical rows over a ready, borrowed connection. Dispose to stop. */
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
  const terminal = createScreen();
  let coverage: Coverage | undefined;
  let disposed = false;
  let size: Frame["size"];
  let capturedAlternate = false;
  const pending: Frame[] = [];
  let writing = false;
  const publish = (state: PaneTextState) => deliver([listener], state);

  // [LAW:no-ambient-temporal-coupling] Resize is synchronous, parsing is
  // queued. Finish each batch at its original size. Only the last batch
  // can describe the current pane, including all bytes behind its seed.
  function draw() {
    if (writing || disposed) return;
    const frame = pending.shift();
    try {
      if (!frame) {
        if (!coverage) return;
        // An alternate capture contains no main buffer. On exit, wait for
        // tmux instead of showing whatever main held before the capture.
        if (capturedAlternate && terminal.buffer.active.type === "normal") {
          watch.refresh();
          return;
        }
        publish({ status: coverage, rows: readPicture(terminal).rows });
        return;
      }
      writing = true;
      if (frame.size) terminal.resize(frame.size.cols, frame.size.rows);
      frame.chunks.forEach((chunk, i) => {
        terminal.write(chunk, () => {
          if (disposed) return;
          if (frame.size && i === 0)
            capturedAlternate = terminal.buffer.active.type === "alternate";
          if (i === frame.chunks.length - 1) {
            writing = false;
            draw();
          }
        });
      });
    } catch (cause) {
      dispose();
      publish({ status: "error", phase: "renderer", cause });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    pending.length = 0;
    watch.dispose();
    terminal.dispose();
  }

  function attach() {
    return pane.attach({
      sink: {
        resize(cols, rows) {
          size = { cols, rows };
        },
        seed(captured, trailing) {
          pending.push({
            size,
            chunks: [captured, ...trailing].map(
              (chunk) => new Uint8Array(chunk),
            ),
          });
          draw();
        },
        write(bytes) {
          const chunk = new Uint8Array(bytes);
          const last = pending.at(-1);
          if (last) last.chunks.push(chunk);
          else pending.push({ chunks: [chunk] });
          draw();
        },
      },
      onAvailability(status) {
        if (status === "live" || status === "snapshot-only") {
          coverage = status;
        } else {
          coverage = undefined;
          publish({ status });
        }
      },
      onError(cause, phase) {
        if (phase === "seed") coverage = undefined;
        if (phase === "renderer") dispose();
        publish({ status: "error", phase, cause });
      },
    });
  }
  let watch: ReturnType<typeof attach>;
  try {
    watch = attach();
  } catch (cause) {
    terminal.dispose();
    throw cause;
  }
  return { dispose };
}

type Source =
  | { readonly connection: PaneConnection }
  | {
      readonly open: (target: {
        targetSession: number;
        onSessionEnd: "server-default";
      }) => Promise<PaneConnection & { close(): void | Promise<void> }>;
    };

export type FollowPaneOptions = Source & {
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
  options: FollowPaneOptions,
) {
  if (!options.onLine) return;
  // This reader's history is tied to one verified interval.
  // An unrelated pane reader on this client keeps its prefix.
  const decoder = lineDecoder(options.onLine, options);
  const stop = connection.attachBytesSink(decoder, {
    scope: paneScope(paneId),
  });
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
 * Supply a borrowed connection or open a dedicated one owned by the follow.
 */
export async function followPane(
  location: PaneLocation,
  options: FollowPaneOptions,
): Promise<PaneWatch> {
  const { sessionId, windowId, paneId } = location;
  resourceId("session", sessionId);
  resourceId("window", windowId);
  resourceId("pane", paneId);
  let connection: PaneConnection;
  let release: (() => Promise<void>) | undefined;
  if ("open" in options) {
    const owned = await options.open({
      targetSession: sessionId,
      onSessionEnd: "server-default",
    });
    connection = owned;
    release = async () => owned.close();
  } else connection = options.connection;
  let view: PaneWatch | undefined;
  let log: ReturnType<typeof transcript>;
  let disposed = false;
  let started = false;
  const report = (state: PaneTextState) => deliver([options.onText], state);
  function dispose() {
    if (disposed) return;
    disposed = true;
    view?.dispose();
    log?.stop();
    void release?.().catch((cause) =>
      report({ status: "error", phase: "cleanup", cause }),
    );
  }

  // [LAW:no-ambient-temporal-coupling] A link can disappear between a
  // lookup and an attach. The watch's own tree verifies the first location
  // and every subsequent one, before admitting either kind of output.
  try {
    return await new Promise<PaneWatch>((resolve, reject) => {
      function receive(state: PaneTextState) {
        if (disposed) return;
        if (
          state.status === "gone" ||
          state.status === "disconnected" ||
          (state.status === "error" && (!started || state.phase === "renderer"))
        ) {
          dispose();
          if (!started) {
            reject(
              state.status === "error"
                ? state.cause
                : new Error("Selected pane location is " + state.status),
            );
            return;
          }
        }
        report(state);
      }
      view = observe(connection, paneId, receive, {
        location: { sessionId, windowId, paneId },
        covered(active) {
          if (disposed) return;
          if (!active) {
            const previous = log;
            log = undefined;
            previous?.interrupt();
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
    throw cause;
  }
}

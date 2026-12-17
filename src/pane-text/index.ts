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
  const pane = preparePaneWatch(connection, paneId, 0);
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

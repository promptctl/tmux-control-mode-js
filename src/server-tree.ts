import type { SubscriptionSurface, TmuxConnection } from "./client.js";
import { asError, TmuxReplyFormatError } from "./errors.js";
import { displayMessageFormat } from "./protocol/encoder.js";
import { readFlag } from "./protocol/flag.js";
import { escapeFreeTextField, readFreeText } from "./protocol/free-text.js";
import { listingFormat, listingRows, numericId } from "./protocol/listing.js";
import { recordFields, recordFormat } from "./protocol/record.js";
import { parseUint } from "./protocol/uint.js";
import { watchFormat, type FormatState, type Watch } from "./watch-format.js";

export interface PaneInfo {
  readonly id: number;
  readonly index: number;
  readonly active: boolean;
  readonly title: string;
  readonly width: number;
  readonly height: number;
}
export interface WindowInfo {
  readonly id: number;
  readonly index: number;
  readonly name: string;
  readonly active: boolean;
  readonly zoomed: boolean;
  readonly panes: PaneInfo[];
}
export interface SessionInfo {
  readonly id: number;
  readonly name: string;
  readonly attached: boolean;
  readonly windows: WindowInfo[];
}

export type ServerState =
  | Extract<FormatState, { status: "waiting" | "error" }>
  | { readonly status: "loading" }
  | {
      readonly status: "current";
      readonly sessionId: number;
      readonly sessions: SessionInfo[];
    };

const details = {
  S: ["#{session_attached}"],
  W: [escapeFreeTextField("#{window_name}"), "#{window_zoomed_flag}"],
  P: [
    "#{pane_index}",
    "#{pane_width}",
    "#{pane_height}",
    escapeFreeTextField("#{pane_title}"),
  ],
};
// The outer session belongs to this client. Inside S, session_id is the loop's.
const format = recordFormat([numericId("session_id")]) + listingFormat(details);
const command = displayMessageFormat(format);

function tree(value: string): ServerState | undefined {
  const fields = recordFields(value);
  if (!fields?.length) return undefined;
  const sessionId = parseUint(fields[0]);
  const rows = listingRows(fields.slice(1), details);
  if (sessionId === undefined || !rows?.some((s) => s.id === sessionId))
    return undefined;
  const sessions: SessionInfo[] = [];
  for (const session of rows) {
    const attached = parseUint(session.extra[0]);
    if (attached === undefined) return undefined;
    const windows: WindowInfo[] = [];
    for (const link of session.windows) {
      const name = readFreeText(link.extra[0]);
      const zoomed = readFlag(link.extra[1]);
      if (name === undefined || zoomed === undefined) return undefined;
      const panes: PaneInfo[] = [];
      for (const { id, active, extra } of link.panes) {
        const index = parseUint(extra[0]),
          width = parseUint(extra[1]),
          height = parseUint(extra[2]);
        const title = readFreeText(extra[3]);
        if (
          index === undefined ||
          width === undefined ||
          height === undefined ||
          title === undefined
        )
          return undefined;
        panes.push({ id, active, index, width, height, title });
      }
      if (!panes.some((p) => p.active)) return undefined;
      windows.push({
        id: link.id,
        index: link.index,
        name,
        active: link.active,
        zoomed,
        panes,
      });
    }
    if (!windows.some((w) => w.active)) return undefined;
    sessions.push({
      id: session.id,
      name: session.name,
      attached: attached > 0,
      windows,
    });
  }
  return { status: "current", sessionId, sessions };
}

const changes = [
  "session-changed",
  "sessions-changed",
  "session-renamed",
  "session-window-changed",
  "window-add",
  "window-close",
  "window-renamed",
  "window-pane-changed",
  "layout-change",
  "unlinked-window-add",
  "unlinked-window-close",
  "unlinked-window-renamed",
] as const;

/** Follow a complete server tree over the caller's connection, without owning it. */
export function watchServer(
  client: TmuxConnection & SubscriptionSurface,
  listener: (state: ServerState) => void,
): Watch {
  let revision = 0;
  let queued = false;
  let disposed = false;

  function publish(output: readonly string[]) {
    const state = output.length === 1 ? tree(output[0]) : undefined;
    listener(
      state ?? {
        status: "error",
        error: new TmuxReplyFormatError(command, output),
      },
    );
  }

  // [LAW:no-ambient-temporal-coupling] Every report, disconnect or
  // invalidation retires the preceding seed, including a late failure.
  async function seed(start: number) {
    let output: readonly string[];
    try {
      output = (await client.execute(command)).output;
    } catch (error) {
      if (start === revision)
        listener({ status: "error", error: asError(error) });
      return;
    }
    if (start === revision) publish(output);
  }

  function observe(state: FormatState) {
    if (disposed || queued) return;
    revision++;
    switch (state.status) {
      case "ready":
        void seed(revision);
        break;
      case "value":
        publish([state.report.value]);
        break;
      default:
        listener(state);
    }
  }
  function open() {
    return watchFormat(client, { what: "", format }, observe);
  }

  // A change-only subscription that last reported A cannot correct a fast
  // read of B if tmux returns to A before the next tick. Give each fast
  // read a fresh registration, as the demand-driven watcher does.
  function invalidate() {
    if (disposed || queued || client.connectionState.status !== "ready") return;
    queued = true;
    revision++;
    queueMicrotask(() => {
      if (disposed) return;
      queued = false;
      void watch.dispose().catch((error: unknown) => {
        if (!disposed) listener({ status: "error", error: asError(error) });
      });
      watch = open();
    });
  }

  for (const event of changes) client.on(event, invalidate);
  if (client.connectionState.status === "ready")
    listener({ status: "loading" });
  let watch = open();
  return {
    dispose() {
      disposed = true;
      revision++;
      for (const event of changes) client.off(event, invalidate);
      return watch.dispose();
    },
  };
}

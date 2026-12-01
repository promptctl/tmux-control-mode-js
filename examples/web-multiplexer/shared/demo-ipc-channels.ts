// examples/web-multiplexer/shared/demo-ipc-channels.ts
// The demo's own Electron IPC, beside the library's `tmux:*` channels: the
// channel names, and the parse of the replies and pushes the page reads.
//
// [LAW:one-source-of-truth] Every `demo:*` channel is named here once. Main
//   registers a handler per entry and the preload invokes by entry, so
//   neither side can rename a channel alone.
// [LAW:effects-at-boundaries] Pure: no Electron, no Node. Imported by the
//   main process, the preload and the page's types.

/** The channels the page invokes and main answers, by `DemoIpc` method. */
export const DEMO_INVOKE = {
  listSockets: "demo:list-sockets",
  hostConnection: "demo:host-connection",
  switchSocket: "demo:switch-socket",
  startFirehose: "demo:firehose-start",
  stopFirehose: "demo:firehose-stop",
  copilotSuggest: "demo:copilot-suggest",
} as const;

/** A method the page invokes on main. */
export type DemoInvoke = keyof typeof DEMO_INVOKE;

/** Every method in `DEMO_INVOKE`. */
// `Object.keys` types its result as `string[]`; an `as const` table's keys
// are exactly its literal keys.
export const DEMO_INVOKE_METHODS = Object.keys(
  DEMO_INVOKE,
) as readonly DemoInvoke[];

/** The channels main pushes to the page on. */
export const DEMO_PUSH = {
  /** `(paneId: number, data: Uint8Array)`: bytes the firehose tapped. */
  firehoseBytes: "demo:firehose-bytes",
  /** `(reason: string)`: main ended the taps the page did not ask to end. */
  firehoseEnded: "demo:firehose-ended",
  /** `(connection: HostConnection)`: main's tmux connection moved. */
  hostConnection: "demo:host-connection-changed",
} as const;

/**
 * Main's tmux connection, as the page reads it: the socket it is on, and
 * whether a tmux client is attached there now.
 * [LAW:types-are-the-program] A connection that is down always says why.
 */
export type HostConnection =
  | { readonly kind: "connecting"; readonly socket: string }
  | { readonly kind: "connected"; readonly socket: string }
  | {
      readonly kind: "disconnected";
      readonly socket: string;
      readonly reason: string;
    };

/**
 * The socket names main listed. Throws on any other value.
 * [LAW:parse-dont-validate] A reply crosses a process boundary as structured
 * clone, so the page reads it as a value it has not seen yet.
 */
export function parseSocketNames(value: unknown): readonly string[] {
  if (Array.isArray(value) && value.every((n) => typeof n === "string")) {
    return value;
  }
  throw new Error("demo:list-sockets: main replied with no socket names");
}

/** Main's connection as it replied or pushed it. Throws on any other value. */
export function parseHostConnection(value: unknown): HostConnection {
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const { kind, socket, reason } = rec;
    if (typeof socket === "string") {
      if (kind === "connecting" || kind === "connected") {
        return { kind, socket };
      }
      if (kind === "disconnected" && typeof reason === "string") {
        return { kind, socket, reason };
      }
    }
  }
  throw new Error("demo:host-connection: main sent no connection");
}

/** A chunk main pushed on `firehoseBytes`. Throws on any other value. */
export function parseFirehoseChunk(
  paneId: unknown,
  data: unknown,
): { readonly paneId: number; readonly data: Uint8Array } {
  if (typeof paneId === "number" && data instanceof Uint8Array) {
    return { paneId, data };
  }
  throw new Error("demo:firehose-bytes: main pushed no pane bytes");
}

/** The reason main pushed on `firehoseEnded`. Throws on any other value. */
export function parseEndedReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  throw new Error("demo:firehose-ended: main pushed no reason");
}

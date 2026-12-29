// src/connectors/websocket/transport.ts
// Thin TmuxTransport adapter over WebSocket.
//
// A browser (or any WebSocket-bearing runtime) can do
//
//     const transport = websocketTransport(ws);
//     const client = new TmuxClient(transport);
//
// against a transparent relay that pumps tmux's stdin/stdout across the
// WebSocket as raw control-mode bytes. The relay is intentionally NOT part
// of this package — it is deployment-specific (~30 lines of `ws` +
// `child_process`). See IMPL.md §6.
//
// Distinct from `WebSocketBridge` / `WebSocketTmuxClient` in the same folder:
// those carry a structured RPC framing with auth, rate limits, and
// observability; this is a transport-layer pipe.

import { bytesToLatin1 } from "../../protocol/byte-codec.js";
import {
  createTransportGate,
  describeTransportClose,
  type TmuxTransport,
  type TransportClose,
  type SendResult,
} from "../../protocol/transport.js";
import {
  WEBSOCKET_CLOSING,
  WEBSOCKET_OPEN,
  WEBSOCKET_CLOSED,
  type BrowserWebSocketLike,
} from "./types.js";

/**
 * Adapt a WebSocket to the TmuxTransport interface.
 *
 * Accepts any object structurally satisfying `BrowserWebSocketLike` — the
 * browser WebSocket global, Node 22+'s built-in WebSocket, or the `ws`
 * package's WebSocket (client mode). The adapter does not assume the socket
 * is already open: it attaches its listeners synchronously and they will
 * fire once the underlying transport is ready.
 *
 * Outbound bytes go to `ws.send`. Inbound bytes go through `addEventListener`
 * for `message` / `close` / `error`. Binary frames are decoded via the
 * byte-faithful codec (see `byte-codec.ts`) so byte values 0x00-0xFF survive
 * the transport intact.
 *
 * [LAW:single-enforcer] All bytes↔string conversion flows through
 * `bytesToLatin1` from `byte-codec.ts`. No other site in this file derives
 * this conversion independently.
 *
 * [LAW:dataflow-not-control-flow] Listener arrays always exist; dispatch is
 * unconditional. The path through `addEventListener("message", …)` is the
 * same on every frame — only the value (string vs ArrayBuffer) varies.
 */
function websocketTransport(ws: BrowserWebSocketLike): TmuxTransport {
  // [LAW:single-enforcer] Set arraybuffer here so `event.data` is never a
  // Blob — Node `ws` and Deno don't have Blob, and we'd otherwise need a
  // platform-specific async path to read it.
  ws.binaryType = "arraybuffer";

  const gate = createTransportGate();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let writeFailure: TransportClose | undefined;
  let socketError: TransportClose | undefined;

  const finish = (end: TransportClose): void => {
    clearTimeout(deadline);
    gate.finish(writeFailure ?? end);
  };
  const stop = (reason: string, requestClose: boolean): SendResult => {
    const { started, refusal } = gate.beginDrain(reason);
    if (!started) return refusal;
    // Keep final frames and the peer's close event if it arrives. A socket
    // supplied by the caller can stay CLOSING without emitting the event.
    deadline = setTimeout(
      () =>
        finish(
          socketError ?? {
            kind: "error",
            operation: "close",
            cause: new Error("websocket close event did not arrive"),
          },
        ),
      CLOSE_WAIT_MS,
    );
    if (requestClose) {
      try {
        ws.close();
      } catch (cause) {
        finish({ kind: "error", operation: "close", cause });
      }
    }
    return refusal;
  };
  const alreadyClosed = (): void =>
    finish({
      kind: "error",
      operation: "transport",
      cause: new Error("websocket already closed"),
    });

  ws.addEventListener("message", (event) => {
    if (!gate.closed) gate.data(decodeFrame(event.data));
  });
  ws.addEventListener("close", ({ code, reason }) => {
    const end: TransportClose = {
      kind: "websocket",
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    };
    finish(code === undefined && !reason ? (socketError ?? end) : end);
  });
  ws.addEventListener("error", (event) => {
    if (gate.closed) return;
    socketError ??= {
      kind: "error",
      operation: "transport",
      cause:
        event instanceof Error
          ? event
          : new Error("websocket error", { cause: event }),
    };
    stop("websocket error", false);
  });

  if (ws.readyState === WEBSOCKET_CLOSED) alreadyClosed();
  else if (ws.readyState === WEBSOCKET_CLOSING)
    stop("websocket closing", false);

  return {
    send(command: string): SendResult {
      const bytes = gate.prepare(command);
      if (typeof bytes !== "string") return bytes;
      const state = ws.readyState;
      // Another close listener can run after readyState changes and before
      // this adapter sees the event. Give the real event both paths.
      if (state === WEBSOCKET_CLOSING || state === WEBSOCKET_CLOSED)
        return stop("websocket closing", false);
      if (state !== WEBSOCKET_OPEN)
        return {
          ok: false,
          reason: `websocket not open (readyState ${state})`,
          closing: false,
        };
      // [LAW:no-silent-failure] A write throw stops sends immediately and
      // initiates shutdown, even if the socket's close method also throws.
      try {
        ws.send(bytes);
      } catch (cause) {
        writeFailure = { kind: "error", operation: "write", cause };
        const { detail } = describeTransportClose(writeFailure);
        return stop(detail ?? "transport write failed", true);
      }
      return { ok: true };
    },
    onData: gate.onData,
    onClose: gate.onClose,
    close(): void {
      stop("transport closing", true);
    },
  };
}

const CLOSE_WAIT_MS = 1000;

function decodeFrame(data: unknown): string {
  // [LAW:dataflow-not-control-flow] Each branch is a pure value transform of
  // the incoming `data` shape — no side effects vary on the type.
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return bytesToLatin1(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView<ArrayBufferLike>;
    return bytesToLatin1(
      new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
    );
  }
  return "";
}

export { websocketTransport };

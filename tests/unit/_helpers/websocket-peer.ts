import {
  encodeClientFrame,
  parseClientFrame,
  parseResultFrame,
  parseServerFrame,
  type RpcMethod,
  type ServerFrame,
} from "../../../src/connectors/websocket/protocol.js";
import {
  WEBSOCKET_CLOSING,
  WEBSOCKET_OPEN,
  type ServerWebSocketLike,
} from "../../../src/connectors/websocket/types.js";
import type {
  TmuxTransport,
  TransportClose,
} from "../../../src/transport/types.js";

export interface FakeWs extends ServerWebSocketLike {
  // Test-only: drive the OS-buffer signal the watermark loop reads. Default
  // is 0 (fast client); raise it to simulate a slow consumer whose OS send
  // buffer is filling up.
  bufferedAmount: number;
  setBuffered(n: number): void;
  feedClient(frame: object): void;
  feedBinary(bytes: Uint8Array): void;
  // A text frame whose payload the transport hands over in a shape of its own.
  feedTextPayload(data: unknown): void;
  fireClose(code?: number, reason?: string): void;
  fireError(err: Error): void;
  feedPong(token: string): void;
  // Drained on every `send` call — string for JSON frames, Uint8Array for
  // binary pane-output frames.
  readonly outbound: (string | Uint8Array)[];
  // The method of every call fed in, by id, so a result is parsed as the
  // answer to its call.
  readonly calls: Map<string, RpcMethod>;
  // Every `close(code, reason)` the bridge issued, so the close reason it
  // hands the peer is assertable.
  readonly closeCalls: { code?: number; reason?: string }[];
  // How many times the bridge forced the socket down with `terminate()`.
  terminateCalls: number;
}

// How the transport hands over a text frame's payload and a close reason:
// `ws` passes the UTF-8 bytes; another ServerWebSocketLike may pass a string.
export type TextShape = "bytes" | "string";
const utf8 = new TextEncoder();

export function createFakeWs(textShape: TextShape = "bytes"): FakeWs {
  const text = (s: string): Uint8Array | string =>
    textShape === "bytes" ? utf8.encode(s) : s;
  let buffered = 0;
  interface Listeners {
    message?: (data: unknown, isBinary: boolean) => void;
    close?: (code: number, reason: Uint8Array | string) => void;
    error?: (err: Error) => void;
    pong?: (data: Uint8Array | string) => void;
  }
  const listeners: Listeners = {};

  const outbound: (string | Uint8Array)[] = [];
  const closeCalls: { code?: number; reason?: string }[] = [];
  const calls = new Map<string, RpcMethod>();
  let readyState: number = WEBSOCKET_OPEN;

  const ws: FakeWs = {
    get readyState() {
      return readyState;
    },
    get bufferedAmount() {
      return buffered;
    },
    set bufferedAmount(n: number) {
      buffered = n;
    },
    setBuffered(n) {
      buffered = n;
    },
    feedClient(frame) {
      const raw = encodeClientFrame(frame as never);
      // Some tests feed malformed frames on purpose; only a call is parsed.
      if ("k" in frame && frame.k === "call") {
        const call = parseClientFrame(raw);
        if (call.k === "call") calls.set(call.id, call.method);
      }
      listeners.message?.(text(raw), false);
    },
    feedBinary(bytes) {
      listeners.message?.(bytes, true);
    },
    feedTextPayload(data) {
      listeners.message?.(data, false);
    },
    fireClose(code = 1000, reason = "") {
      readyState = 3;
      listeners.close?.(code, text(reason));
    },
    fireError(err) {
      listeners.error?.(err);
    },
    feedPong(token) {
      listeners.pong?.(text(token));
    },
    outbound,
    calls,
    closeCalls,
    terminateCalls: 0,

    send(data) {
      if (typeof data === "string") {
        outbound.push(data);
      } else if (data instanceof Uint8Array) {
        outbound.push(data);
      } else if (ArrayBuffer.isView(data)) {
        // ArrayBufferView (DataView, typed arrays other than Uint8Array) —
        // wrap the underlying buffer with the view's offset/length so the
        // copy reflects the view, not the entire backing buffer. The bridge
        // only sends Uint8Array binary frames today, so this branch is
        // reachable only if a future encoder switches representations.
        const view = data as ArrayBufferView;
        outbound.push(
          new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
        );
      } else {
        // Raw ArrayBuffer.
        outbound.push(new Uint8Array(data as ArrayBuffer));
      }
    },
    ping(token) {
      if (readyState !== WEBSOCKET_OPEN) return;
      if (typeof token !== "string")
        throw new TypeError("expected a ping token");
      queueMicrotask(() => ws.feedPong(token));
    },
    close(code?: number, reason?: string) {
      readyState = WEBSOCKET_CLOSING;
      closeCalls.push({ code, reason });
    },
    terminate() {
      readyState = 3;
      ws.terminateCalls++;
    },
    // The bridge supports either typed event channel (`on('message', ...)`,
    // etc.). We type-erase here to avoid duplicating every overload in the
    // structural ServerWebSocketLike definition.
    on(event: string, listener: (...args: unknown[]) => unknown) {
      (listeners as Record<string, unknown>)[event] = listener;
    },
  } as FakeWs;

  return ws;
}

export interface FakeTransport {
  readonly transport: TmuxTransport;
  readonly sent: string[];
  feed(chunk: string): void;
}

export function createFakeTransport(): FakeTransport {
  let dataCb: ((chunk: string) => void) | null = null;
  let closeCb: ((end: TransportClose) => void) | null = null;
  const sent: string[] = [];
  const transport: TmuxTransport = {
    send(cmd) {
      sent.push(cmd);
      return { ok: true };
    },
    onData(cb) {
      dataCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    close() {
      closeCb?.({ kind: "exit", code: 1, stderr: "closed" });
    },
  };
  return {
    transport,
    sent,
    feed(chunk) {
      dataCb?.(chunk);
    },
  };
}

// The command a line execute() wrote carries, without the sentinel line that
// ends it.
export function commandOf(sent: string): string {
  return sent.split("\n")[0];
}

export function readJsonFrames(ws: FakeWs): ServerFrame[] {
  return ws.outbound
    .filter((f): f is string => typeof f === "string")
    .map((f) => {
      const frame = parseServerFrame(f);
      if (frame.k !== "result") return frame;
      const method = ws.calls.get(frame.id);
      if (method === undefined) {
        throw new Error(`result for ${frame.id}, which no call was fed`);
      }
      return parseResultFrame(method, frame.raw);
    });
}

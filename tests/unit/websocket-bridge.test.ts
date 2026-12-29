// tests/unit/websocket-bridge.test.ts
// Unit tests for the WebSocket bridge server using a fake ServerWebSocketLike
// and a real TmuxClient over a fake TmuxTransport.
//
// What's hard to test in tests/integration/websocket-bridge.test.ts:
//   - Backpressure thresholds tied to ws.bufferedAmount — real OS send
//     buffers don't fill up under test load, so a real `ws` connection's
//     bufferedAmount stays at 0 and the watermark loop never trips.
//   - Per-call interception of subscribe/unsubscribe — under a real socket
//     these involve a tmux round-trip; here we drive them synchronously.
//
// The fake socket in this file is a thin imitation of the `ws` package's
// server-side API: enough surface to satisfy ServerWebSocketLike, plus a
// test hook to set bufferedAmount for the watermark probes.

import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

import { TmuxClient } from "../../src/client.js";
import { releaseCrossSessionLayout } from "../../src/cross-session-layout.js";
import type {
  TmuxTransport,
  TransportClose,
} from "../../src/transport/types.js";

import {
  createWebSocketBridge,
  type WebSocketBridgeOptions,
} from "../../src/connectors/websocket/server.js";
import type {
  Authenticate,
  AuthResult,
  BridgeObservabilityEvent,
} from "../../src/connectors/websocket/types.js";
import {
  BridgeError,
  decodePaneOutput,
  encodeClientFrame,
  parseClientFrame,
  parseServerFrame,
  parseResultFrame,
  type FatalErrorFrame,
  type ResultErrFrame,
  type ResultOkFrame,
  type RpcMethod,
  type ServerFrame,
} from "../../src/connectors/websocket/protocol.js";
import {
  WEBSOCKET_CLOSING,
  WEBSOCKET_OPEN,
  type ServerWebSocketLike,
} from "../../src/connectors/websocket/types.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { replyTo } from "./_helpers/wire.js";
import { windowLayoutFields } from "../../src/protocol/layout.js";
import { refreshClientUnsubscribe } from "../../src/protocol/encoder.js";
import { MESSAGE_SAMPLES } from "../../src/conformance/samples.js";
import { isPaneOutput } from "../../src/protocol/types.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeWs extends ServerWebSocketLike {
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
  // Whether the peer behind an OPEN socket answers pings. Default true (a
  // live peer); false is a peer that has gone silent without closing.
  answersPings: boolean;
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

// What a transport does with a ping once the bridge has issued `close()`.
// `ws` drops it silently ("dropped"); another ServerWebSocketLike may throw
// ("refused"). Both must leave the close handshake under the heartbeat's
// deadline.
type ClosingPing = "dropped" | "refused";

// How the transport hands over a text frame's payload and a close reason:
// `ws` passes the UTF-8 bytes; another ServerWebSocketLike may pass a string.
type TextShape = "bytes" | "string";
const utf8 = new TextEncoder();

function createFakeWs(
  closingPing: ClosingPing = "dropped",
  textShape: TextShape = "bytes",
): FakeWs {
  const text = (s: string): Uint8Array | string =>
    textShape === "bytes" ? utf8.encode(s) : s;
  let buffered = 0;
  interface Listeners {
    message?: (data: unknown, isBinary: boolean) => void;
    close?: (code: number, reason: Uint8Array | string) => void;
    error?: (err: Error) => void;
    pong?: () => void;
    ping?: () => void;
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
    answersPings: true,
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
    ping() {
      // Once the bridge has issued `close()`, there is no live peer behind
      // the socket: the ping is dropped or refused per `closingPing`, and no
      // pong comes either way.
      if (readyState !== WEBSOCKET_OPEN) {
        if (closingPing === "refused") {
          throw new Error(`WebSocket is not open: readyState ${readyState}`);
        }
        return;
      }
      // A live peer answers a ping; a silent one does not. The pong arrives
      // after `ping()` returns, as it does from a real socket's read side:
      // delivered synchronously it would land before the heartbeat has armed
      // the deadline it clears, and the live peer would be timed out.
      if (!ws.answersPings) return;
      queueMicrotask(() => listeners.pong?.());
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

interface FakeTransport {
  readonly transport: TmuxTransport;
  readonly sent: string[];
  feed(chunk: string): void;
}

function createFakeTransport(): FakeTransport {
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
function commandOf(sent: string): string {
  return sent.split("\n")[0];
}

function readJsonFrames(ws: FakeWs): ServerFrame[] {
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

// ---------------------------------------------------------------------------
// Subscription scoping (audit C2 mirror)
// ---------------------------------------------------------------------------

describe("WebSocket bridge — qz5.5 C2 subscription scoping", () => {
  it("returns null for key input, size cleanup and shared bindings that require no tmux command", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      disposeClient: () => undefined,
    });
    const a = createFakeWs();
    const b = createFakeWs();
    const closed = [bridge.handleConnection(a), bridge.handleConnection(b)];
    try {
      a.feedClient({ k: "hello" });
      b.feedClient({ k: "hello" });
      await nextTurn();
      a.feedClient({
        k: "call",
        id: "install",
        method: "subscribeRaw",
        args: ["title", "", "#{pane_title}"],
      });
      await nextTurn();
      expect(t.sent).toHaveLength(1);
      t.feed(replyTo(t.sent[0], [], "end", 7));
      await nextTurn();
      expect(readJsonFrames(a)).toContainEqual({
        k: "result",
        id: "install",
        ok: true,
        response: { commandNumber: 7, timestamp: 7, output: [], success: true },
      });
      b.feedClient({
        k: "call",
        id: "join",
        method: "subscribeRaw",
        args: ["title", "", "#{pane_title}"],
      });
      await nextTurn();
      a.feedClient({
        k: "call",
        id: "leave",
        method: "unsubscribe",
        args: ["title"],
      });
      a.feedClient({
        k: "call",
        id: "empty",
        method: "sendKeys",
        args: ["%0", ""],
      });
      a.feedClient({
        k: "call",
        id: "release",
        method: "sizeClaim",
        args: [1, "release"],
      });
      await nextTurn();
      expect(t.sent).toHaveLength(1);
      expect(readJsonFrames(b)).toContainEqual({
        k: "result",
        id: "join",
        ok: true,
        response: null,
      });
      for (const id of ["leave", "empty", "release"]) {
        expect(readJsonFrames(a)).toContainEqual({
          k: "result",
          id,
          ok: true,
          response: null,
        });
      }

      b.feedClient({
        k: "call",
        id: "remove",
        method: "unsubscribe",
        args: ["title"],
      });
      await nextTurn();
      expect(commandOf(t.sent[1])).toBe(refreshClientUnsubscribe("title"));
      t.feed(replyTo(t.sent[1], [], "end", 9));
      await nextTurn();
      expect(readJsonFrames(b)).toContainEqual({
        k: "result",
        id: "remove",
        ok: true,
        response: { commandNumber: 9, timestamp: 9, output: [], success: true },
      });
    } finally {
      a.fireClose();
      b.fireClose();
      await Promise.all(closed);
      client.close();
    }
  });

  it("withdraws peer ownership on bye before a held authorization can dispatch", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let authorize!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      authorize = resolve;
    });
    const authorizing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authorize: async ({ args }) => {
        if (args[0] === "later") {
          started();
          await held;
        }
        return { allow: true };
      },
    });
    const ws = createFakeWs();
    const closed = bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await nextTurn();
    ws.feedClient({
      k: "call",
      id: "held",
      method: "subscribeRaw",
      args: ["title", "", "#{pane_title}"],
    });
    await nextTurn();
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await nextTurn();
    ws.feedClient({
      k: "call",
      id: "pending",
      method: "subscribeRaw",
      args: ["later", "", "#{pane_id}"],
    });
    await authorizing;
    ws.feedClient({ k: "bye" });
    expect(ws.readyState).toBe(WEBSOCKET_CLOSING);
    await nextTurn();
    expect(t.sent).toHaveLength(2);
    expect(commandOf(t.sent[1])).toBe(refreshClientUnsubscribe("title"));
    t.feed(replyTo(t.sent[1], [], "end", 2));

    authorize();
    await nextTurn();
    expect(t.sent).toHaveLength(2);
    ws.fireClose();
    await closed;
  });

  it("shares names and flow across borrowed sockets and orders a replacement behind the last release", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const disposed: (string | undefined)[] = [];
    const bridge = createWebSocketBridge({
      authenticate: (request) => ({ ok: true, identity: request.url }),
      createClient: () => client,
      disposeClient: (borrowed, ctx) => {
        expect(borrowed).toBe(client);
        disposed.push(ctx.identity);
      },
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });
    function connect(url: string) {
      const ws = createFakeWs();
      void bridge.handleConnection(ws, { url, headers: {} });
      ws.feedClient({ k: "hello" });
      return ws;
    }
    function subscribe(ws: FakeWs, id: string, format = "#{pane_title}") {
      ws.feedClient({
        k: "call",
        id,
        method: "subscribeRaw",
        args: ["title", "", format],
      });
    }
    const a = connect("/a");
    const b = connect("/b");
    await nextTurn();
    subscribe(a, "a");
    subscribe(b, "b");
    subscribe(b, "conflict", "#{pane_id}");
    await nextTurn();
    expect(t.sent).toHaveLength(1);
    expect(readJsonFrames(b)).toContainEqual(
      expect.objectContaining({
        id: "conflict",
        ok: false,
        error: expect.objectContaining({
          code: "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
        }),
      }),
    );
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await nextTurn();
    expect(readJsonFrames(a)).toContainEqual(
      expect.objectContaining({ id: "a", ok: true }),
    );
    expect(readJsonFrames(b)).toContainEqual(
      expect.objectContaining({ id: "b", ok: true }),
    );

    a.setBuffered(80);
    b.setBuffered(80);
    t.feed(`%output %7 ${"x".repeat(100)}\n`);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toContain("%7:pause");
    a.fireClose();
    t.feed(replyTo(t.sent[1], [], "end", 2));
    await nextTurn();
    expect(disposed).toEqual(["/a"]);
    expect(t.sent).toHaveLength(2);
    b.setBuffered(0);
    t.feed("%session-changed $0 main\n");
    expect(t.sent[2]).toContain("%7:continue");
    t.feed(replyTo(t.sent[2], [], "end", 3));
    await nextTurn();

    b.fireClose();
    const c = connect("/c");
    await nextTurn();
    expect(commandOf(t.sent[3])).toBe(refreshClientUnsubscribe("title"));
    subscribe(c, "c", "#{pane_id}");
    await nextTurn();
    expect(t.sent).toHaveLength(4);
    t.feed(replyTo(t.sent[3], [], "end", 4));
    await nextTurn();
    expect(t.sent[4]).toContain("#{pane_id}");
    t.feed(replyTo(t.sent[4], [], "end", 5));
    await nextTurn();
    expect(readJsonFrames(c)).toContainEqual(
      expect.objectContaining({ id: "c", ok: true }),
    );
    expect(disposed).toEqual(["/a", "/b"]);
    c.fireClose();
  });

  it("expires a stalled approval without blocking the next registration of that name", async () => {
    vi.useFakeTimers();
    try {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      let allow!: () => void;
      const gate = new Promise<void>((resolve) => {
        allow = resolve;
      });
      const bridge = createWebSocketBridge({
        createClient: () => client,
        requestTimeoutMs: 100,
        authorize: async ({ args }) => {
          if (args[2] === "old") await gate;
          return { allow: true };
        },
      });
      const ws = createFakeWs();
      void bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
      await flush();
      const register = (value: string) =>
        ws.feedClient({
          k: "call",
          id: value,
          method: "subscribeRaw",
          args: ["title", "", value],
        });
      register("old");
      await vi.advanceTimersByTimeAsync(100);
      register("new");
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toContain("new");
      allow();
      t.feed(replyTo(t.sent[0], [], "end", 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent).toHaveLength(1);
      expect(readJsonFrames(ws)).toContainEqual(
        expect.objectContaining({ id: "new", ok: true }),
      );
      ws.fireClose(1000, "done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts pending authorization against maxInflight", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let allow!: () => void;
    const gate = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const bridge = createWebSocketBridge({
      createClient: () => client,
      maxInflight: 1,
      authorize: async () => {
        await gate;
        return { allow: true };
      },
    });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.feedClient({
      k: "call",
      id: "sub",
      method: "subscribeRaw",
      args: ["title", "", "#{pane_title}"],
    });
    ws.feedClient({
      k: "call",
      id: "stop",
      method: "unsubscribe",
      args: ["title"],
    });
    await flush();
    expect(readJsonFrames(ws)).toContainEqual(
      expect.objectContaining({
        id: "stop",
        ok: false,
        error: expect.objectContaining({ code: "BRIDGE_RATE_LIMITED" }),
      }),
    );
    allow();
    await flush();
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();
    ws.fireClose(1000, "done");
  });
  it("orders same-name disposal behind authorization of a pending subscribe", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let allow!: () => void;
    const gate = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authorize: async ({ method }) => {
        if (method === "subscribeRaw") await gate;
        return { allow: true };
      },
    });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.feedClient({
      k: "call",
      id: "sub",
      method: "subscribeRaw",
      args: ["title", "", "#{pane_title}"],
    });
    ws.feedClient({
      k: "call",
      id: "stop",
      method: "unsubscribe",
      args: ["title"],
    });
    await flush();
    allow();
    await flush();
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();
    expect(t.sent).toHaveLength(2);
    t.feed(replyTo(t.sent[1], [], "end", 2));
    await flush();
    expect(readJsonFrames(ws)).toContainEqual(
      expect.objectContaining({ id: "stop", ok: true }),
    );
    ws.fireClose(1000, "done");
  });

  it("rejects unsubscribe of a name the connection does not own", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });

    // Connection A (the only owner of "focus").
    const wsA = createFakeWs();
    void bridge.handleConnection(wsA);
    wsA.feedClient({ k: "hello" });
    // Hello processing is async (authenticate → createClient → state
    // transition). Without this drain the next call frame would race the
    // state being still "pending-hello" and the bridge would send a fatal.
    await flush();
    // Drive A's subscribe through and complete the tmux round-trip.
    wsA.feedClient({
      k: "call",
      id: "a-sub",
      method: "subscribeRaw",
      args: ["focus", "", "#{pane_id}"],
    });
    // Drain microtasks so the bridge reaches the point where it has called
    // client.subscribeRaw (which writes to the transport). Only then can the
    // fake transport feed the matching tmux response.
    await flush();
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();
    const aResult = readJsonFrames(wsA).find(
      (f): f is ResultOkFrame =>
        f.k === "result" && (f as ResultOkFrame).id === "a-sub",
    );
    expect(aResult?.ok).toBe(true);

    // Connection B tries to unsubscribe "focus" — must be rejected with
    // BRIDGE_UNKNOWN_SUBSCRIPTION; the helper checks ownership first so
    // tmux never sees a second call (A's subscription is preserved).
    const wsB = createFakeWs();
    void bridge.handleConnection(wsB);
    wsB.feedClient({ k: "hello" });
    await flush();
    const sentBefore = t.sent.length;
    wsB.feedClient({
      k: "call",
      id: "b-unsub",
      method: "unsubscribe",
      args: ["focus"],
    });
    await flush();

    const bResult = readJsonFrames(wsB).find(
      (f): f is ResultErrFrame =>
        f.k === "result" && (f as ResultErrFrame).id === "b-unsub",
    );
    expect(bResult?.ok).toBe(false);
    expect((bResult as ResultErrFrame).error.code).toBe(
      "BRIDGE_UNKNOWN_SUBSCRIPTION",
    );
    // No tmux unsubscribe was issued — A's binding survives.
    expect(t.sent.slice(sentBefore)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Backpressure (audit C3 fix)
// ---------------------------------------------------------------------------

describe("WebSocket bridge — qz5.5 C3 backpressure", () => {
  it("negotiates extended frames while billing each peer for pane bytes alone", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      heartbeatIntervalMs: 0,
      outputHighWatermark: 3,
      outputLowWatermark: 0,
    });
    const legacy = createFakeWs();
    const current = createFakeWs();
    const closed = [
      bridge.handleConnection(legacy),
      bridge.handleConnection(current),
    ];
    try {
      legacy.feedClient({ k: "hello" });
      current.feedClient({ k: "hello", extendedOutput: true });
      await nextTurn();
      legacy.setBuffered(20);
      current.setBuffered(20);

      t.feed("%extended-output %7 0 : xx\n");
      const legacyBytes = legacy.outbound.find(
        (frame) => frame instanceof Uint8Array,
      );
      const currentBytes = current.outbound.find(
        (frame) => frame instanceof Uint8Array,
      );
      expect(legacyBytes).toEqual(
        new Uint8Array([0x7f, 0, 0, 0, 0, 7, 120, 120]),
      );
      expect(currentBytes && decodePaneOutput(currentBytes)).toEqual({
        type: "extended-output",
        paneId: 7,
        age: 0,
        data: new Uint8Array([120, 120]),
      });
      expect(t.sent).toEqual([]);

      t.feed("%output %7 y\n");
      expect(t.sent.map(commandOf)).toEqual(["refresh-client -A '%7:pause'"]);
      t.feed(replyTo(t.sent[0]));
    } finally {
      legacy.fireClose();
      current.fireClose();
      await Promise.all(closed);
    }
  });

  it("emits setPaneAction(Pause) once per-pane outstanding crosses the high watermark", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      // Tiny watermarks so the test triggers without ballooning.
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    // Hold bufferedAmount above the low watermark so the bridge does NOT
    // immediately clear outstanding on every send. (Without this, every
    // send would observe bufferedAmount==0 and treat the OS buffer as
    // drained, cancelling the per-pane accounting before the watermark can
    // trip.) This simulates a slow consumer whose OS send buffer is
    // filling up.
    ws.setBuffered(80);

    // 5 chunks of 30 bytes = 150 bytes outstanding > high=100 → exactly one
    // pause emitted. The bridge does NOT re-pause on every chunk while
    // already paused (mirrors Electron's invariant).
    for (let i = 0; i < 5; i++) {
      t.feed(`%output %2 ${"x".repeat(30)}\n`);
    }
    await flush();

    const pauseCmds = t.sent.filter(
      (c) => c.includes("refresh-client") && c.includes("%2:pause"),
    );
    expect(pauseCmds).toHaveLength(1);
  });

  it("waits for Pause acceptance after bufferedAmount drains below low", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.setBuffered(80);

    // Drive the connection across the high watermark.
    for (let i = 0; i < 5; i++) {
      t.feed(`%output %3 ${"x".repeat(30)}\n`);
    }
    await flush();
    expect(t.sent.filter((c) => c.includes("%3:pause"))).toHaveLength(1);
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(0);

    // A write observes the buffer drain before tmux has accepted Pause.
    ws.setBuffered(0);
    t.feed("%output %3 x\n");
    await flush();
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(0);

    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(1);
  });

  it("resumes a paused pane when bufferedAmount drains via a non-pane-output send", async () => {
    // Regression: previously the watermark drain sample only fired on
    // pane-output sends. Once a pane was paused tmux stopped emitting its
    // output, so the OS-buffer drain was never re-observed and the pane
    // could stay paused indefinitely. The fix routes every outbound send
    // (JSON event frames + RPC results) through the same chokepoint that
    // samples bufferedAmount, so any traffic — not just pane-output —
    // unsticks a paused pane once the OS buffer drains.
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.setBuffered(80);

    // Drive the connection across the high watermark — pause fires once.
    for (let i = 0; i < 5; i++) {
      t.feed(`%output %5 ${"x".repeat(30)}\n`);
    }
    await flush();
    expect(t.sent.filter((c) => c.includes("%5:pause"))).toHaveLength(1);
    expect(t.sent.filter((c) => c.includes("%5:continue"))).toHaveLength(0);

    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // Simulate the OS buffer draining while pane output stays silent (tmux
    // stops emitting %5 because it's paused). A non-pane tmux notification
    // arrives — under the old code, this JSON event would be sent without
    // sampling bufferedAmount, leaving the pause stuck. With the fix, the
    // JSON send routes through wsSend → maybeFlushBuffered → resume.
    ws.setBuffered(0);
    t.feed("%session-changed $0 main\n");
    await flush();

    expect(t.sent.filter((c) => c.includes("%5:continue"))).toHaveLength(1);
  });

  it("does not pause for a fast consumer whose bufferedAmount stays drained", async () => {
    // Sanity check: the watermark is a slow-consumer guard, not a per-event
    // hairtrigger. A peer whose OS buffer flushes immediately should never
    // trip the threshold even under sustained load.
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    // Default bufferedAmount=0 — every send drains immediately.

    for (let i = 0; i < 20; i++) {
      t.feed(`%output %4 ${"x".repeat(30)}\n`);
    }
    await flush();

    expect(t.sent.filter((c) => c.includes("%4:pause"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Divergent re-subscribe (C1 mirror — same helper, different transport)
// ---------------------------------------------------------------------------

describe("WebSocket bridge — qz5.5 C1 divergent re-subscribe within one connection", () => {
  it("rejects re-subscribing the same name with a different (what, format) on the same connection", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    // First subscribe — proxied to tmux. Drain microtasks first so the
    // bridge has actually issued client.subscribeRaw before we feed the
    // matching response.
    ws.feedClient({
      k: "call",
      id: "s1",
      method: "subscribeRaw",
      args: ["foo", "", "#{a}"],
    });
    await flush();
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();
    expect(
      readJsonFrames(ws).some(
        (f) =>
          f.k === "result" && (f as ResultOkFrame).id === "s1" && f.ok === true,
      ),
    ).toBe(true);

    // Same connection re-subscribes "foo" with a DIFFERENT format. Bridge
    // rejects with BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT — same enforcement
    // the Electron path gets, exact same error code, because the
    // BridgeConnection helper is the single source of truth.
    ws.feedClient({
      k: "call",
      id: "s2",
      method: "subscribeRaw",
      args: ["foo", "", "#{b}"],
    });
    await flush();

    const errFrame = readJsonFrames(ws).find(
      (f) => f.k === "result" && (f as { id?: string }).id === "s2",
    );
    expect(errFrame?.k).toBe("result");
    expect((errFrame as ResultErrFrame).ok).toBe(false);
    expect((errFrame as ResultErrFrame).error.code).toBe(
      "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
    );
  });
});

// ---------------------------------------------------------------------------
// zng.5 — onHello's invariant across its two awaits
// ---------------------------------------------------------------------------

describe("WebSocket bridge — zng.5 handshake races", () => {
  it("mid-handshake close leaves zero listeners/sinks on the shared client", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);

    let resolveCreate!: (c: TmuxClient) => void;
    const createClientPromise = new Promise<TmuxClient>((res) => {
      resolveCreate = res;
    });
    let disposeCalls = 0;
    const bridge = createWebSocketBridge({
      createClient: () => createClientPromise,
      disposeClient: () => {
        disposeCalls++;
      },
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    // Let authenticate() resolve (no auth hook configured) so onHello is now
    // suspended awaiting createClient() — the exact window the ticket
    // describes: hello accepted, client not yet committed to state.
    await flush();

    // The TCP connection drops while createClient() is still pending.
    // finalize runs now; state was "handshaking" so it correctly finds
    // nothing to dispose yet.
    ws.fireClose(1006, "abnormal closure");

    // createClient() now resolves with the shared client, after finalize
    // already ran.
    resolveCreate(client);
    await flush();

    // onHello must have observed the closed state and aborted: no welcome
    // frame, and disposeClient was invoked for the client it created but
    // never got to use.
    expect(readJsonFrames(ws).some((f) => f.k === "welcome")).toBe(false);
    expect(disposeCalls).toBe(1);

    // Prove no listener/sink leaked: feed a tmux notification and an
    // %output chunk through the shared client's transport — if onHello had
    // wired `client.on("*", …)` or `client.attachBytesSink(…)` before
    // observing closed, one of these would produce outbound traffic on a
    // socket that is already gone.
    const before = ws.outbound.length;
    t.feed("%session-changed $0 main\n");
    t.feed(`%output %1 ${"x".repeat(10)}\n`);
    await flush();
    expect(ws.outbound.length).toBe(before);
  });

  it("duplicate hello during handshake is rejected; exactly one createClient call and one listener attachment", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);

    let createClientCalls = 0;
    let resolveCreate!: (c: TmuxClient) => void;
    const createClientPromise = new Promise<TmuxClient>((res) => {
      resolveCreate = res;
    });
    let disposeCalls = 0;
    const bridge = createWebSocketBridge({
      createClient: () => {
        createClientCalls++;
        return createClientPromise;
      },
      disposeClient: () => {
        disposeCalls++;
      },
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    // Both hellos land synchronously, before the first onHello's initial
    // await (authenticate()) has a chance to resolve — the exact race the
    // old `pending-hello`-only guard missed, since state stayed
    // "pending-hello" across both awaits.
    ws.feedClient({ k: "hello" });
    ws.feedClient({ k: "hello" });
    await flush();

    // The duplicate is a *fatal* protocol error, per this file's existing
    // convention (any protocol violation tears down the whole connection,
    // not just the offending frame) — so the socket is closed here too.
    const fatal = readJsonFrames(ws).find(
      (f): f is FatalErrorFrame => f.k === "error" && f.fatal === true,
    );
    expect(fatal?.error.message).toMatch(/duplicate hello/);
    expect(createClientCalls).toBe(1);
    expect(ws.readyState).not.toBe(WEBSOCKET_OPEN);

    // `sendFatalAndClose` called `ws.close()` above, but the fake — like a
    // real socket — doesn't fire the `close` event synchronously; drive it
    // explicitly so `finalize` actually runs and commits state to "closed"
    // before createClient() resolves. Without this, the assertions below
    // would pass only because `wsSend` gates on `readyState`, never
    // exercising onHello's own `isClosed()` abort branch.
    ws.fireClose(1011, "duplicate hello frame");

    // createClient() resolves after finalize already ran. onHello must
    // observe the closed state and dispose the client it built instead of
    // wiring listeners onto it — the same abort path proven in the mid-
    // handshake-close test above, reached here via the duplicate-hello path
    // instead of a raw disconnect.
    const before = ws.outbound.length;
    resolveCreate(client);
    await flush();
    expect(disposeCalls).toBe(1);
    expect(ws.outbound.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function flush(): Promise<void> {
  await nextTurn();
}

// ---------------------------------------------------------------------------
// Resume-failure surfacing (kwv.2)
//
// Proves the bridge's ResumeFailure reporter reaches the WS server's own
// observability channel as a `pane-resume-failed` event — the transport
// performing the emission the pure bridge only described.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — resume-failure observability", () => {
  it("surfaces a live-pane Continue rejection as a pane-resume-failed event", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.setBuffered(80);

    // Cross the high watermark → Pause (execute #1). Settle it so the FIFO
    // advances to the Continue.
    for (let i = 0; i < 5; i++) {
      t.feed(`%output %3 ${"x".repeat(30)}\n`);
    }
    await flush();
    expect(t.sent.filter((c) => c.includes("%3:pause"))).toHaveLength(1);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // Drain the OS buffer → Continue (execute #2). Reject it as a tmux %error.
    ws.setBuffered(0);
    t.feed(`%output %3 ${"x".repeat(1)}\n`);
    await flush();
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(1);
    t.feed(replyTo(t.sent[1], ["no current target"], "error", 2));
    await flush();

    const failures = events.filter((e) => e.kind === "pane-resume-failed");
    expect(failures).toHaveLength(1);
    const f = failures[0];
    // Narrow to the event variant so paneId/code are accessible.
    if (f.kind !== "pane-resume-failed") throw new Error("unreachable");
    expect(f.paneId).toBe(3);
    expect(f.code).toBe("TMUX_ERROR");
  });
});

// ---------------------------------------------------------------------------
// onHello failure-path observability (zng.5.1)
//
// Every onHello failure now surfaces a BridgeErrorCode to onEvent: either as
// connection-closed.errorCode (routed through sendFatalAndClose/finalize, the
// file's existing single close-enforcer) or, once that one enforcer is
// already claimed by an unrelated close/fatal, as its own
// handshake-failure-unreported event.
// ---------------------------------------------------------------------------
describe("WebSocket bridge — onHello failure-path observability (zng.5.1)", () => {
  it("auth-denied surfaces as connection-closed.errorCode BRIDGE_AUTH_DENIED", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authenticate: () => ({ ok: false, reason: "no credentials" }),
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    // sendFatalAndClose called ws.close() above; the fake, like a real
    // socket, doesn't fire the "close" event synchronously — drive it
    // explicitly so finalize runs and emits connection-closed, matching the
    // zng.5 handshake-races tests' existing convention in this file.
    ws.fireClose(4401, "no credentials");

    const closed = events.filter((e) => e.kind === "connection-closed");
    expect(closed).toHaveLength(1);
    const c = closed[0];
    if (c.kind !== "connection-closed") throw new Error("unreachable");
    expect(c.errorCode).toBe("BRIDGE_AUTH_DENIED");
    expect(c.reason).toMatch(/no credentials/);
  });

  it("an auth hook that throws is a fault: BRIDGE_INTERNAL, closed 1011, not a denial", async () => {
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => {
        throw new Error("unreachable: auth never passed");
      },
      authenticate: () => {
        throw new Error("db down");
      },
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    const message = "authenticate failed: db down";
    expect(ws.closeCalls).toEqual([{ code: 1011, reason: message }]);
    expect(fatalFrames(ws)).toEqual([
      { k: "error", fatal: true, error: { code: "BRIDGE_INTERNAL", message } },
    ]);
    ws.fireClose(1011, message);
    const c = events.find((e) => e.kind === "connection-closed");
    if (c?.kind !== "connection-closed") throw new Error("unreachable");
    expect(c.errorCode).toBe("BRIDGE_INTERNAL");
  });

  // A denial ends the connection with a close whatever code its hook named:
  // `ws` throws on a code it may not send, so a code reaching close()
  // unchecked would leave the socket open until the heartbeat deadline.
  async function denyWith(code: unknown): Promise<{
    ws: FakeWs;
    closed: ReturnType<typeof closedEvents>;
  }> {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authenticate: () =>
        ({ ok: false, reason: "no credentials", code }) as AuthResult,
      onEvent: (ev) => events.push(ev),
    });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.fireClose(ws.closeCalls[0]?.code, ws.closeCalls[0]?.reason);
    return { ws, closed: closedEvents(events) };
  }

  it.each([
    401,
    999,
    1004,
    1005,
    1006,
    1010,
    1015,
    2999,
    5000,
    4401.5,
    NaN,
    "4001",
  ])(
    "an auth hook's illegal close code %s closes with 4401 and names the value",
    async (code) => {
      const { ws, closed } = await denyWith(code);
      expect(ws.closeCalls).toEqual([
        { code: 4401, reason: expect.any(String) },
      ]);
      expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
        "BRIDGE_AUTH_DENIED",
      ]);
      expect(closed).toEqual([
        expect.objectContaining({ errorCode: "BRIDGE_AUTH_DENIED" }),
      ]);
      expect(closed[0]?.reason).toContain(`(${String(code)})`);
      expect(closed[0]?.reason).toMatch(/no credentials/);
    },
  );

  it.each([1000, 1003, 1007, 1009, 1011, 1014, 3000, 4003, 4999])(
    "an auth hook's legal close code %s reaches the peer unchanged",
    async (code) => {
      const { ws, closed } = await denyWith(code);
      expect(ws.closeCalls).toEqual([{ code, reason: "no credentials" }]);
      expect(closed).toEqual([
        expect.objectContaining({
          errorCode: "BRIDGE_AUTH_DENIED",
          reason: "[BRIDGE_AUTH_DENIED] no credentials",
        }),
      ]);
    },
  );

  it("an auth denial naming no close code closes with 4401", async () => {
    const { ws } = await denyWith(undefined);
    expect(ws.closeCalls).toEqual([{ code: 4401, reason: "no credentials" }]);
  });

  it.each([
    [
      "an Error is a fault: BRIDGE_INTERNAL, closed 1011",
      new Error("tmux spawn failed"),
      "BRIDGE_INTERNAL",
      1011,
      "createClient failed: tmux spawn failed",
    ],
    [
      "any other BridgeError is a fault, its message carried without its code",
      new BridgeError("BRIDGE_INTERNAL", "spawn failed"),
      "BRIDGE_INTERNAL",
      1011,
      "createClient failed: spawn failed",
    ],
    [
      "a BRIDGE_REFUSED is a refusal: BRIDGE_REFUSED, closed 4403",
      new BridgeError("BRIDGE_REFUSED", "can't find window: @3"),
      "BRIDGE_REFUSED",
      4403,
      "createClient failed: can't find window: @3",
    ],
  ])(
    "createClient throwing %s",
    async (_, thrown, errorCode, closeCode, message) => {
      const t = createFakeTransport();
      t.feed(STARTUP_GREETING);
      const events: BridgeObservabilityEvent[] = [];
      const bridge = createWebSocketBridge({
        createClient: () => {
          throw thrown;
        },
        onEvent: (ev) => events.push(ev),
      });

      const ws = createFakeWs();
      void bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
      await flush();

      expect(ws.closeCalls).toEqual([{ code: closeCode, reason: message }]);
      expect(fatalFrames(ws)).toEqual([
        {
          k: "error",
          fatal: true,
          error: { code: errorCode, message },
        },
      ]);
      ws.fireClose(closeCode, message);
      const closed = events.filter((e) => e.kind === "connection-closed");
      expect(closed).toHaveLength(1);
      const c = closed[0];
      if (c.kind !== "connection-closed") throw new Error("unreachable");
      expect(c.errorCode).toBe(errorCode);
      expect(c.reason).toBe(`[${errorCode}] ${message}`);
    },
  );

  it("createBridgeConnection failure disposes the already-created client (tmux-lifecycle-zng.s5u)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let disposeCalls = 0;
    const bridge = createWebSocketBridge({
      createClient: () => Promise.resolve(client),
      // low > high is rejected by BackpressureLedger's constructor —
      // the single enforcer of watermark-config validity — so
      // createBridgeConnection throws BRIDGE_INVALID_ARG before any peer
      // state or listener is wired, landing in onHello's catch block.
      outputHighWatermark: 1,
      outputLowWatermark: 2,
      disposeClient: (c) => {
        expect(c).toBe(client);
        disposeCalls++;
      },
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();
    ws.fireClose(1011, "bridge construction failed");

    // Without the fix, this catch block returned after sendFatalAndClose
    // with no disposeClient call — the client createClient() built leaks.
    expect(disposeCalls).toBe(1);
  });

  it("a throw from registerPeer()/listener wiring after createBridgeConnection succeeds disposes the client and bridge instead of leaking them (tmux-lifecycle-zng.7k0)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let disposeCalls = 0;
    // client.on is a plain method on the instance's prototype, not internally
    // relied on by TmuxClient itself (grep confirms no `this.on(` call site),
    // so overriding it to throw once exercises onHello's registerPeer/wiring
    // catch block without disturbing the client's own setup.
    const originalOn = client.on.bind(client);
    client.on = ((_event: "*", _handler: never) => {
      throw new Error("listener wiring boom");
    }) as typeof client.on;
    const bridge = createWebSocketBridge({
      createClient: () => Promise.resolve(client),
      disposeClient: (c) => {
        expect(c).toBe(client);
        disposeCalls++;
      },
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    // Without the fix, this catch block didn't exist — the throw propagated
    // out of onHello with no disposeClient call and no fatal frame, leaking
    // both the client and the just-constructed bridge.
    const fatal = readJsonFrames(ws).find(
      (f): f is FatalErrorFrame => f.k === "error" && f.fatal === true,
    );
    expect(fatal).toBeDefined();
    expect(fatal?.error.code).toBe("BRIDGE_INTERNAL");
    expect(disposeCalls).toBe(1);

    client.on = originalOn;
    ws.fireClose(1011, "registerPeer/listener wiring failed");
  });

  it("a release that throws during unwind does not block the releases below it on the stack", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let disposeCalls = 0;
    // client.off is pushed onto the release stack right after client.on
    // succeeds, so it is popped FIRST during unwind — above removePeer()
    // and disposeClientSafely, both further down the stack. Making it throw
    // (via attachBytesSink failing, which triggers the catch after client.on
    // already succeeded) proves those two still run despite it.
    const originalOff = client.off.bind(client);
    client.off = ((_event: "*", _handler: never) => {
      throw new Error("client.off boom");
    }) as typeof client.off;
    client.attachBytesSink = (() => {
      throw new Error("attachBytesSink boom");
    }) as typeof client.attachBytesSink;
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => Promise.resolve(client),
      disposeClient: (c) => {
        expect(c).toBe(client);
        disposeCalls++;
      },
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    // Without the fix, client.off's throw aborted unwind() mid-stack:
    // bridge.dispose() and disposeClientSafely (below it on the stack) never
    // ran, and the escaping exception skipped sendFatalAndClose entirely,
    // becoming an unhandled rejection instead of a reported BRIDGE_INTERNAL.
    const fatal = readJsonFrames(ws).find(
      (f): f is FatalErrorFrame => f.k === "error" && f.fatal === true,
    );
    expect(fatal).toBeDefined();
    expect(fatal?.error.code).toBe("BRIDGE_INTERNAL");
    expect(disposeCalls).toBe(1);
    expect(events.find((e) => e.kind === "release-failed")).toBeDefined();

    client.off = originalOff;
    ws.fireClose(1011, "release failed during unwind");
  });

  it("a disposeClient hook that throws surfaces client-dispose-failed instead of an unhandled rejection or a swallowed failure", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => Promise.resolve(client),
      outputHighWatermark: 1,
      outputLowWatermark: 2,
      disposeClient: () => {
        throw new Error("client.dispose boom");
      },
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    // The throw from disposeClient must not skip sendFatalAndClose — the
    // peer still gets a fatal frame and the socket still closes.
    const fatal = readJsonFrames(ws).find(
      (f): f is FatalErrorFrame => f.k === "error" && f.fatal === true,
    );
    expect(fatal).toBeDefined();
    ws.fireClose(1011, "bridge construction failed");

    const failed = events.find((e) => e.kind === "client-dispose-failed");
    expect(failed).toBeDefined();
    if (failed === undefined || failed.kind !== "client-dispose-failed") {
      throw new Error("unreachable");
    }
    expect(failed.message).toMatch(/client.dispose boom/);
  });

  it("createClient failing after the peer already disconnected surfaces as handshake-failure-unreported", async () => {
    const t = createFakeTransport();
    t.feed(STARTUP_GREETING);

    let rejectCreate!: (err: Error) => void;
    const createClientPromise = new Promise<TmuxClient>((_res, rej) => {
      rejectCreate = rej;
    });
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => createClientPromise,
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    // Peer disconnects while createClient() is still in flight — finalize
    // runs now and emits its own connection-closed with no internal failure
    // info (the same window proven in the zng.5 handshake-races tests above).
    ws.fireClose(1006, "abnormal closure");
    events.length = 0;

    // createClient() rejects after finalize already ran. No peer left to
    // notify, no open connection-closed event left to carry it.
    rejectCreate(new Error("tmux spawn failed"));
    await flush();

    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e.kind).toBe("handshake-failure-unreported");
    if (e.kind !== "handshake-failure-unreported") {
      throw new Error("unreachable");
    }
    expect(e.code).toBe("BRIDGE_INTERNAL");
    expect(e.message).toMatch(/tmux spawn failed/);
  });

  it("auth-denied racing a pending fatal from elsewhere surfaces as handshake-failure-unreported instead of being silently dropped", async () => {
    const t = createFakeTransport();
    t.feed(STARTUP_GREETING);

    let resolveAuth!: (r: { ok: false; reason: string }) => void;
    const authPromise = new Promise<{ ok: false; reason: string }>((res) => {
      resolveAuth = res;
    });
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => new TmuxClient(t.transport),
      authenticate: () => authPromise,
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    // Hello #1 commits to "handshaking" and suspends at authenticate().
    ws.feedClient({ k: "hello" });
    await flush();
    // Hello #2 is rejected as a duplicate — the connection's one fatal is
    // now claimed by BRIDGE_PROTOCOL_ERROR, with the real close not yet
    // landed (state stays "handshaking").
    ws.feedClient({ k: "hello" });
    await flush();

    // Hello #1's authenticate() now resolves denied. Without isTearingDown()
    // routing this to its own event, sendFatalAndClose's write-once guard
    // would silently drop the auth-denial with zero signal.
    resolveAuth({ ok: false, reason: "no credentials" });
    await flush();

    const unreported = events.filter(
      (e) => e.kind === "handshake-failure-unreported",
    );
    expect(unreported).toHaveLength(1);
    const u = unreported[0];
    if (u.kind !== "handshake-failure-unreported") {
      throw new Error("unreachable");
    }
    expect(u.code).toBe("BRIDGE_AUTH_DENIED");
    expect(u.message).toMatch(/no credentials/);
  });

  it("createClient succeeding after an unrelated fatal is already pending disposes the client instead of opening the connection", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);

    let resolveCreate!: (c: TmuxClient) => void;
    const createClientPromise = new Promise<TmuxClient>((res) => {
      resolveCreate = res;
    });
    let disposeCalls = 0;
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => createClientPromise,
      disposeClient: () => {
        disposeCalls++;
      },
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    // Hello #1 commits to "handshaking", authenticates (no hook configured),
    // and suspends at createClient().
    ws.feedClient({ k: "hello" });
    await flush();
    // Hello #2 is rejected as a duplicate — the connection's one fatal is now
    // claimed by BRIDGE_PROTOCOL_ERROR, with the real close not yet landed
    // (state stays "handshaking").
    ws.feedClient({ k: "hello" });
    await flush();

    // createClient() now resolves successfully. The old `isClosed()` gate
    // here was false (state never reached "closed"), so the connection
    // would wire itself into "running" and emit a false connection-opened
    // for a connection already fatally sealed. isTearingDown() must gate
    // this instead. [LAW:no-silent-failure]
    resolveCreate(client);
    await flush();

    expect(disposeCalls).toBe(1);
    expect(events.some((e) => e.kind === "connection-opened")).toBe(false);
  });

  it("a second fatal-close before the real close event lands does not overwrite the first's BridgeErrorCode", async () => {
    const t = createFakeTransport();
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => new TmuxClient(t.transport),
      // Never reached: the duplicate-hello fatal below fires first and the
      // write-once guard must block this one from overwriting it.
      authenticate: () => ({ ok: false, reason: "no creds" }),
      onEvent: (ev) => events.push(ev),
    });

    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    // Hello #1 commits synchronously to "handshaking" and suspends at
    // authenticate(). Hello #2, landing in the same synchronous dispatch
    // before that await resolves, is rejected as a duplicate — the first
    // sendFatalAndClose, fixing BRIDGE_PROTOCOL_ERROR as the connection's
    // one fatal BridgeError.
    ws.feedClient({ k: "hello" });
    ws.feedClient({ k: "hello" });
    // Hello #1 then resumes past authenticate() and tries its own
    // sendFatalAndClose(BRIDGE_AUTH_DENIED) — the write-once guard must
    // make this a no-op rather than overwrite the duplicate-hello fatal.
    await flush();

    ws.fireClose(1011, "duplicate hello frame");

    const closed = events.filter((e) => e.kind === "connection-closed");
    expect(closed).toHaveLength(1);
    const c = closed[0];
    if (c.kind !== "connection-closed") throw new Error("unreachable");
    expect(c.errorCode).toBe("BRIDGE_PROTOCOL_ERROR");
  });
});

// ---------------------------------------------------------------------------
// Cross-session layout coverage over the bridge (tmux-server-events-6sp.494)
// ---------------------------------------------------------------------------

describe("WebSocket bridge — cross-session layout coverage", () => {
  it("admits layout disable after held enable authorization without blocking a format subscription", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let allow!: () => void;
    const gate = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const coverage: string[] = [];
    vi.spyOn(client, "enableCrossSessionLayoutChange").mockImplementation(
      async () => {
        coverage.push("enable");
      },
    );
    vi.spyOn(client, "disableCrossSessionLayoutChange").mockImplementation(
      async () => {
        coverage.push("disable");
      },
    );
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authorize: async ({ method }) => {
        if (method === "enableCrossSessionLayoutChange") await gate;
        return { allow: true };
      },
    });
    const socket = createFakeWs();
    void bridge.handleConnection(socket);
    socket.feedClient({ k: "hello" });
    await nextTurn();

    socket.feedClient({
      k: "call",
      id: "enable",
      method: "enableCrossSessionLayoutChange",
      args: [],
    });
    socket.feedClient({
      k: "call",
      id: "disable",
      method: "disableCrossSessionLayoutChange",
      args: [],
    });
    socket.feedClient({
      k: "call",
      id: "subscription",
      method: "subscribeRaw",
      args: ["cross-session-layout", "", "#{pane_id}"],
    });
    await nextTurn();
    expect(coverage).toEqual([]);
    expect(readJsonFrames(socket).filter((f) => f.k === "result")).toEqual([]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain("#{pane_id}");
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await nextTurn();
    expect(readJsonFrames(socket)).toContainEqual(
      expect.objectContaining({ id: "subscription", ok: true }),
    );

    allow();
    await nextTurn();
    expect(coverage).toEqual(["enable", "disable"]);
    expect(readJsonFrames(socket)).toContainEqual(
      expect.objectContaining({ id: "disable", ok: true }),
    );
    socket.fireClose();
  });

  it("keeps a default size call behind held scoped size authorization", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport, { ignoreSize: true });
    t.feed(STARTUP_GREETING);
    let allow!: () => void;
    const gate = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authorize: async ({ method }) => {
        if (method === "sizeClaim") await gate;
        return { allow: true };
      },
    });
    const socket = createFakeWs();
    void bridge.handleConnection(socket);
    socket.feedClient({ k: "hello" });
    await nextTurn();
    socket.feedClient({
      k: "call",
      id: "scoped",
      method: "sizeClaim",
      args: [1, "setWindowSize", 3, 90, 20],
    });
    socket.feedClient({
      k: "call",
      id: "unscoped",
      method: "setWindowSize",
      args: [3, 100, 30],
    });
    await nextTurn();
    expect(t.sent).toEqual([]);

    allow();
    await nextTurn();
    expect(commandOf(t.sent[0])).toBe("refresh-client -C @3:90x20");
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await nextTurn();
    expect(commandOf(t.sent[1])).toBe("refresh-client -C @3:100x30");
    t.feed(replyTo(t.sent[1], [], "end", 2));
    await nextTurn();
    expect(readJsonFrames(socket)).toContainEqual(
      expect.objectContaining({ id: "unscoped", ok: true }),
    );
    socket.fireClose();
  });

  it("delivers decoded events only to the connection that enabled them, and the relay's raw frames to none", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const enable = vi
      .spyOn(client, "enableCrossSessionLayoutChange")
      .mockResolvedValue(undefined);
    const disable = vi
      .spyOn(client, releaseCrossSessionLayout)
      .mockResolvedValue(undefined);
    const bridge = createWebSocketBridge({ createClient: () => client });

    const wsOn = createFakeWs();
    void bridge.handleConnection(wsOn);
    wsOn.feedClient({ k: "hello" });
    const wsOff = createFakeWs();
    void bridge.handleConnection(wsOff);
    wsOff.feedClient({ k: "hello" });
    await flush();

    wsOn.feedClient({
      k: "call",
      id: "en",
      method: "enableCrossSessionLayoutChange",
      args: [],
    });
    // Drain authorization and coverage delivery without counting promise hops.
    await nextTurn();
    const enabled = readJsonFrames(wsOn).find(
      (f): f is ResultOkFrame => f.k === "result" && f.id === "en",
    );
    expect(enabled).toEqual({
      k: "result",
      id: "en",
      ok: true,
      response: null,
    });
    expect(enable).toHaveBeenCalledTimes(1);

    // The relay's own subscription delivery, straight off the wire.
    t.feed(
      "%subscription-changed ttcmjs-cross-session-layout $1 @0 0 %0 : 1:@7,\n",
    );
    // The decoded event the relay emits after fetching the window.
    const change = {
      type: "cross-session-layout-change",
      sessionId: 1,
      windowId: 7,
      ...windowLayoutFields("b25d,80x24,0,0,0", "b25d,80x24,0,0,0", "*"),
    } as const;
    (client as unknown as { emitter: { emit(m: unknown): void } }).emitter.emit(
      change,
    );

    const events = (ws: FakeWs) =>
      readJsonFrames(ws).flatMap((f) => (f.k === "event" ? [f.msg] : []));
    expect(events(wsOn)).toEqual([change]);
    expect(events(wsOff)).toEqual([]);

    // Disconnecting gives the connection's reference back.
    wsOn.fireClose();
    await flush();
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it("records a tmux %error result as a failure in observability, as the client sees it", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    ws.feedClient({ k: "call", id: "x", method: "execute", args: ["bogus"] });
    await flush();
    t.feed(replyTo(t.sent[0], ["unknown command: bogus"], "error", 1));
    await flush();

    const frame = readJsonFrames(ws).find(
      (f) => f.k === "result" && f.id === "x",
    );
    expect(frame).toMatchObject({ ok: false, tmuxError: { success: false } });
    expect(
      events.find((e) => e.kind === "result" && e.id === "x"),
    ).toMatchObject({ ok: false, code: "TMUX_ERROR" });
  });

  it("rejects a cross-session layout event frame missing a payload field", () => {
    const frame = JSON.stringify({
      k: "event",
      msg: { type: "cross-session-layout-change", sessionId: 1 },
    });
    expect(() => parseServerFrame(frame)).toThrow(
      "event.msg(cross-session-layout-change).windowId must be an unsigned 32-bit resource ID",
    );
    const ok = JSON.stringify({
      k: "event",
      msg: {
        type: "cross-session-layout-fetch-failed",
        windowId: 7,
        reason: "gone",
      },
    });
    expect(parseServerFrame(ok)).toMatchObject({ k: "event" });
  });

  it.each([
    ["layout-change", { windowId: 7 }],
    ["cross-session-layout-change", { sessionId: 1, windowId: 7 }],
  ])(
    "derives %s geometry from the raw strings, never from the wire",
    (type, ids) => {
      const fields = windowLayoutFields(
        "b25d,80x24,0,0,0",
        "b25d,80x24,0,0,0",
        "*",
      );
      const frame = (extra: object) =>
        JSON.stringify({ k: "event", msg: { type, ...ids, ...extra } });
      const raw = {
        windowLayout: fields.windowLayout,
        windowVisibleLayout: fields.windowVisibleLayout,
        windowFlags: fields.windowFlags,
      };
      for (const forged of [
        {},
        { layout: { kind: "parsed", panes: [] } },
        { layout: null, visibleLayout: "b25d,80x24,0,0,0" },
      ]) {
        expect(parseServerFrame(frame({ ...raw, ...forged }))).toEqual({
          k: "event",
          msg: { type, ...ids, ...fields },
        });
      }
      const { windowLayout: _omitted, ...missing } = raw;
      expect(() => parseServerFrame(frame(missing))).toThrow(
        /windowLayout must be a string/,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// Reply-stream reports (tmux-server-events-6sp.5z0): a reply block no caller
// took is a fact about the shared tmux stream, so every connection gets it.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — reply-stream reports", () => {
  it("delivers reply-stream reports to both peers in order until a malformed unsolicited guard closes the upstream", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const sockets = [createFakeWs(), createFakeWs()];
    for (const ws of sockets) {
      void bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
    }
    await flush();

    // A hook's reply: tmux wrote it, no caller did (no flag 1).
    t.feed("%begin 7 6 0\nhook ran\n%end 7 6 0\n");
    // A notification whose window id is not a number.
    t.feed("%window-add @x\n");
    // What a run-shell hook prints, outside any block.
    t.feed("'false' returned 1\n");
    // A malformed guard ends the upstream before any later wire messages.
    t.feed("%begin 7 9 0\n%end 7 9\n%window-add @12\n");
    t.feed("%begin 7 10 0\nlate hook\n%end 7 10 0\n");

    for (const ws of sockets) {
      const reports = readJsonFrames(ws).filter((f) => f.k !== "welcome");
      expect(reports).toEqual([
        {
          k: "event",
          msg: { type: "begin", timestamp: 7, commandNumber: 6, flags: 0 },
        },
        {
          k: "event",
          msg: {
            type: "unsolicited-response",
            response: {
              commandNumber: 6,
              timestamp: 7,
              output: ["hook ran"],
              success: true,
            },
          },
        },
        {
          k: "event",
          msg: { type: "end", timestamp: 7, commandNumber: 6, flags: 0 },
        },
        {
          k: "event",
          msg: { type: "protocol-error", kind: "line", line: "%window-add @x" },
        },
        {
          k: "event",
          msg: { type: "unguarded-line", line: "'false' returned 1" },
        },
        {
          k: "event",
          msg: {
            type: "protocol-error",
            kind: "terminator",
            commandNumber: 9,
            line: "%end 7 9",
          },
        },
        {
          k: "event",
          msg: {
            type: "exit",
            reason: 'malformed unsolicited guard terminator: "%end 7 9"',
          },
        },
        expect.objectContaining({
          k: "error",
          error: expect.objectContaining({
            code: "BRIDGE_CLOSED",
            message: expect.stringContaining("%end 7 9"),
          }),
        }),
      ]);
    }
  });

  it("delivers an unreadable %begin's report before the upstream's close", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);
    ws.feedClient({ k: "hello" });
    await flush();

    t.feed("%begin 7 x 1\n");

    // The cause reaches the peer, then tmux's end, then the bridge's fatal.
    const ending = readJsonFrames(ws).flatMap((f) =>
      f.k === "event" ? [f.msg.type] : f.k === "error" ? [f.error.code] : [],
    );
    expect(ending).toEqual(["protocol-error", "exit", "BRIDGE_CLOSED"]);
    expect(readJsonFrames(ws)).toContainEqual({
      k: "event",
      msg: { type: "protocol-error", kind: "begin", line: "%begin 7 x 1" },
    });
  });

  it("parses a reply-stream event frame field by field", () => {
    const frame = (msg: object) => JSON.stringify({ k: "event", msg });
    const response = {
      commandNumber: 6,
      timestamp: 7,
      output: ["hook ran"],
      success: false,
    };
    expect(
      parseServerFrame(frame({ type: "unsolicited-response", response })),
    ).toEqual({ k: "event", msg: { type: "unsolicited-response", response } });
    for (const msg of [
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 9,
        line: "%end 7 9",
      },
      { type: "protocol-error", kind: "begin", line: "%begin 7 x 1" },
      { type: "protocol-error", kind: "line", line: "%window-add @x" },
      { type: "unguarded-line", line: "'false' returned 1" },
    ]) {
      expect(parseServerFrame(frame(msg))).toEqual({ k: "event", msg });
    }

    for (const [msg, error] of [
      [
        { type: "protocol-error", kind: "terminator", commandNumber: 9 },
        /line must be a string/,
      ],
      [
        {
          type: "protocol-error",
          kind: "terminator",
          commandNumber: "9",
          line: "%end",
        },
        /commandNumber must be an unsigned integer/,
      ],
      [
        { type: "protocol-error", kind: "terminator", line: "%end" },
        /commandNumber must be an unsigned integer/,
      ],
      [
        { type: "protocol-error", line: "%end" },
        /kind is not a kind this peer knows/,
      ],
      [
        { type: "protocol-error", kind: "other", line: "%end" },
        /kind is not a kind this peer knows/,
      ],
      [{ type: "unguarded-line" }, /line must be a string/],
      [{ type: "unsolicited-response" }, /response must be an object/],
      [
        {
          type: "unsolicited-response",
          response: { ...response, output: [1] },
        },
        /response\.output must be a string\[\]/,
      ],
      [
        {
          type: "unsolicited-response",
          response: { ...response, success: "yes" },
        },
        /response\.success must be a boolean/,
      ],
    ] as const) {
      expect(() => parseServerFrame(frame(msg))).toThrow(error);
    }
  });

  it("rejects a null result when a method requires a tmux reply", () => {
    const frame = { k: "result", id: "x", ok: true, response: null };
    expect(() => parseResultFrame("execute", frame)).toThrow(
      /result\(execute\)\.response must be an object/,
    );
    expect(() => parseResultFrame("setPaneAction", frame)).toThrow(
      /result\(setPaneAction\)\.response must be an object/,
    );
  });

  it.each([
    ["commandNumber", -1],
    ["commandNumber", 1.5],
    ["commandNumber", Number.MAX_SAFE_INTEGER + 1],
    ["timestamp", -1],
    ["timestamp", 1.5],
    ["timestamp", Number.MAX_SAFE_INTEGER + 1],
  ])("rejects a command result with invalid %s %s", (field, invalid) => {
    const response = {
      commandNumber: 0,
      timestamp: 0,
      output: [],
      success: true,
    };
    const frame = { k: "result", id: "x", ok: true, response };
    expect(parseResultFrame("execute", frame)).toEqual(frame);
    expect(() =>
      parseResultFrame("execute", {
        ...frame,
        response: { ...response, [field]: invalid },
      }),
    ).toThrow(`result(execute).response.${field} must be an unsigned integer`);
  });

  const session = { sessionId: 0, sessionName: "main" };
  const window = {
    ...session,
    windowId: 0,
    windowName: "shell",
    width: 80,
    height: 24,
  };
  it.each([
    [
      "listSessions",
      { ...session, windowCount: 1, attached: false },
      ["sessionId"],
    ],
    ["listWindows", window, ["sessionId", "windowId"]],
    [
      "listPanes",
      {
        ...window,
        paneId: 0,
        process: { state: "empty" },
        startCommand: "",
        title: "",
      },
      ["sessionId", "windowId", "paneId"],
    ],
  ] as const)(
    "keeps ID zero and rejects overflowing IDs in %s results",
    (method, item, ids) => {
      const frame = { k: "result", id: "x", ok: true, response: [item] };
      expect(parseResultFrame(method, frame)).toEqual(frame);
      for (const id of ids) {
        expect(() =>
          parseResultFrame(method, {
            ...frame,
            response: [{ ...item, [id]: 0x100000000 }],
          }),
        ).toThrow(
          `result(${method}).response[0].${id} must be an unsigned 32-bit resource ID`,
        );
      }
    },
  );

  it("parses a result frame's tmuxError as a CommandResponse", () => {
    const tmuxError = {
      commandNumber: 1,
      timestamp: 1,
      output: ["unknown command: bogus"],
      success: false,
    };
    const frame = (e: unknown) => ({
      k: "result",
      id: "x",
      ok: false,
      tmuxError: e,
    });
    const parse = (e: unknown) => parseResultFrame("execute", frame(e));
    expect(parse(tmuxError)).toEqual({
      k: "result",
      id: "x",
      ok: false,
      tmuxError,
    });
    expect(() => parse({ ...tmuxError, output: "unknown" })).toThrow(
      /result\(execute\)\.tmuxError\.output must be a string\[\]/,
    );
    for (const notObject of [null, []]) {
      expect(() => parse(notObject)).toThrow(
        /result\(execute\)\.tmuxError must be an object/,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// tmux-message event frames (tmux-server-events-6sp.faa): every field of
// every message is read off the wire against its type, not admitted by `type`.
// ---------------------------------------------------------------------------

describe("WebSocket client — tmux-message event frames", () => {
  const frame = (msg: object) => JSON.stringify({ k: "event", msg });
  const samples = Object.values(MESSAGE_SAMPLES).filter(
    (m) => !isPaneOutput(m),
  );
  // Derived from the raw layout strings, never read; `exit.reason` is optional.
  const unread = new Set(["type", "layout", "visibleLayout", "reason"]);

  it.each(samples.map((m) => [m.type, m] as const))(
    "parses a %s frame to the message the bridge sent",
    (_type, msg) => {
      expect(parseServerFrame(frame(msg))).toEqual({ k: "event", msg });
    },
  );

  it.each(["begin", "end", "error"] as const)(
    "checks the guard numbers for %s frames",
    (type) => {
      const guard = { type, commandNumber: 0, timestamp: 0, flags: 1 };
      expect(parseServerFrame(frame(guard))).toEqual({
        k: "event",
        msg: guard,
      });
      expect(() =>
        parseServerFrame(frame({ ...guard, commandNumber: -1 })),
      ).toThrow(`event.msg(${type}).commandNumber must be an unsigned integer`);
      expect(() =>
        parseServerFrame(frame({ ...guard, timestamp: 0.5 })),
      ).toThrow(`event.msg(${type}).timestamp must be an unsigned integer`);
    },
  );

  it.each(samples.map((m) => [m.type, m] as const))(
    "rejects a %s frame missing any field, naming it",
    (type, msg) => {
      const fields: Record<string, unknown> = { ...msg };
      for (const field of Object.keys(fields).filter((f) => !unread.has(f))) {
        const { [field]: _dropped, ...missing } = fields;
        expect(() => parseServerFrame(frame(missing))).toThrow(
          `event.msg(${type}).${field} must be`,
        );
      }
    },
  );

  it("keeps zero and null in a subscription event", () => {
    const msg = {
      type: "subscription-changed",
      name: "workspace",
      sessionId: 0,
      windowId: 0,
      windowIndex: 0,
      paneId: null,
      value: "editor",
    };
    expect(parseServerFrame(frame(msg))).toEqual({ k: "event", msg });
  });

  it.each([
    ["paneId", "%3"],
    ["paneId", -1],
    ["paneId", 4294967296],
    ["sessionId", 1.5],
    ["windowId", 4294967296],
    ["windowIndex", -1],
  ])(
    "rejects %s with invalid value %s in a subscription event",
    (field, value) => {
      expect(() =>
        parseServerFrame(
          frame({ ...MESSAGE_SAMPLES["subscription-changed"], [field]: value }),
        ),
      ).toThrow(`event.msg(subscription-changed).${field} must be`);
    },
  );

  it("rejects a mistyped field and drops a field the type does not declare", () => {
    expect(() => parseServerFrame(frame({ type: "exit", reason: 1 }))).toThrow(
      "event.msg(exit).reason must be a string",
    );
    expect(
      parseServerFrame(frame({ type: "window-add", windowId: 1, extra: 2 })),
    ).toEqual({ k: "event", msg: { type: "window-add", windowId: 1 } });
  });
});

// ---------------------------------------------------------------------------
// Upstream close (tmux-server-events-6sp.41l)
//
// The connection's own TmuxClient closing — tmux killed, its transport
// failed, or it was disposed — is a fatal for the WebSocket peer: one fatal
// `error` frame naming the upstream, then the socket closes, so the browser's
// WebSocketTmuxClient reads it through its ordinary onClose path instead of
// sitting `ready` on a dead tmux. `createFakeTransport().transport.close()`
// drives TmuxClient's real close handler (reason "closed"), which emits
// `connection-state { closed, transport-error }` synchronously.
// ---------------------------------------------------------------------------

function connectRunning(
  bridge: ReturnType<typeof createWebSocketBridge>,
  closingPing: ClosingPing = "dropped",
): FakeWs {
  const ws = createFakeWs(closingPing);
  void bridge.handleConnection(ws);
  ws.feedClient({ k: "hello" });
  return ws;
}

function fatalFrames(ws: FakeWs): FatalErrorFrame[] {
  return readJsonFrames(ws).filter(
    (f): f is FatalErrorFrame => f.k === "error" && f.fatal === true,
  );
}

function closedEvents(
  events: BridgeObservabilityEvent[],
): Extract<BridgeObservabilityEvent, { kind: "connection-closed" }>[] {
  return events.filter(
    (
      e,
    ): e is Extract<BridgeObservabilityEvent, { kind: "connection-closed" }> =>
      e.kind === "connection-closed",
  );
}

describe.each<TextShape>(["bytes", "string"])(
  "WebSocket bridge — text delivered as %s",
  (textShape) => {
    it("a call's non-ASCII text reaches tmux as the characters the browser sent", async () => {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      const bridge = createWebSocketBridge({ createClient: () => client });
      const ws = createFakeWs("dropped", textShape);
      void bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
      await flush();

      ws.feedClient({
        k: "call",
        id: "x",
        method: "execute",
        args: ["display-message 'café ✓ 日本'"],
      });
      await flush();
      expect(t.sent.map(commandOf)).toContain("display-message 'café ✓ 日本'");
    });

    it("a peer's non-ASCII close reason is reported as the text it sent", async () => {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      const events: BridgeObservabilityEvent[] = [];
      const bridge = createWebSocketBridge({
        createClient: () => client,
        onEvent: (ev) => events.push(ev),
      });
      const ws = createFakeWs("dropped", textShape);
      void bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
      await flush();

      ws.fireClose(4000, "au revoir — fermé");
      expect(closedEvents(events)).toEqual([
        expect.objectContaining({ code: 4000, reason: "au revoir — fermé" }),
      ]);
    });
  },
);

describe("WebSocket bridge — a text frame's payload", () => {
  it("neither a string nor bytes is a protocol error naming what arrived", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const ws = connectRunning(bridge);
    await flush();

    ws.feedTextPayload(new ArrayBuffer(4));
    expect(fatalFrames(ws)).toEqual([
      {
        k: "error",
        fatal: true,
        error: {
          code: "BRIDGE_PROTOCOL_ERROR",
          message: expect.stringMatching(/ArrayBuffer/) as string,
        },
      },
    ]);
  });
});

describe("WebSocket bridge — a frame kind named by Object.prototype", () => {
  const PROTOTYPE_KINDS = [
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
  ];

  it.each(PROTOTYPE_KINDS)(
    "a server frame of kind %s is a protocol error",
    (k) => {
      expect(() => parseServerFrame(JSON.stringify({ k }))).toThrow(
        `[BRIDGE_PROTOCOL_ERROR] unknown server frame kind: ${k}`,
      );
    },
  );

  it.each(PROTOTYPE_KINDS)(
    "a client frame of kind %s closes the connection with a protocol error",
    async (k) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      const bridge = createWebSocketBridge({ createClient: () => client });
      const ws = connectRunning(bridge);
      await flush();

      ws.feedClient({ k });
      expect(fatalFrames(ws)).toEqual([
        {
          k: "error",
          fatal: true,
          error: {
            code: "BRIDGE_PROTOCOL_ERROR",
            message: `[BRIDGE_PROTOCOL_ERROR] unknown client frame kind: ${k}`,
          },
        },
      ]);
    },
  );
});

describe("WebSocket bridge — upstream close", () => {
  it("reports an upstream write refusal before the transport announces its close", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const ws = connectRunning(
      createWebSocketBridge({ createClient: () => client }),
    );
    await flush();
    t.transport.send = () => ({
      ok: false,
      closing: true,
      reason: "broken pipe",
    });
    ws.feedClient({
      k: "call",
      id: "windows",
      method: "execute",
      args: ["list-windows"],
    });
    await flush();
    expect(readJsonFrames(ws)).toContainEqual(
      expect.objectContaining({
        k: "result",
        id: "windows",
        ok: false,
        error: expect.objectContaining({
          code: "BRIDGE_CLOSED",
          message: expect.stringContaining("broken pipe"),
        }),
      }),
    );
    t.transport.close();
    await flush();
    expect(fatalFrames(ws)).toHaveLength(1);
  });
  it("closes the socket with a fatal naming the upstream; the in-flight call's reply is recorded but never reaches the closing socket", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.feedClient({
      k: "call",
      id: "x",
      method: "execute",
      args: ["list-windows"],
    });
    await flush();
    expect(t.sent.map(commandOf)).toContain("list-windows");
    expect(closedEvents(events)).toHaveLength(0);

    t.transport.close();

    // Synchronously, inside the upstream's connection-state emission.
    expect(events.filter((e) => e.kind === "upstream-closed")).toEqual([
      expect.objectContaining({ reason: "transport-error" }),
    ]);
    expect(fatalFrames(ws)).toEqual([
      {
        k: "error",
        fatal: true,
        error: {
          code: "BRIDGE_CLOSED",
          message: expect.stringMatching(/upstream/) as string,
        },
      },
    ]);
    expect(ws.closeCalls).toEqual([
      { code: 1011, reason: expect.stringMatching(/upstream/) as string },
    ]);
    const framesAtClose = ws.outbound.length;

    // The call TmuxClient rejected is replied to from onCall's continuation,
    // on a later microtask: the socket is already closing, so the result
    // frame is dropped, but the call's outcome is still observable.
    await flush();
    await flush();
    expect(ws.outbound.length).toBe(framesAtClose);
    expect(events.filter((e) => e.kind === "result")).toEqual([
      expect.objectContaining({ id: "x", ok: false, code: "BRIDGE_CLOSED" }),
    ]);

    // The real close event lands; finalize runs once.
    ws.fireClose(1011, ws.closeCalls[0].reason);
    await flush();
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_CLOSED",
        reason: expect.stringMatching(/upstream/) as string,
      }),
    ]);
  });

  it("one shared upstream closing closes every connection on it", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const wsA = connectRunning(bridge);
    const wsB = connectRunning(bridge);
    await flush();
    expect(events.filter((e) => e.kind === "connection-opened")).toHaveLength(
      2,
    );

    t.transport.close();

    for (const ws of [wsA, wsB]) {
      expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
        "BRIDGE_CLOSED",
      ]);
      expect(ws.closeCalls).toHaveLength(1);
      ws.fireClose(1011, ws.closeCalls[0].reason);
    }
    await flush();
    expect(closedEvents(events).map((e) => e.errorCode)).toEqual([
      "BRIDGE_CLOSED",
      "BRIDGE_CLOSED",
    ]);
  });

  it("an upstream closing during drain closes the socket and lets shutdown resolve", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    const shutdown = bridge.shutdown(10_000);
    expect(readJsonFrames(ws).some((f) => f.k === "draining")).toBe(true);

    t.transport.close();
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual(["BRIDGE_CLOSED"]);
    expect(ws.closeCalls).toHaveLength(1);
    ws.fireClose(1011, ws.closeCalls[0].reason);

    const outcome = await Promise.race([
      shutdown.then(() => "resolved"),
      new Promise<string>((r) => setTimeout(() => r("drain deadline"), 200)),
    ]);
    expect(outcome).toBe("resolved");
    expect(closedEvents(events).map((e) => e.errorCode)).toEqual([
      "BRIDGE_CLOSED",
    ]);
  });

  it("an upstream close after another fatal is pending folds into that close instead of adding a second fatal", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    // A second hello on a running connection is a fatal protocol error; it
    // claims the connection's one fatal before the real close has landed.
    ws.feedClient({ k: "hello" });
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);

    t.transport.close();
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);
    expect(ws.closeCalls).toEqual([
      { code: 1011, reason: "duplicate hello frame" },
    ]);
    // The wire keeps the first fatal; the upstream's death is still recorded.
    expect(events.filter((e) => e.kind === "upstream-closed")).toEqual([
      expect.objectContaining({ reason: "transport-error" }),
    ]);

    ws.fireClose(1011, "duplicate hello frame");
    await flush();
    expect(closedEvents(events).map((e) => e.errorCode)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);
  });

  it("never welcomes a client that emitted %exit before the transport closed", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => {
        queueMicrotask(() => t.feed("%exit detached\n"));
        return client;
      },
    });
    const ws = connectRunning(bridge);
    await flush();
    expect(readJsonFrames(ws).some((f) => f.k === "welcome")).toBe(false);
    expect(fatalFrames(ws)[0].error).toMatchObject({
      code: "BRIDGE_CLOSED",
      message: "detached",
    });
    ws.fireClose(1011, "ended");
    client.close();
  });

  it("a shared upstream that already closed before createClient returned it is refused at hello, never opened", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    t.transport.close();
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
      detail: "closed",
    });

    let disposeCalls = 0;
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      disposeClient: () => {
        disposeCalls++;
      },
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    expect(fatalFrames(ws)).toEqual([
      {
        k: "error",
        fatal: true,
        error: {
          code: "BRIDGE_CLOSED",
          message: expect.stringMatching(/upstream/) as string,
        },
      },
    ]);
    expect(ws.closeCalls).toEqual([
      { code: 1011, reason: expect.stringMatching(/upstream/) as string },
    ]);
    expect(readJsonFrames(ws).some((f) => f.k === "welcome")).toBe(false);
    expect(events.some((e) => e.kind === "connection-opened")).toBe(false);
    expect(events.filter((e) => e.kind === "upstream-closed")).toEqual([
      expect.objectContaining({ reason: "transport-error" }),
    ]);
    // The client createClient() handed over was released, not leaked.
    expect(disposeCalls).toBe(1);

    ws.fireClose(1011, ws.closeCalls[0].reason);
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_CLOSED",
        reason: expect.stringMatching(/upstream/) as string,
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Close handshake under the heartbeat (tmux-server-events-6sp.5x2)
//
// sendFatalAndClose issues `ws.close()` and then waits for the peer's close
// frame; a peer that never answers would otherwise hold the connection open
// until something outside the bridge (ws's own closeTimeout, or shutdown's
// drain deadline) tears it down. The heartbeat's pong deadline bounds that
// wait: once a fatal is pending, the next deadline terminates the socket and
// finalize reports the pending fatal, not a second one.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — close handshake under the heartbeat", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const HEARTBEAT = { heartbeatIntervalMs: 1_000, heartbeatTimeoutMs: 500 };

  it.each<ClosingPing>(["dropped", "refused"])(
    "a heartbeat timeout while a fatal is pending terminates the socket and reports that fatal (ping on the closing socket is %s)",
    async (closingPing) => {
      vi.useFakeTimers();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      const events: BridgeObservabilityEvent[] = [];
      const bridge = createWebSocketBridge({
        createClient: () => client,
        onEvent: (ev) => events.push(ev),
        ...HEARTBEAT,
      });
      const ws = connectRunning(bridge, closingPing);
      await flush();

      // A second hello on a running connection is the fatal; the peer never
      // answers the close frame.
      ws.feedClient({ k: "hello" });
      expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
        "BRIDGE_PROTOCOL_ERROR",
      ]);
      expect(ws.closeCalls).toHaveLength(1);
      expect(ws.terminateCalls).toBe(0);
      expect(closedEvents(events)).toHaveLength(0);

      // Next tick pings a closing socket — dropped or refused, no pong can
      // come — and its deadline fires with the fatal still pending.
      await vi.advanceTimersByTimeAsync(
        HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatTimeoutMs,
      );

      expect(ws.terminateCalls).toBe(1);
      // No second fatal frame and no second close: the first fatal stands.
      expect(fatalFrames(ws)).toHaveLength(1);
      expect(ws.closeCalls).toHaveLength(1);
      expect(closedEvents(events)).toEqual([
        expect.objectContaining({
          errorCode: "BRIDGE_PROTOCOL_ERROR",
          reason: expect.stringMatching(/duplicate hello frame/) as string,
          socketEnd: { kind: "terminated", by: "heartbeat" },
        }),
      ]);

      // The close event ws emits after terminate() finds the connection closed.
      ws.fireClose(1006, "");
      expect(closedEvents(events)).toHaveLength(1);
    },
  );

  it("a transport's own close timer winning the race reports the same fatal, not its empty close reason", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.feedClient({ k: "hello" });
    // ws destroys a socket whose peer never answers close() and emits
    // close(1006, "") — an abnormal closure with no reason text.
    ws.fireClose(1006, "");
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        code: 1006,
        errorCode: "BRIDGE_PROTOCOL_ERROR",
        reason: expect.stringMatching(/duplicate hello frame/) as string,
        socketEnd: { kind: "close-event", code: 1006, reason: "" },
      }),
    ]);
  });

  it("a frame delivered after the connection closed opens no close handshake and arms no heartbeat", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = connectRunning(bridge);
    await flush();

    // The peer closes cleanly: finalize runs with no fatal pending, so the
    // write-once guard in sendFatalAndClose would not stop a later fatal.
    ws.fireClose(1000, "bye");
    expect(closedEvents(events)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    // A binary frame and a text frame still in the transport's buffer.
    ws.feedBinary(new Uint8Array([1, 2, 3]));
    ws.feedClient({ k: "hello" });
    expect(fatalFrames(ws)).toHaveLength(0);
    expect(ws.closeCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a live peer that answers pings is never timed out", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = connectRunning(bridge);
    await flush();

    await vi.advanceTimersByTimeAsync(
      2 * (HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatTimeoutMs),
    );

    expect(fatalFrames(ws)).toHaveLength(0);
    expect(ws.closeCalls).toHaveLength(0);
    expect(ws.terminateCalls).toBe(0);
    expect(closedEvents(events)).toHaveLength(0);
  });

  it("a heartbeat timeout on a live connection is the fatal; the next deadline terminates the peer that never answers it", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = connectRunning(bridge);
    await flush();

    // The peer goes silent without closing.
    ws.answersPings = false;
    await vi.advanceTimersByTimeAsync(
      HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatTimeoutMs,
    );

    // First deadline: no fatal pending, so the heartbeat timeout is the
    // fatal and the close handshake opens.
    expect(fatalFrames(ws).map((f) => f.error)).toEqual([
      {
        code: "BRIDGE_CLOSED",
        message: `heartbeat timeout after ${HEARTBEAT.heartbeatTimeoutMs}ms`,
      },
    ]);
    expect(ws.closeCalls).toHaveLength(1);
    expect(ws.terminateCalls).toBe(0);
    expect(closedEvents(events)).toHaveLength(0);

    // Second deadline: the fatal is pending and the peer has not answered
    // the close frame either, so the socket is terminated.
    await vi.advanceTimersByTimeAsync(
      HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatTimeoutMs,
    );
    expect(fatalFrames(ws)).toHaveLength(1);
    expect(ws.terminateCalls).toBe(1);
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_CLOSED",
        reason: expect.stringMatching(
          `heartbeat timeout after ${HEARTBEAT.heartbeatTimeoutMs}ms`,
        ) as string,
        socketEnd: { kind: "terminated", by: "heartbeat" },
      }),
    ]);
  });

  it("a fatal before hello is under the same deadline: the heartbeat is armed by the fatal, not by the handshake", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => new TmuxClient(t.transport),
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);

    // An unknown frame kind before hello is a fatal protocol error.
    ws.feedClient({ k: "not-a-frame" });
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);
    expect(ws.terminateCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(
      HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatTimeoutMs,
    );

    expect(ws.terminateCalls).toBe(1);
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_PROTOCOL_ERROR",
        socketEnd: { kind: "terminated", by: "heartbeat" },
      }),
    ]);
    expect(events.some((e) => e.kind === "connection-opened")).toBe(false);
  });

  it("shutdown's drain deadline reaching a connection with a pending fatal reports that fatal, not the shutdown", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
      ...HEARTBEAT,
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.feedClient({ k: "hello" });
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);

    // The drain deadline is shorter than the heartbeat's, so shutdown's
    // terminate() is the one that reaches this connection.
    const shutdown = bridge.shutdown(100);
    await vi.advanceTimersByTimeAsync(100);
    await shutdown;

    expect(ws.terminateCalls).toBe(1);
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_PROTOCOL_ERROR",
        reason: expect.stringMatching(/duplicate hello frame/) as string,
        socketEnd: { kind: "terminated", by: "shutdown" },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// How the socket ended is a fact apart from why the bridge closed it
// (connection-closed.socketEnd). The same fatal can end with the peer's close
// frame, a socket error, or a forced termination; the reason the peer was
// given stays the one reason connection-closed reports.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — socket end", () => {
  it("the peer's close frame is the socket's close event", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.fireClose(1001, "going away");
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        code: 1001,
        reason: "going away",
        errorCode: undefined,
        socketEnd: { kind: "close-event", code: 1001, reason: "going away" },
      }),
    ]);
  });

  it("a socket error on a live connection is the reason it closed", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.fireError(new Error("read ECONNRESET"));
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        code: undefined,
        errorCode: "BRIDGE_INTERNAL",
        reason: expect.stringMatching(
          /socket error: read ECONNRESET/,
        ) as string,
        socketEnd: { kind: "error", message: "read ECONNRESET" },
      }),
    ]);
  });

  it("a socket error that ends a pending close handshake reports the fatal the peer was given, and the error as how the socket ended", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    ws.feedClient({ k: "hello" });
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);

    // The peer's process dies mid-handshake: ws emits "error", then "close".
    ws.fireError(new Error("read ECONNRESET"));
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_PROTOCOL_ERROR",
        reason: expect.stringMatching(/duplicate hello frame/) as string,
        socketEnd: { kind: "error", message: "read ECONNRESET" },
      }),
    ]);
    ws.fireClose(1006, "");
    expect(closedEvents(events)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Heartbeat cadence is parsed at construction (6sp.lr4).
//
// A timeout no pong could meet used to arm a deadline that fired on the next
// macrotask, closing every peer for "silence" one interval after hello. The
// bridge now refuses the option when it is built, naming it and its value;
// `0` stays the interval's documented off switch.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — heartbeat options are parsed at construction", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function build(opts: {
    heartbeatIntervalMs?: number;
    heartbeatTimeoutMs?: number;
  }): () => unknown {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    return () => createWebSocketBridge({ createClient: () => client, ...opts });
  }

  it("heartbeatTimeoutMs: 0 throws BRIDGE_INVALID_ARG naming the option and value", () => {
    const fn = build({ heartbeatTimeoutMs: 0 });
    expect(fn).toThrow(BridgeError);
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("heartbeatTimeoutMs (0) must be");
  });

  it("a negative heartbeatIntervalMs throws naming the option, the value, and the off switch", () => {
    const fn = build({ heartbeatIntervalMs: -1 });
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("heartbeatIntervalMs (-1) must be 0 (heartbeat off) or");
  });

  it("heartbeatIntervalMs: 0 constructs, and a running connection is never pinged or timed out", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      createClient: () => client,
      heartbeatIntervalMs: 0,
      heartbeatTimeoutMs: 500,
    });
    const ws = connectRunning(bridge);
    const pings = vi.spyOn(ws, "ping");
    await flush();
    expect(readJsonFrames(ws).map((f) => f.k)).toEqual(["welcome"]);

    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(pings).not.toHaveBeenCalled();
    expect(ws.closeCalls).toHaveLength(0);
    expect(ws.terminateCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Call limits and the drain bound are parsed at the same border (6sp.1lh). A
// request timeout no reply could meet used to fail every call with
// BRIDGE_TIMEOUT one macrotask after dispatch, reading as a slow tmux; a cap of
// 0 refused every call as "max in-flight exceeded". The rate limit is parsed
// there too (6sp.lgw): a negative window evicted every entry so the limit never
// fired, NaN refused every call once the window filled, and a cap of 0 refused
// the first. All now fail when the bridge is built, naming the option and its
// value.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — call limits are parsed at construction", () => {
  function build(opts: {
    requestTimeoutMs?: number;
    maxInflight?: number;
    rateLimit?: { maxCalls: number; windowMs: number };
  }): () => unknown {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    return () => createWebSocketBridge({ createClient: () => client, ...opts });
  }

  it("requestTimeoutMs: 0 throws BRIDGE_INVALID_ARG naming the option and value", () => {
    const fn = build({ requestTimeoutMs: 0 });
    expect(fn).toThrow(BridgeError);
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("requestTimeoutMs (0) must be an integer number of ms");
  });

  it("a fractional requestTimeoutMs throws naming the option and value", () => {
    const fn = build({ requestTimeoutMs: 0.5 });
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("requestTimeoutMs (0.5) must be");
  });

  it("maxInflight: 0 throws BRIDGE_INVALID_ARG naming the option and value", () => {
    const fn = build({ maxInflight: 0 });
    expect(fn).toThrow(BridgeError);
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("maxInflight (0) must be an integer >= 1");
  });

  it("rateLimit.maxCalls: 0 throws BRIDGE_INVALID_ARG naming the field and value", () => {
    const fn = build({ rateLimit: { maxCalls: 0, windowMs: 1000 } });
    expect(fn).toThrow(BridgeError);
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("rateLimit.maxCalls (0) must be an integer >= 1");
  });

  it("a negative rateLimit.windowMs throws BRIDGE_INVALID_ARG naming the field and value", () => {
    const fn = build({ rateLimit: { maxCalls: 10, windowMs: -1 } });
    expect(fn).toThrow(BridgeError);
    expect(fn).toThrow(/BRIDGE_INVALID_ARG/);
    expect(fn).toThrow("rateLimit.windowMs (-1) must be an integer >= 1");
  });

  it("a rateLimit.windowMs past the timer range builds: the window is never a timer delay", () => {
    const thirtyDaysMs = 30 * 24 * 3600 * 1000;
    expect(
      build({ rateLimit: { maxCalls: 1000, windowMs: thirtyDaysMs } }),
    ).not.toThrow();
  });

  it("NaN in either rateLimit field throws naming the field", () => {
    expect(build({ rateLimit: { maxCalls: NaN, windowMs: 1000 } })).toThrow(
      "rateLimit.maxCalls (NaN) must be",
    );
    expect(build({ rateLimit: { maxCalls: 10, windowMs: NaN } })).toThrow(
      "rateLimit.windowMs (NaN) must be",
    );
  });

  it("shutdown(0) rejects with BRIDGE_INVALID_ARG naming drainMs, and tells no peer to drain", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const ws = connectRunning(bridge);
    await flush();

    const rejection = bridge.shutdown(0);
    await expect(rejection).rejects.toThrow(BridgeError);
    await expect(rejection).rejects.toThrow(/BRIDGE_INVALID_ARG/);
    await expect(rejection).rejects.toThrow(
      "drainMs (0) must be an integer number of ms",
    );
    expect(readJsonFrames(ws).map((f) => f.k)).toEqual(["welcome"]);
    expect(ws.terminateCalls).toBe(0);
    // The bridge is not draining: a new connection is still accepted.
    const later = connectRunning(bridge);
    await flush();
    expect(readJsonFrames(later).map((f) => f.k)).toEqual(["welcome"]);
  });
});

// ---------------------------------------------------------------------------
// Shutdown owns one drain. A later call joins it, and a peer is terminated
// only at the deadline its `draining` frame named, whichever order shutdown
// calls and handshakes land in.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function drainingDeadlines(ws: FakeWs): number[] {
    return readJsonFrames(ws)
      .filter((f) => f.k === "draining")
      .map((f) => f.deadlineMs);
  }

  function shutdownEvents(
    events: BridgeObservabilityEvent[],
  ): BridgeObservabilityEvent[] {
    return events.filter((e) => e.kind === "shutdown-requested");
  }

  it("a second shutdown with a shorter drain joins the first: the peer keeps the deadline it was told", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    const startedAt = Date.now();
    const first = bridge.shutdown(30_000);
    const second = bridge.shutdown(1_000);
    let settled = 0;
    void first.then(() => settled++);
    void second.then(() => settled++);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(ws.terminateCalls).toBe(0);
    expect(settled).toBe(0);
    expect(drainingDeadlines(ws)).toEqual([startedAt + 30_000]);
    expect(shutdownEvents(events)).toEqual([
      {
        kind: "shutdown-requested",
        drainMs: 30_000,
        deadlineMs: startedAt + 30_000,
        joined: false,
      },
      {
        kind: "shutdown-requested",
        drainMs: 1_000,
        deadlineMs: startedAt + 30_000,
        joined: true,
      },
    ]);

    await vi.advanceTimersByTimeAsync(28_500);
    await Promise.all([first, second]);
    expect(ws.terminateCalls).toBe(1);
    expect(settled).toBe(2);
  });

  it("a shutdown called from the first one's onEvent joins it", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    let reentered: Promise<void> | undefined;
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => {
        events.push(ev);
        if (ev.kind === "shutdown-requested" && !ev.joined) {
          reentered = bridge.shutdown(1_000);
        }
      },
    });
    const ws = connectRunning(bridge);
    await flush();

    const startedAt = Date.now();
    const first = bridge.shutdown(30_000);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(ws.terminateCalls).toBe(0);
    expect(shutdownEvents(events)).toEqual([
      expect.objectContaining({
        joined: false,
        deadlineMs: startedAt + 30_000,
      }),
      expect.objectContaining({ joined: true, deadlineMs: startedAt + 30_000 }),
    ]);
    expect(drainingDeadlines(ws)).toEqual([startedAt + 30_000]);

    await vi.advanceTimersByTimeAsync(28_500);
    await Promise.all([first, reentered]);
    expect(ws.terminateCalls).toBe(1);
  });

  it("an illegal drainMs rejects while a drain is in flight, and leaves that drain as it was", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    const ws = connectRunning(bridge);
    await flush();

    const first = bridge.shutdown(30_000);
    await expect(bridge.shutdown(0)).rejects.toThrow(/BRIDGE_INVALID_ARG/);
    expect(shutdownEvents(events)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    expect(ws.terminateCalls).toBe(1);
  });

  it("a peer whose handshake is in flight when the drain starts is welcomed, told the drain's deadline, and terminated at it", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    let resolveAuth!: (r: { ok: true; identity: undefined }) => void;
    const bridge = createWebSocketBridge({
      createClient: () => client,
      authenticate: () =>
        new Promise<{ ok: true; identity: undefined }>((res) => {
          resolveAuth = res;
        }),
    });
    const ws = connectRunning(bridge);
    await flush();

    const startedAt = Date.now();
    const shutdown = bridge.shutdown(30_000);
    resolveAuth({ ok: true, identity: undefined });
    await flush();

    expect(readJsonFrames(ws).map((f) => f.k)).toEqual(["welcome", "draining"]);
    expect(drainingDeadlines(ws)).toEqual([startedAt + 30_000]);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await shutdown;
    expect(ws.terminateCalls).toBe(1);
  });

  it("a socket whose hello arrives after the drain started is welcomed, told the drain's deadline, and terminated at it", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const ws = createFakeWs();
    void bridge.handleConnection(ws);

    const startedAt = Date.now();
    const shutdown = bridge.shutdown(30_000);
    ws.feedClient({ k: "hello" });
    await flush();

    expect(readJsonFrames(ws).map((f) => f.k)).toEqual(["welcome", "draining"]);
    expect(drainingDeadlines(ws)).toEqual([startedAt + 30_000]);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await shutdown;
    expect(ws.terminateCalls).toBe(1);
  });

  it("a drain whose peers all close settles then, before the deadline, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const ws = connectRunning(bridge);
    await flush();

    let settled = false;
    void bridge.shutdown(30_000).then(() => {
      settled = true;
    });
    ws.fireClose(1001);
    await vi.advanceTimersByTimeAsync(0);

    expect(settled).toBe(true);
    expect(ws.terminateCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a socket refused during the drain that never answers the close frame is terminated at the drain's deadline", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => client,
      onEvent: (ev) => events.push(ev),
    });
    // A running peer holds the drain open until its deadline.
    const running = connectRunning(bridge);
    await flush();

    const shutdown = bridge.shutdown(1_000);
    // The fake's close() fires no close event: this peer never answers.
    const refused = createFakeWs();
    void bridge.handleConnection(refused);

    expect(fatalFrames(refused).map((f) => f.error.code)).toEqual([
      "BRIDGE_CLOSED",
    ]);
    expect(refused.closeCalls).toEqual([
      { code: 1001, reason: "bridge is shutting down" },
    ]);
    expect(refused.terminateCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(1_000);
    await shutdown;

    expect(running.terminateCalls).toBe(1);
    expect(refused.terminateCalls).toBe(1);
    expect(closedEvents(events)).toContainEqual(
      expect.objectContaining({
        errorCode: "BRIDGE_CLOSED",
        reason: expect.stringMatching(/bridge is shutting down/) as string,
        socketEnd: { kind: "terminated", by: "shutdown" },
      }),
    );
  });

  it("a socket refused during the drain holds it open for its close handshake after every earlier peer has closed", async () => {
    vi.useFakeTimers();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({ createClient: () => client });
    const running = connectRunning(bridge);
    await flush();

    let settled = false;
    const shutdown = bridge.shutdown(1_000).then(() => {
      settled = true;
    });
    const refused = createFakeWs();
    void bridge.handleConnection(refused);

    running.fireClose(1001, "");
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(refused.terminateCalls).toBe(0);

    refused.fireClose(1001, "");
    await shutdown;
    expect(refused.terminateCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a socket refused after the drain settled that never answers the close frame is terminated after one heartbeat cycle", async () => {
    vi.useFakeTimers();
    const events: BridgeObservabilityEvent[] = [];
    const bridge = createWebSocketBridge({
      createClient: () => {
        throw new Error("a refused socket builds no client");
      },
      onEvent: (ev) => events.push(ev),
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 500,
    });
    await bridge.shutdown(1_000);

    const refused = createFakeWs();
    void bridge.handleConnection(refused);
    expect(refused.closeCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_500);

    expect(refused.terminateCalls).toBe(1);
    expect(closedEvents(events)).toEqual([
      expect.objectContaining({
        errorCode: "BRIDGE_CLOSED",
        socketEnd: { kind: "terminated", by: "heartbeat" },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// A connection whose close is decided reads no more frames. `ws` still emits
// `message` on a CLOSING socket, so a hello that lands after the fatal would
// otherwise authenticate and build a client for a socket already told to go.
// ---------------------------------------------------------------------------

describe("WebSocket bridge — frames after a pending fatal", () => {
  // The fatal starts the heartbeat and the fake never fires `close`, so each
  // test runs on fake timers that afterEach discards.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function countingBridge(): {
    bridge: ReturnType<typeof createWebSocketBridge>;
    counts: { authenticate: number; createClient: number };
  } {
    const counts = { authenticate: 0, createClient: 0 };
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createWebSocketBridge({
      authenticate: () => {
        counts.authenticate++;
        return { ok: true, identity: undefined };
      },
      createClient: () => {
        counts.createClient++;
        return client;
      },
    });
    return { bridge, counts };
  }

  it("a hello on a socket refused by the drain authenticates nothing and builds no client", async () => {
    const { bridge, counts } = countingBridge();
    void bridge.shutdown(1_000);
    const refused = createFakeWs();
    void bridge.handleConnection(refused);

    refused.feedClient({ k: "hello" });
    await flush();

    expect(counts).toEqual({ authenticate: 0, createClient: 0 });
    expect(readJsonFrames(refused).map((f) => f.k)).toEqual(["error"]);
  });

  it("a hello after a pre-hello fatal authenticates nothing and builds no client", async () => {
    const { bridge, counts } = countingBridge();
    const ws = createFakeWs();
    void bridge.handleConnection(ws);

    ws.feedBinary(new Uint8Array([1]));
    ws.feedClient({ k: "hello" });
    await flush();

    expect(counts).toEqual({ authenticate: 0, createClient: 0 });
    expect(fatalFrames(ws).map((f) => f.error.code)).toEqual([
      "BRIDGE_PROTOCOL_ERROR",
    ]);
  });
});

describe("WebSocket bridge — connection identity", () => {
  interface User {
    readonly user: string;
  }

  it("the identity authenticate() attaches reaches createClient, authorize and the call event as the app's own type", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const seen: string[] = [];
    const bridge = createWebSocketBridge({
      // A hook that reads its request, written inline before the hooks that
      // read the identity: the order TypeScript infers it in.
      authenticate: (req) => ({
        ok: true,
        identity: { user: req.url ?? "ada" },
      }),
      createClient: (ctx) => {
        seen.push(`createClient:${ctx.identity.user}`);
        return client;
      },
      authorize: (req) => {
        seen.push(`authorize:${req.identity.user}`);
        return { allow: false, reason: "denied" };
      },
      onEvent: (ev) => {
        if (ev.kind === "call") seen.push(`call:${ev.identity?.user}`);
      },
    });
    const ws = connectRunning(bridge);
    await flush();
    ws.feedClient({ k: "call", id: "1", method: "execute", args: ["x"] });
    await flush();

    expect(seen).toEqual(["createClient:ada", "authorize:ada", "call:ada"]);
  });

  it("a bridge without authenticate accepts the connection with no identity", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const identities: undefined[] = [];
    const bridge = createWebSocketBridge({
      createClient: (ctx) => {
        identities.push(ctx.identity);
        return client;
      },
    });
    const ws = connectRunning(bridge);
    await flush();

    expect(identities).toEqual([undefined]);
    expect(readJsonFrames(ws).some((f) => f.k === "welcome")).toBe(true);
  });

  it("a bridge without authenticate calls the caller's own options object, class methods and all", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    class Hooks {
      readonly created: TmuxClient[] = [];
      createClient(): TmuxClient {
        this.created.push(client);
        return client;
      }
    }
    const hooks = new Hooks();
    const ws = connectRunning(createWebSocketBridge(hooks));
    await flush();

    expect(hooks.created).toEqual([client]);
    expect(readJsonFrames(ws).some((f) => f.k === "welcome")).toBe(true);
  });

  it("an authenticate written as a class method is called on its own object", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    class Hooks {
      readonly user = "ada";
      readonly seen: string[] = [];
      authenticate(): AuthResult<User> {
        return { ok: true, identity: { user: this.user } };
      }
      createClient(ctx: { readonly identity: User }): TmuxClient {
        this.seen.push(ctx.identity.user);
        return client;
      }
    }
    const hooks = new Hooks();
    connectRunning(createWebSocketBridge(hooks));
    await flush();

    expect(hooks.seen).toEqual(["ada"]);
  });

  it("a named identity type reaches a hook listed before authenticate", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const seen: string[] = [];
    const bridge = createWebSocketBridge<User>({
      createClient: (ctx) => {
        seen.push(ctx.identity.user);
        return client;
      },
      authenticate: (req) => ({
        ok: true,
        identity: { user: req.url ?? "ada" },
      }),
    });
    connectRunning(bridge);
    await flush();

    expect(seen).toEqual(["ada"]);
  });

  it("an identity type is only reachable through an authenticate that attaches it", () => {
    const createClient = (): TmuxClient => {
      throw new Error("never called");
    };
    // @ts-expect-error authenticate is required once an identity is named
    const unauthenticated: WebSocketBridgeOptions<User> = { createClient };
    // @ts-expect-error an accept names the identity it attaches
    const anonymousAccept: Authenticate<User> = () => ({ ok: true });
    expect([unauthenticated, anonymousAccept]).toHaveLength(2);
  });
});

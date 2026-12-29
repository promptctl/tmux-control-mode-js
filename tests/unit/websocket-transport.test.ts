// tests/unit/websocket-transport.test.ts
// Behavior-level tests for the thin WebSocket TmuxTransport adapter.
// Uses an in-memory fake satisfying BrowserWebSocketLike — no `ws` dep,
// no real socket. The fake's only job is to invert the event direction so
// the test can drive what would normally arrive from a relay.

import { websocketTransport } from "../../src/connectors/websocket/transport.js";
import {
  parseClientFrame,
  parseServerFrame,
  BridgeProtocolError,
} from "../../src/connectors/websocket/protocol.js";
import { FakeWebSocket } from "./_helpers/websocket-fake.js";
import { TmuxClient } from "../../src/client.js";
import { TransportClosedError } from "../../src/errors.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { captureHostErrors } from "./_helpers/host-errors.js";

function createFake(): FakeWebSocket {
  return new FakeWebSocket();
}

describe("websocketTransport", () => {
  it("sets binaryType to 'arraybuffer' on construction", () => {
    const ws = createFake();
    websocketTransport(ws);
    expect(ws.binaryType).toBe("arraybuffer");
  });

  it("LF-terminates outbound commands", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    t.send("list-sessions");
    expect(ws.sent).toEqual(["list-sessions\n"]);
  });

  it("does not double-LF an already-terminated command", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    t.send("kill-server\n");
    expect(ws.sent).toEqual(["kill-server\n"]);
  });

  it("send on an open socket reports acceptance", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    expect(t.send("list-sessions")).toEqual({ ok: true });
  });

  it("send while the socket is not open refuses instead of throwing", () => {
    const ws = createFake();
    ws.readyState = 0; // CONNECTING — a real ws.send here throws InvalidStateError
    const t = websocketTransport(ws);
    // Still connecting has lost nothing: the refusal is not the transport ending.
    expect(t.send("list-sessions")).toEqual({
      ok: false,
      reason: "websocket not open (readyState 0)",
      closing: false,
    });
    expect(ws.sent).toEqual([]);
  });

  it("send while the socket is closing refuses as the transport ending", () => {
    const ws = createFake();
    ws.readyState = 2; // CLOSING — the close event is guaranteed to follow
    const t = websocketTransport(ws);
    expect(t.send("list-sessions")).toEqual({
      ok: false,
      reason: "websocket not open (readyState 2)",
      closing: true,
    });
    expect(ws.sent).toEqual([]);
  });

  it("send after the close event refuses with the close reason", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    ws.emitClose(1006, "abnormal");
    expect(t.send("list-sessions")).toEqual({
      ok: false,
      reason: "transport closed: abnormal",
      closing: true,
    });
    expect(ws.sent).toEqual([]);
  });

  it("a synchronous throw from the socket's send becomes a typed refusal", () => {
    const ws = createFake();
    ws.send = () => {
      throw new Error("clone failure");
    };
    const t = websocketTransport(ws);
    expect(t.send("list-sessions")).toEqual({
      ok: false,
      reason: "websocket send failed: clone failure",
      closing: true,
    });
  });

  it("a send throw closes the socket, and the close reports the send failure", () => {
    const ws = createFake();
    ws.send = () => {
      throw new Error("clone failure");
    };
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    t.send("list-sessions");
    // The refusal promised a close; the socket it gave up on must close.
    expect(ws.closed).toBe(true);
    // A locally initiated close carries no code from the peer (1005); the
    // reason the transport gave the socket up for is what onClose reports.
    ws.emitClose(1005, "");
    expect(reasons).toEqual(["websocket send failed: clone failure"]);
  });

  it("a caught send throw is remembered — a later send refuses without calling ws.send again", () => {
    const ws = createFake();
    let calls = 0;
    ws.send = () => {
      calls++;
      throw new Error("clone failure");
    };
    const t = websocketTransport(ws);
    t.send("list-sessions");
    expect(t.send("list-sessions")).toEqual({
      ok: false,
      reason: "websocket send failed: clone failure",
      closing: true,
    });
    expect(calls).toBe(1);
  });

  it("forwards string message frames verbatim to onData callbacks", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const chunks: string[] = [];
    t.onData((c) => chunks.push(c));
    ws.emitMessage("%begin 1 2 1\n");
    ws.emitMessage("%output %1 hello\n");
    expect(chunks).toEqual(["%begin 1 2 1\n", "%output %1 hello\n"]);
  });

  it("decodes ArrayBuffer message frames byte-faithfully", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const chunks: string[] = [];
    t.onData((c) => chunks.push(c));
    // Include 0x80–0x9F (windows-1252 landmine range): TextDecoder("latin1")
    // remaps those bytes; bytesToLatin1 must preserve them 1:1.
    const bytes = new Uint8Array([0x25, 0x6f, 0x75, 0x74, 0x80, 0x9f, 0x0a]);
    ws.emitMessage(bytes.buffer);
    expect(chunks).toEqual(["%out\x80\x9f\n"]);
  });

  it("decodes typed-array message frames byte-faithfully", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const chunks: string[] = [];
    t.onData((c) => chunks.push(c));
    const bytes = new TextEncoder().encode("%session-changed $0 main\n");
    ws.emitMessage(bytes); // Uint8Array, not the underlying ArrayBuffer
    expect(chunks).toEqual(["%session-changed $0 main\n"]);
  });

  it("delivers data to every peer active at frame entry when an earlier peer throws", () => {
    const ws = createFake();
    const transport = websocketTransport(ws);
    const seen: string[] = [];
    const fault = new Error("raw listener");
    transport.onData((chunk) => {
      if (chunk !== "first") return;
      transport.onData((next) => seen.push("late:" + next));
      throw fault;
    });
    transport.onData((chunk) => seen.push("peer:" + chunk));

    const errors = captureHostErrors(() => {
      ws.emitMessage("first");
      ws.emitMessage("second");
    });

    expect(seen).toEqual(["peer:first", "peer:second", "late:second"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(fault);
  });

  it("settles the client and replays the first close reason despite earlier and late faults", async () => {
    const ws = createFake();
    const transport = websocketTransport(ws);
    const firstFault = new Error("first close listener");
    const nestedFault = new Error("during dispatch replay");
    const lateFault = new Error("late replay");
    const seen: string[] = [];

    transport.onClose((reason) => {
      seen.push("first:" + reason);
      transport.onClose((reason) => {
        seen.push("nested:" + reason);
        throw nestedFault;
      });
      throw firstFault;
    });
    const client = new TmuxClient(transport);
    client.on("exit", (event) => seen.push("client:" + event.reason));
    transport.onClose((reason) => seen.push("peer:" + reason));
    ws.emitMessage(STARTUP_GREETING);
    const pending = expect(
      client.execute("list-windows"),
    ).rejects.toBeInstanceOf(TransportClosedError);

    const errors = captureHostErrors(() => {
      ws.emitClose(1006, "lost link");
      ws.emitClose(1000);
      transport.onClose((reason) => {
        seen.push("late:" + reason);
        throw lateFault;
      });
      seen.push("returned");
    });

    expect(client.connectionState.status).toBe("closed");
    await pending;
    expect(seen).toEqual([
      "first:lost link",
      "nested:lost link",
      "client:lost link",
      "peer:lost link",
      "late:lost link",
      "returned",
    ]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toBe(nestedFault);
    expect(errors[1]).toBe(firstFault);
    expect(errors[2]).toBe(lateFault);
  });

  it("a normal closure (1000, no reason) yields undefined — a clean exit, not a transport error", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    let captured: string | undefined = "unset";
    t.onClose((r) => {
      captured = r;
    });
    ws.emitClose(1000, "");
    expect(captured).toBeUndefined();
    // The post-close refusal likewise reads as a plain clean close.
    expect(t.send("x")).toEqual({
      ok: false,
      reason: "transport closed",
      closing: true,
    });
  });

  it("close event with no reason but a code surfaces the code", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    let captured: string | undefined = "unset";
    t.onClose((r) => {
      captured = r;
    });
    ws.emitClose(1001);
    expect(captured).toBe("code 1001");
  });

  it("close event with no code and no reason yields undefined", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    let called = false;
    let captured: string | undefined = "unset";
    t.onClose((r) => {
      called = true;
      captured = r;
    });
    ws.emitClose();
    expect(called).toBe(true);
    expect(captured).toBeUndefined();
  });

  it("error alone does not dispatch onClose — close is the sole dispatcher per spec", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    ws.emitError();
    expect(reasons).toEqual([]);
  });

  it("error followed by close surfaces the close event's own reason, not the generic error string", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    ws.emitError();
    ws.emitClose(1006, "abnormal closure");
    expect(reasons).toEqual(["abnormal closure"]);
  });

  it("error followed by a close with only a code surfaces the code, not the generic error string", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    ws.emitError();
    ws.emitClose(1006);
    expect(reasons).toEqual(["code 1006"]);
  });

  it("error followed by a close with no code and no reason falls back to the generic error string", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    ws.emitError();
    ws.emitClose();
    expect(reasons).toEqual(["websocket error"]);
  });

  it("error followed by an explicit normal closure (code 1000) stays a clean exit — the explicit code is not overridden by the vaguer error flag", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    ws.emitError();
    ws.emitClose(1000, "");
    expect(reasons).toEqual([undefined]);
  });

  it("a socket already CLOSED at construction synthesizes a close dispatch — onClose is not orphaned", () => {
    const ws = createFake();
    ws.readyState = 3; // CLOSED — simulates dying before this adapter attached listeners
    const t = websocketTransport(ws);
    const reasons: (string | undefined)[] = [];
    t.onClose((r) => reasons.push(r));
    expect(reasons).toEqual(["websocket already closed"]);
  });

  it("close() closes the underlying socket", () => {
    const ws = createFake();
    const t = websocketTransport(ws);
    expect(ws.closed).toBe(false);
    t.close();
    expect(ws.closed).toBe(true);
  });

  it("ignores unknown message data shapes (e.g. null) by emitting empty string", () => {
    // Defensive at a real trust boundary: a misbehaving relay sending null
    // shouldn't crash the transport. Empty chunk is a no-op for the parser.
    const ws = createFake();
    const t = websocketTransport(ws);
    const chunks: string[] = [];
    t.onData((c) => chunks.push(c));
    ws.emitMessage(null);
    expect(chunks).toEqual([""]);
  });
});

// ---------------------------------------------------------------------------
// parseServerFrame — event type discriminator validation
// ---------------------------------------------------------------------------

describe("parseServerFrame — event type validation", () => {
  const welcomeFrame = JSON.stringify({
    k: "welcome",
    limits: {
      requestTimeoutMs: 5000,
      heartbeatIntervalMs: 30000,
      maxInflight: 4,
    },
  });

  it("accepts a valid event frame with known type", () => {
    const frame = parseServerFrame(
      JSON.stringify({ k: "event", msg: { type: "sessions-changed" } }),
    );
    expect(frame.k).toBe("event");
  });

  it.each(["begin", "end", "error"])("rejects invalid %s flags", (type) => {
    const msg = { type, timestamp: 1, commandNumber: 1, flags: 7 };
    expect(() => parseServerFrame(JSON.stringify({ k: "event", msg }))).toThrow(
      BridgeProtocolError,
    );
  });

  it("rejects event frame with unknown msg.type", () => {
    const fn = (): unknown =>
      parseServerFrame(JSON.stringify({ k: "event", msg: { type: "bogus" } }));
    expect(fn).toThrow(BridgeProtocolError);
    expect(fn).toThrow(/event\.msg\.type is not a type this peer knows: /);
  });

  it("rejects event frame with non-string msg.type", () => {
    const fn = (): unknown =>
      parseServerFrame(JSON.stringify({ k: "event", msg: { type: 42 } }));
    expect(fn).toThrow(BridgeProtocolError);
    expect(fn).toThrow(/event\.msg\.type is not a type this peer knows: /);
  });

  it("rejects event frame with missing msg.type", () => {
    const fn = (): unknown =>
      parseServerFrame(JSON.stringify({ k: "event", msg: {} }));
    expect(fn).toThrow(BridgeProtocolError);
    expect(fn).toThrow(/event\.msg\.type is not a type this peer knows: /);
  });

  it("still parses non-event frames (welcome) without change", () => {
    const frame = parseServerFrame(welcomeFrame);
    expect(frame.k).toBe("welcome");
  });
});

describe("WebSocket handshake extensions", () => {
  const welcome = {
    k: "welcome",
    limits: { requestTimeoutMs: 5000, heartbeatIntervalMs: 0, maxInflight: 4 },
  };

  it("reads optional flow facts without requiring them from old peers", () => {
    const outputFlow = { paused: [7], off: [7, 8], noOutput: true };
    expect(parseServerFrame(JSON.stringify(welcome))).toEqual(welcome);
    expect(
      parseServerFrame(JSON.stringify({ ...welcome, outputFlow })),
    ).toEqual({
      ...welcome,
      outputFlow,
    });
  });

  it.each([
    [null, "welcome.outputFlow"],
    [{ paused: [-1], off: [], noOutput: false }, "welcome.outputFlow.paused"],
    [
      { paused: [], off: [0x100000000], noOutput: true },
      "welcome.outputFlow.off",
    ],
    [{ paused: [], off: [], noOutput: "yes" }, "welcome.outputFlow.noOutput"],
  ])("rejects malformed flow facts %j", (outputFlow, field) => {
    expect(() =>
      parseServerFrame(JSON.stringify({ ...welcome, outputFlow })),
    ).toThrow(field);
  });

  it("accepts only an affirmative opt-in to extended binary output", () => {
    const oldHello = { k: "hello" };
    const hello = { ...oldHello, extendedOutput: true };
    expect(parseClientFrame(JSON.stringify(oldHello))).toEqual(oldHello);
    expect(parseClientFrame(JSON.stringify(hello))).toEqual(hello);
    expect(() =>
      parseClientFrame(JSON.stringify({ ...hello, extendedOutput: "true" })),
    ).toThrow("hello.extendedOutput");
  });
});

// ---------------------------------------------------------------------------
// parseServerFrame — welcome.limits.heartbeatIntervalMs is stamped at the
// wire (6sp.lr4): the client runs its own probe at the server's advertised
// period, so a period no timer honors is a protocol fault, not a silently
// disabled heartbeat.
// ---------------------------------------------------------------------------

describe("parseServerFrame — welcome heartbeat interval", () => {
  function welcome(heartbeatIntervalMs: number): string {
    return JSON.stringify({
      k: "welcome",
      limits: { requestTimeoutMs: 5000, heartbeatIntervalMs, maxInflight: 4 },
    });
  }

  it("accepts 0 as the server's heartbeat being off", () => {
    const frame = parseServerFrame(welcome(0));
    expect(frame.k).toBe("welcome");
    if (frame.k !== "welcome") return;
    expect(frame.limits.heartbeatIntervalMs).toBe(0);
  });

  it("rejects a negative interval with a BridgeProtocolError naming the field and value", () => {
    const fn = (): unknown => parseServerFrame(welcome(-1));
    expect(fn).toThrow(BridgeProtocolError);
    expect(fn).toThrow(
      "welcome.limits.heartbeatIntervalMs (-1) must be 0 (heartbeat off) or",
    );
  });
});

// ---------------------------------------------------------------------------
// parseServerFrame — welcome.limits.requestTimeoutMs and maxInflight are
// stamped at the wire (6sp.1lh): the client runs every call's deadline at the
// stricter of its own and the server's bound, so a bound no timer honors is a
// protocol fault, not a deadline that fires before any reply can land.
// ---------------------------------------------------------------------------

describe("parseServerFrame — welcome call limits", () => {
  function welcome(limits: Record<string, unknown>): string {
    return JSON.stringify({
      k: "welcome",
      limits: {
        requestTimeoutMs: 5000,
        heartbeatIntervalMs: 0,
        maxInflight: 4,
        ...limits,
      },
    });
  }

  it("carries conforming limits through unchanged", () => {
    const frame = parseServerFrame(welcome({}));
    expect(frame.k).toBe("welcome");
    if (frame.k !== "welcome") return;
    expect(frame.limits).toEqual({
      requestTimeoutMs: 5000,
      heartbeatIntervalMs: 0,
      maxInflight: 4,
    });
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["a fraction", 0.5],
    ["a string", "5000"],
  ])(
    "rejects a requestTimeoutMs of %s naming the field, the value, and the shape",
    (_, v) => {
      const fn = (): unknown =>
        parseServerFrame(welcome({ requestTimeoutMs: v }));
      expect(fn).toThrow(BridgeProtocolError);
      expect(fn).toThrow(
        `welcome.limits.requestTimeoutMs (${String(v)}) must be an integer number of ms in [1,`,
      );
    },
  );

  it.each([
    ["zero", 0],
    // JSON has no NaN; a server that computed one puts `null` on the wire.
    ["null", null],
    ["a fraction", 1.5],
    ["missing", undefined],
  ])(
    "rejects a maxInflight of %s naming the field, the value, and the shape",
    (_, v) => {
      const fn = (): unknown => parseServerFrame(welcome({ maxInflight: v }));
      expect(fn).toThrow(BridgeProtocolError);
      expect(fn).toThrow(
        `welcome.limits.maxInflight (${String(v)}) must be an integer >= 1`,
      );
    },
  );

  it("rejects a welcome with no limits object", () => {
    const fn = (): unknown =>
      parseServerFrame(JSON.stringify({ k: "welcome" }));
    expect(fn).toThrow(BridgeProtocolError);
    expect(fn).toThrow("welcome.limits must be an object");
  });
});

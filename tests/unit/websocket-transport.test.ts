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
import type {
  SendResult,
  TransportClose,
} from "../../src/protocol/transport.js";
import { TmuxClient } from "../../src/client.js";
import { TransportClosedError, TransportSendError } from "../../src/errors.js";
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
    const seen: [string, TransportClose | string | undefined][] = [];

    transport.onClose((reason) => {
      seen.push(["first", reason]);
      transport.onClose((reason) => {
        seen.push(["nested", reason]);
        throw nestedFault;
      });
      throw firstFault;
    });
    const client = new TmuxClient(transport);
    client.on("exit", (event) => seen.push(["client", event.reason]));
    transport.onClose((reason) => seen.push(["peer", reason]));
    ws.emitMessage(STARTUP_GREETING);
    const pending = expect(
      client.execute("list-windows"),
    ).rejects.toBeInstanceOf(TransportClosedError);

    const errors = captureHostErrors(() => {
      ws.emitClose(1006, "lost link");
      ws.emitClose(1000);
      transport.onClose((reason) => {
        seen.push(["late", reason]);
        throw lateFault;
      });
      seen.push(["returned", undefined]);
    });

    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
      detail: "lost link",
    });
    await pending;
    const end = { kind: "websocket", code: 1006, reason: "lost link" };
    expect(seen).toEqual([
      ["first", end],
      ["nested", end],
      ["client", "lost link"],
      ["peer", end],
      ["late", end],
      ["returned", undefined],
    ]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toBe(nestedFault);
    expect(errors[1]).toBe(firstFault);
    expect(errors[2]).toBe(lateFault);
  });

  it("allows a retry after CONNECTING and preserves an accepted reply through detach with wait-exit", async () => {
    const ws = createFake();
    ws.readyState = 0;
    const client = new TmuxClient(websocketTransport(ws));

    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportSendError,
    );
    expect(ws.sent).toEqual([]);
    ws.readyState = 1;
    ws.emitMessage(STARTUP_GREETING);
    expect(client.connectionState).toEqual({ status: "ready" });

    const reply = expect(client.execute("list-windows")).resolves.toMatchObject(
      {
        success: true,
        output: ["@7 editor"],
      },
    );
    expect(ws.sent).toEqual([
      expect.stringMatching(
        /^list-windows\ntmux-control-mode-js-sentinel-[a-z0-9_]+-\d+\n$/,
      ),
    ]);
    const [, marker] = ws.sent[0].split("\n");
    expect(client.detach()).toEqual({ ok: true });
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[1]).toBe("\n");

    ws.emitMessage("%exit detached\n");
    expect(client.connectionState).toMatchObject({
      status: "closing",
      reason: "exit",
    });
    ws.emitMessage("%begin 0 1 1\n@7 editor\n%end 0 1 1\n");
    ws.emitMessage(
      `%begin 0 2 1\nparse error: unknown command: ${marker}\n%error 0 2 1\n`,
    );
    ws.readyState = 3;
    ws.emitClose(1000);
    await reply;
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "exit",
      detail: "detached",
    });
  });

  it("replays startup to a late client and preserves code 1000 and its reason when an earlier close listener tries to send", () => {
    const ws = createFake();
    let refused: SendResult | undefined;
    ws.addEventListener("close", () => {
      refused = transport.send("list-windows");
    });
    const transport = websocketTransport(ws);
    ws.emitMessage(STARTUP_GREETING);
    const client = new TmuxClient(transport);
    expect(client.connectionState).toEqual({ status: "ready" });

    const ends: TransportClose[] = [];
    const chunks: string[] = [];
    transport.onClose((end) => ends.push(end));
    transport.onData((chunk) => chunks.push(chunk));
    ws.readyState = 3;
    ws.emitClose(1000, "relay finished");
    ws.emitMessage("%window-add @7\n");

    expect(refused).toMatchObject({ ok: false, closing: true });
    expect(ws.sent).toEqual([]);
    expect(chunks).toEqual([]);
    expect(ends).toEqual([
      { kind: "websocket", code: 1000, reason: "relay finished" },
    ]);
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "exit",
      detail: "relay finished",
    });
  });

  it.each([
    { readyState: 2, operation: "close" },
    { readyState: 3, operation: "transport" },
  ])(
    "settles without a close event when attached in readyState $readyState",
    ({ readyState, operation }) => {
      vi.useFakeTimers();
      try {
        const ws = createFake();
        ws.readyState = readyState;
        const transport = websocketTransport(ws);
        const ends: TransportClose[] = [];
        transport.onClose((end) => ends.push(end));
        expect(transport.send("list-windows")).toMatchObject({
          ok: false,
          closing: true,
        });
        expect(ws.sent).toEqual([]);
        if (readyState === 2) expect(ends).toEqual([]);
        vi.runOnlyPendingTimers();
        expect(ends).toEqual([
          { kind: "error", operation, cause: expect.any(Error) },
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { label: "the close deadline expires", closeReason: undefined },
    { label: "the peer closes normally", closeReason: "relay finished" },
  ])(
    "settles an accepted command after a socket error when $label",
    async ({ closeReason }) => {
      vi.useFakeTimers();
      try {
        const ws = createFake();
        const transport = websocketTransport(ws);
        const client = new TmuxClient(transport);
        const ends: TransportClose[] = [];
        transport.onClose((end) => ends.push(end));
        ws.emitMessage(STARTUP_GREETING);

        const failures: unknown[] = [];
        const pending = client
          .execute("list-windows")
          .catch((error: unknown) => {
            failures.push(error);
          });
        expect(ws.sent).toHaveLength(1);
        ws.emitError();
        await expect(client.execute("list-sessions")).rejects.toMatchObject({
          name: "TransportClosedError",
          reason: "websocket error",
        });
        expect(ws.sent).toHaveLength(1);
        expect(ends).toEqual([]);
        expect(failures).toEqual([]);

        if (closeReason !== undefined) {
          ws.readyState = 3;
          ws.emitClose(1000, closeReason);
          expect(ends).toHaveLength(1);
        }
        vi.runOnlyPendingTimers();

        expect(ends).toEqual([
          closeReason === undefined
            ? {
                kind: "error",
                operation: "transport",
                cause: expect.any(Error),
              }
            : { kind: "websocket", code: 1000, reason: closeReason },
        ]);
        const detail =
          closeReason ?? expect.stringContaining("websocket error");
        expect(client.connectionState).toEqual({
          status: "closed",
          reason: closeReason === undefined ? "transport-error" : "exit",
          detail,
        });
        await pending;
        expect(failures).toEqual([expect.any(TransportClosedError)]);
        expect(failures[0]).toMatchObject({ reason: detail });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { writeThrows: false, closeThrows: true },
    { writeThrows: true, closeThrows: true },
    { writeThrows: true, closeThrows: false },
  ])(
    "settles when a write throws ($writeThrows) or close throws ($closeThrows)",
    ({ writeThrows, closeThrows }) => {
      vi.useFakeTimers();
      try {
        const ws = createFake();
        const writeFailure = new Error("send failed");
        const closeFailure = new Error("close failed");
        const closeSocket = vi.spyOn(ws, "close");
        if (closeThrows)
          closeSocket.mockImplementation(() => {
            throw closeFailure;
          });
        if (writeThrows)
          vi.spyOn(ws, "send").mockImplementation(() => {
            throw writeFailure;
          });
        const transport = websocketTransport(ws);
        const ends: TransportClose[] = [];
        transport.onClose((end) => ends.push(end));

        if (writeThrows) {
          expect(transport.send("list-windows")).toMatchObject({
            ok: false,
            closing: true,
          });
        } else {
          transport.close();
        }
        expect(transport.send("list-sessions")).toMatchObject({
          ok: false,
          closing: true,
        });
        expect(closeSocket).toHaveBeenCalledTimes(1);
        if (!closeThrows) expect(ends).toEqual([]);
        vi.runOnlyPendingTimers();

        expect(ends).toEqual([
          {
            kind: "error",
            operation: writeThrows ? "write" : "close",
            cause: writeThrows ? writeFailure : closeFailure,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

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

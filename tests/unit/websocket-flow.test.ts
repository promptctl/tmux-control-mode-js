import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxClient } from "../../src/client.js";
import { decodePaneOutput } from "../../src/connectors/websocket/protocol.js";
import {
  createWebSocketBridge,
  type WebSocketBridgeOptions,
} from "../../src/connectors/websocket/server.js";
import type { BridgeObservabilityEvent } from "../../src/connectors/websocket/types.js";
import { refreshClientPaneAction } from "../../src/protocol/encoder.js";
import { PaneAction } from "../../src/protocol/types.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import {
  commandOf,
  createFakeTransport,
  createFakeWs,
  readJsonFrames,
} from "./_helpers/websocket-peer.js";
import { replyTo } from "./_helpers/wire.js";

function fixture(
  options: Pick<
    WebSocketBridgeOptions,
    "heartbeatIntervalMs" | "heartbeatTimeoutMs"
  > = {},
) {
  const transport = createFakeTransport();
  const client = new TmuxClient(transport.transport);
  transport.feed(STARTUP_GREETING);
  const events: BridgeObservabilityEvent[] = [];
  const createClient = vi.fn(() => client);
  const bridge = createWebSocketBridge({
    createClient,
    disposeClient: () => undefined,
    heartbeatIntervalMs: 0,
    outputHighWatermark: 100,
    outputLowWatermark: 25,
    onEvent: (event) => events.push(event),
    ...options,
  });
  return {
    bridge,
    client,
    createClient,
    events,
    transport,
    commands: () => transport.sent.map(commandOf),
    output: (paneId: number, bytes: string) =>
      transport.feed(`%output %${paneId} ${bytes}\n`),
    acknowledge: async (index: number) => {
      transport.feed(replyTo(transport.sent[index], [], "end", 1 + 2 * index));
      await nextTurn();
    },
    connect: async (ws = createFakeWs()) => {
      const closed = bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });
      await nextTurn();
      expect(readJsonFrames(ws)).toContainEqual(
        expect.objectContaining({ k: "welcome" }),
      );
      return { ws, closed };
    },
  };
}

function fakeClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
}

const pause = (pane: number) => refreshClientPaneAction(pane, PaneAction.Pause);
const resume = (pane: number) =>
  refreshClientPaneAction(pane, PaneAction.Continue);

afterEach(() => {
  vi.useRealTimers();
});

describe("WebSocket pane flow", () => {
  it.each([0, 1_000])(
    "resumes a quiet pane when the last slow peer catches up (heartbeat interval %i ms)",
    async (heartbeatIntervalMs) => {
      fakeClock();
      const rig = fixture({ heartbeatIntervalMs });
      const first = await rig.connect();
      const last = await rig.connect();
      first.ws.setBuffered(140);
      last.ws.setBuffered(140);

      rig.output(5, "x".repeat(120));
      await nextTurn();
      expect(rig.commands()).toEqual([pause(5)]);
      await rig.acknowledge(0);

      await vi.advanceTimersByTimeAsync(100);
      expect(rig.commands()).toEqual([pause(5)]);
      first.ws.setBuffered(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(rig.commands()).toEqual([pause(5)]);

      last.ws.setBuffered(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(rig.commands()).toEqual([pause(5), resume(5)]);
      await rig.acknowledge(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(rig.commands()).toEqual([pause(5), resume(5)]);

      first.ws.fireClose();
      last.ws.fireClose();
      await Promise.all([first.closed, last.closed]);
    },
  );

  it("releases the departed peer's pressure and stops reading its send buffer", async () => {
    fakeClock();
    const rig = fixture();
    const { ws, closed } = await rig.connect();
    const buffer = vi.spyOn(ws, "bufferedAmount", "get");
    ws.setBuffered(140);
    rig.output(5, "x".repeat(120));
    await nextTurn();
    await rig.acknowledge(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(rig.commands()).toEqual([pause(5)]);

    ws.fireClose();
    await closed;
    await rig.acknowledge(1);
    buffer.mockClear();
    await vi.advanceTimersByTimeAsync(200);

    expect(rig.commands()).toEqual([pause(5), resume(5)]);
    expect(buffer).not.toHaveBeenCalled();
  });

  it("keeps fresh bytes from another pane accounted during a quiet drain", async () => {
    fakeClock();
    const rig = fixture();
    const { ws, closed } = await rig.connect();
    ws.setBuffered(140);
    rig.output(1, "a".repeat(120));
    await nextTurn();
    await rig.acknowledge(0);
    rig.output(2, "b".repeat(120));
    await nextTurn();
    await rig.acknowledge(1);
    expect(rig.commands()).toEqual([pause(1), pause(2)]);

    const fresh = "fresh".repeat(24);
    const send = rig.transport.transport.send.bind(rig.transport.transport);
    rig.transport.transport.send = (wire) => {
      const result = send(wire);
      if (commandOf(wire) === resume(1)) {
        ws.setBuffered(140);
        rig.output(2, fresh);
      }
      return result;
    };
    ws.setBuffered(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(rig.commands()).toEqual([pause(1), pause(2), resume(1)]);
    const outgoing = ws.outbound.at(-1);
    expect(outgoing).toBeInstanceOf(Uint8Array);
    if (!(outgoing instanceof Uint8Array))
      throw new Error("expected pane bytes");
    const packet = decodePaneOutput(outgoing);
    expect(packet.paneId).toBe(2);
    expect(new TextDecoder().decode(packet.data)).toBe(fresh);
    await rig.acknowledge(2);

    ws.setBuffered(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(rig.commands()).toEqual([pause(1), pause(2), resume(1), resume(2)]);
    await rig.acknowledge(3);
    ws.fireClose();
    await closed;
  });

  it.each(["missing", "invalid"] as const)(
    "refuses a socket with %s bufferedAmount before acquiring a tmux client",
    async (shape) => {
      const rig = fixture();
      const ws = createFakeWs();
      if (shape === "missing") {
        Reflect.deleteProperty(ws, "bufferedAmount");
      } else {
        ws.setBuffered(Number.NaN);
      }
      const closed = rig.bridge.handleConnection(ws);
      ws.feedClient({ k: "hello" });

      expect(rig.createClient).not.toHaveBeenCalled();
      expect(readJsonFrames(ws)).toEqual([
        expect.objectContaining({
          k: "error",
          fatal: true,
          error: expect.objectContaining({
            code: "BRIDGE_INVALID_ARG",
            message: expect.stringContaining("bufferedAmount"),
          }),
        }),
      ]);
      expect(rig.events).toContainEqual(
        expect.objectContaining({
          kind: "socket-operation-failed",
          operation: "read-buffer",
        }),
      );
      ws.fireClose();
      await closed;
    },
  );

  it("reports output refused by the transport without reporting a successful send", async () => {
    const rig = fixture();
    const { ws, closed } = await rig.connect();
    ws.send = () => {
      throw new Error("transport write refused");
    };
    rig.output(2, "hello");

    expect(rig.events).toContainEqual(
      expect.objectContaining({
        kind: "event-out-failed",
        type: "output",
        message: "transport write refused",
      }),
    );
    expect(rig.events).not.toContainEqual(
      expect.objectContaining({ kind: "event-out", type: "output" }),
    );
    expect(ws.outbound.every((frame) => typeof frame === "string")).toBe(true);
    await closed;
  });

  it("reports output skipped while the peer is still opening", async () => {
    const rig = fixture();
    const attach = rig.client.attachBytesSink.bind(rig.client);
    rig.client.attachBytesSink = (...args) => {
      const detach = attach(...args);
      rig.output(2, "before welcome");
      return detach;
    };
    const { ws, closed } = await rig.connect();

    expect(rig.events).toContainEqual(
      expect.objectContaining({ kind: "event-out-skipped", type: "output" }),
    );
    expect(ws.outbound.every((frame) => typeof frame === "string")).toBe(true);

    const send = ws.send.bind(ws);
    ws.send = (data, done) => {
      send(data);
      done?.(null);
    };
    rig.output(2, "after welcome");
    expect(ws.outbound.some((frame) => frame instanceof Uint8Array)).toBe(true);
    expect(rig.events).toContainEqual(
      expect.objectContaining({ kind: "event-out", type: "output" }),
    );
    expect(rig.events).not.toContainEqual(
      expect.objectContaining({ kind: "event-out-failed", type: "output" }),
    );
    ws.fireClose();
    await closed;
  });
});

describe("WebSocket heartbeat probes", () => {
  const cadence = { heartbeatIntervalMs: 40, heartbeatTimeoutMs: 20 };

  it("still times out the current probe after receiving a stale pong", async () => {
    fakeClock();
    const rig = fixture(cadence);
    const ws = createFakeWs();
    const probes: string[] = [];
    ws.ping = (token) => {
      if (typeof token !== "string") throw new Error("expected a ping token");
      probes.push(token);
    };
    const { closed } = await rig.connect(ws);

    await vi.advanceTimersByTimeAsync(cadence.heartbeatIntervalMs);
    expect(probes).toHaveLength(1);
    ws.feedPong(probes[0]);
    await vi.advanceTimersByTimeAsync(cadence.heartbeatIntervalMs);
    expect(probes).toHaveLength(2);
    expect(probes[1]).not.toBe(probes[0]);

    ws.feedPong(probes[0]);
    await vi.advanceTimersByTimeAsync(cadence.heartbeatTimeoutMs);
    expect(readJsonFrames(ws)).toContainEqual(
      expect.objectContaining({
        k: "error",
        fatal: true,
        error: expect.objectContaining({
          code: "BRIDGE_CLOSED",
          message: expect.stringContaining("heartbeat timeout"),
        }),
      }),
    );
    ws.fireClose();
    await closed;
  });

  it("reports a thrown ping before the peer's pong deadline", async () => {
    fakeClock();
    const rig = fixture(cadence);
    const ws = createFakeWs();
    ws.ping = () => {
      throw new Error("cannot write ping");
    };
    const { closed } = await rig.connect(ws);

    await vi.advanceTimersByTimeAsync(cadence.heartbeatIntervalMs);
    expect(rig.events).toContainEqual(
      expect.objectContaining({
        kind: "socket-operation-failed",
        operation: "ping",
        message: "cannot write ping",
      }),
    );
    expect(readJsonFrames(ws).map((frame) => frame.k)).toEqual(["welcome"]);

    await vi.advanceTimersByTimeAsync(cadence.heartbeatTimeoutMs);
    expect(readJsonFrames(ws).map((frame) => frame.k)).toEqual([
      "welcome",
      "error",
    ]);
    ws.fireClose();
    await closed;
  });
});

it.each([
  ["heartbeatIntervalMs", null],
  ["heartbeatTimeoutMs", null],
  ["requestTimeoutMs", null],
  ["maxInflight", null],
  ["rateLimit", null],
  ["outputHighWatermark", null],
  ["outputLowWatermark", null],
  ["outputHighWatermark", Number.POSITIVE_INFINITY],
  ["outputHighWatermark", 1],
  ["outputLowWatermark", -1],
] as const)(
  "rejects invalid %s (%s) when constructing the bridge",
  (name, value) => {
    const createClient = vi.fn();
    expect(() =>
      createWebSocketBridge({ createClient, [name]: value }),
    ).toThrow(
      expect.objectContaining({
        code: "BRIDGE_INVALID_ARG",
        message: expect.stringContaining(`${name} (${String(value)})`),
      }),
    );
    expect(createClient).not.toHaveBeenCalled();
  },
);

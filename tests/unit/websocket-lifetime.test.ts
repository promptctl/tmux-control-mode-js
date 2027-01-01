import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type TestContext,
} from "vitest";

import { TmuxClient } from "../../src/client.js";
import {
  createWebSocketBridge,
  type AuthResult,
  type BridgeObservabilityEvent,
  type UpgradeRequest,
  type WebSocketBridge,
} from "../../src/connectors/websocket/server.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import {
  createFakeTransport,
  createFakeWs,
  readJsonFrames,
} from "./_helpers/websocket-peer.js";

const HELLO_MS = 5_000;
const CLOSE_MS = 5_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function readyTmux({ onTestFinished }: TestContext) {
  const tmux = createFakeTransport();
  const client = new TmuxClient(tmux.transport);
  tmux.feed(STARTUP_GREETING);
  onTestFinished(() => client.close());
  return { client, tmux };
}

function peer(
  { onTestFinished }: TestContext,
  bridge: WebSocketBridge,
  request?: UpgradeRequest,
) {
  const ws = createFakeWs();
  const closed = bridge.handleConnection(ws, request);
  onTestFinished(async () => {
    ws.fireClose();
    await closed;
  });
  return { ws, closed };
}

it("preserves the difference between an absent upgrade request and empty headers", async (context) => {
  const { client } = readyTmux(context);
  const requests: (UpgradeRequest | undefined)[] = [];
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    authenticate: (request) => {
      requests.push(request);
      return { ok: true, identity: undefined };
    },
    createClient: () => client,
  });
  const empty = { headers: {} };
  const withoutRequest = peer(context, bridge).ws;
  const withRequest = peer(context, bridge, empty).ws;

  withoutRequest.feedClient({ k: "hello" });
  withRequest.feedClient({ k: "hello" });
  await vi.advanceTimersByTimeAsync(0);

  expect(requests).toEqual([undefined, empty]);
  expect(readJsonFrames(withoutRequest).map(({ k }) => k)).toEqual(["welcome"]);
  expect(readJsonFrames(withRequest).map(({ k }) => k)).toEqual(["welcome"]);
});

for (const { name, decide, reason } of [
  {
    name: "resolving without a decision",
    decide: () =>
      Promise.resolve(undefined as unknown as AuthResult<undefined>),
    reason: "expected an authentication decision",
  },
  {
    name: "rejecting its response promise",
    decide: (): Promise<AuthResult<undefined>> =>
      Promise.reject(new Error("credential store unavailable")),
    reason: "credential store unavailable",
  },
]) {
  it(`reports an authentication hook ${name} as a retryable failure`, async (context) => {
    const { client } = readyTmux(context);
    const createClient = vi.fn(() => client);
    const bridge = createWebSocketBridge({
      authenticate: decide,
      createClient,
    });
    const { ws } = peer(context, bridge);

    ws.feedClient({ k: "hello" });
    await vi.advanceTimersByTimeAsync(0);

    expect(readJsonFrames(ws)).toMatchObject([
      {
        k: "error",
        fatal: true,
        error: {
          code: "BRIDGE_INTERNAL",
          message: expect.stringContaining(reason),
        },
      },
    ]);
    expect(ws.closeCalls.map(({ code }) => code)).toEqual([1011]);
    expect(createClient).not.toHaveBeenCalled();
  });
}

it("a hello near the deadline leaves only the remaining time for authentication", async (context) => {
  const { client } = readyTmux(context);
  const approval = deferred<AuthResult<undefined>>();
  const createClient = vi.fn(() => client);
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    authenticate: () => approval.promise,
    createClient,
  });
  const { ws } = peer(context, bridge);
  const silent = peer(context, bridge).ws;

  await vi.advanceTimersByTimeAsync(HELLO_MS - 100);
  ws.feedClient({ k: "hello" });
  await vi.advanceTimersByTimeAsync(99);
  expect(readJsonFrames(ws)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);

  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_TIMEOUT" } },
  ]);
  expect(ws.closeCalls.map(({ code }) => code)).toEqual([1011]);
  expect(readJsonFrames(silent)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_PROTOCOL_ERROR" } },
  ]);
  expect(silent.closeCalls.map(({ code }) => code)).toEqual([1002]);
  approval.resolve({ ok: true, identity: undefined });
  await vi.advanceTimersByTimeAsync(0);
  expect(createClient).not.toHaveBeenCalled();
});

it("releases a client that arrives after the welcome deadline while the socket is still closing", async (context) => {
  const { client } = readyTmux(context);
  const called = deferred<undefined>();
  const produced = deferred<TmuxClient>();
  const disposed: TmuxClient[] = [];
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    createClient: () => {
      called.resolve(undefined);
      return produced.promise;
    },
    disposeClient: (borrowed) => {
      disposed.push(borrowed);
    },
  });
  const { ws, closed } = peer(context, bridge);

  ws.feedClient({ k: "hello" });
  await called.promise;
  await vi.advanceTimersByTimeAsync(HELLO_MS);
  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_TIMEOUT" } },
  ]);

  produced.resolve(client);
  await vi.advanceTimersByTimeAsync(0);
  expect(disposed).toEqual([client]);
  expect(readJsonFrames(ws).map(({ k }) => k)).toEqual(["error"]);

  ws.fireClose(1011);
  await closed;
  expect(disposed).toEqual([client]);
});

it("checks elapsed time when a synchronous client factory returns before the timeout callback can run", async (context) => {
  const { client } = readyTmux(context);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const disposed: TmuxClient[] = [];
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    createClient: () => {
      elapsed = HELLO_MS + 1;
      return client;
    },
    disposeClient: (borrowed) => {
      disposed.push(borrowed);
    },
  });
  const { ws } = peer(context, bridge);

  ws.feedClient({ k: "hello" });
  // Only run the pending work at the current fake timer tick. The timer
  // queue has not reached HELLO_MS, although the monotonic clock has.
  await vi.advanceTimersByTimeAsync(0);

  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_TIMEOUT" } },
  ]);
  expect(disposed).toEqual([client]);
});

it("rejects a second hello before held authentication can reach the client factory", async (context) => {
  const { client } = readyTmux(context);
  const approval = deferred<AuthResult<undefined>>();
  const asked = deferred<undefined>();
  const createClient = vi.fn(() => client);
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    authenticate: () => {
      asked.resolve(undefined);
      return approval.promise;
    },
    createClient,
  });
  const { ws } = peer(context, bridge);

  ws.feedClient({ k: "hello" });
  await asked.promise;
  ws.feedClient({ k: "hello" });
  approval.resolve({ ok: true, identity: undefined });
  await vi.advanceTimersByTimeAsync(0);

  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_PROTOCOL_ERROR" } },
  ]);
  expect(ws.closeCalls.map(({ code }) => code)).toEqual([1002]);
  expect(createClient).not.toHaveBeenCalled();
});

it("refuses welcome when tmux exits during sink attachment and has not closed the transport", async (context) => {
  const { client, tmux } = readyTmux(context);
  const attach = client.attachBytesSink.bind(client);
  client.attachBytesSink = (sink, options) => {
    const detach = attach(sink, options);
    tmux.feed("%exit detached\n");
    return detach;
  };
  const disposed: TmuxClient[] = [];
  const bridge = createWebSocketBridge({
    createClient: () => client,
    disposeClient: (borrowed) => {
      disposed.push(borrowed);
    },
  });
  const { ws } = peer(context, bridge);

  ws.feedClient({ k: "hello" });
  await vi.advanceTimersByTimeAsync(0);

  expect(client.connectionState.status).toBe("closing");
  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_CLOSED", message: "detached" } },
  ]);
  expect(disposed).toEqual([client]);
});

it("settles shutdown despite asynchronous releases, and reports each rejection independently", async (context) => {
  const { client } = readyTmux(context);
  const detached = deferred<undefined>();
  const unregistered = deferred<undefined>();
  const disposed = deferred<undefined>();
  const attach = client.attachBytesSink.bind(client);
  client.attachBytesSink = (sink, options) => {
    const detach = attach(sink, options);
    return () => {
      detach();
      return detached.promise;
    };
  };
  const off = client.off.bind(client);
  client.off = ((...args: Parameters<TmuxClient["off"]>) => {
    off(...args);
    return unregistered.promise;
  }) as typeof client.off;
  const events: BridgeObservabilityEvent[] = [];
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    createClient: () => client,
    disposeClient: () => disposed.promise,
    onEvent: (event) => events.push(event),
  });
  const { ws, closed } = peer(context, bridge);
  ws.feedClient({ k: "hello" });
  await vi.advanceTimersByTimeAsync(0);
  expect(readJsonFrames(ws).map(({ k }) => k)).toEqual(["welcome"]);

  const shutdown = bridge.shutdown(25);
  await vi.advanceTimersByTimeAsync(25);
  await Promise.all([shutdown, closed]);
  expect(
    events.filter(({ kind }) => kind === "connection-closed"),
  ).toMatchObject([{ socketEnd: { kind: "terminated", by: "shutdown" } }]);

  detached.reject(new Error("sink detach failed"));
  unregistered.reject(new Error("listener removal failed"));
  disposed.reject(new Error("host dispose failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(events.filter(({ kind }) => kind.endsWith("-failed"))).toMatchObject([
    { kind: "release-failed", message: "sink detach failed" },
    { kind: "release-failed", message: "listener removal failed" },
    { kind: "client-dispose-failed", message: "host dispose failed" },
  ]);
});

it("reports an upstream death separately from the first fatal and closes without heartbeats", async (context) => {
  const { client, tmux } = readyTmux(context);
  const events: BridgeObservabilityEvent[] = [];
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    createClient: () => client,
    onEvent: (event) => events.push(event),
  });
  const { ws, closed } = peer(context, bridge);
  ws.feedClient({ k: "hello" });
  await vi.advanceTimersByTimeAsync(0);

  ws.feedBinary(Uint8Array.of(1));
  expect(readJsonFrames(ws)).toMatchObject([
    { k: "welcome" },
    { k: "error", error: { code: "BRIDGE_PROTOCOL_ERROR" } },
  ]);
  expect(ws.closeCalls.map(({ code }) => code)).toEqual([1002]);
  tmux.transport.close();
  expect(events.filter(({ kind }) => kind === "upstream-closed")).toMatchObject(
    [{ reason: "transport-error" }],
  );

  await vi.advanceTimersByTimeAsync(CLOSE_MS - 1);
  expect(ws.terminateCalls).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  await closed;
  expect(ws.terminateCalls).toBe(1);
  expect(
    events.filter(({ kind }) => kind === "connection-closed"),
  ).toMatchObject([
    {
      errorCode: "BRIDGE_PROTOCOL_ERROR",
      reason: expect.stringContaining("binary frames"),
      socketEnd: { kind: "terminated", by: "close-timeout" },
    },
  ]);
});

it("bounds the close handshake of a socket refused after shutdown has settled", async (context) => {
  const { client } = readyTmux(context);
  const createClient = vi.fn(() => client);
  const bridge = createWebSocketBridge({
    heartbeatIntervalMs: 0,
    createClient,
  });
  await bridge.shutdown(25);

  const { ws, closed } = peer(context, bridge);
  ws.feedClient({ k: "hello" });
  expect(readJsonFrames(ws)).toMatchObject([
    { k: "error", error: { code: "BRIDGE_CLOSED" } },
  ]);
  expect(ws.closeCalls.map(({ code }) => code)).toEqual([1001]);

  await vi.advanceTimersByTimeAsync(CLOSE_MS);
  await closed;
  expect(ws.terminateCalls).toBe(1);
  expect(createClient).not.toHaveBeenCalled();
});

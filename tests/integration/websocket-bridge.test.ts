// tests/integration/websocket-bridge.test.ts
// Integration tests for the WebSocket bridge against a real tmux process,
// a real `ws` WebSocketServer, and a real `ws` WebSocket client.
//
// [LAW:verifiable-goals] Gated behind TMUX_INTEGRATION=1 just like the other
// integration tests. When tmux is installed, these tests prove the bridge
// works end-to-end: browser API surface → JSON/binary over the wire → tmux.

import { attachLineSink } from "../../src/line-sink.js";
import { setPaneAction } from "../../src/commands/index.js";
import { PaneAction } from "../../src/protocol/types.js";
import { paneScope } from "../../src/pane-output.js";
import { previewAcrossSessions } from "../helpers/pane-preview.js";
import { describe, it, afterEach, beforeEach, expect } from "vitest";
import { createServer, type Server } from "node:http";
import {
  WebSocket as WsClient,
  WebSocketServer,
  type WebSocket as WsWebSocket,
} from "ws";

import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import { ClientSizeDeclarer } from "../../src/window-terminal/sizing/client-size.js";
import type { WindowId } from "../../src/window-terminal/ids.js";
import {
  uniqueSocket,
  attachSession,
  readUntil,
  waitForEvent,
  waitForState,
  withSecondClient,
  tmux,
} from "../helpers/integration.js";
import type { TmuxClient } from "../../src/client.js";
import type { CommandResponse, TmuxMessage } from "../../src/protocol/types.js";

import { createWebSocketBridge } from "../../src/connectors/websocket/server.js";
import { WebSocketTmuxClient } from "../../src/connectors/websocket/client.js";
import type { ConnectionState } from "../../src/connection-state.js";
import {
  BridgeError,
  encodeClientFrame,
} from "../../src/connectors/websocket/protocol.js";
import type {
  BridgeObservabilityEvent,
  BrowserWebSocketLike,
  ServerWebSocketLike,
} from "../../src/connectors/websocket/types.js";
import {
  serverScope,
  sessionScope,
  parsePaneListLine,
} from "../../src/pane-output.js";

const RUN_INTEGRATION = process.env.TMUX_INTEGRATION === "1";

// ---------------------------------------------------------------------------
// Isolation: every test fixture spawns its OWN tmux server via `-L <socket>`.
// This prevents any test command — especially `kill-session` cleanup — from
// reaching the developer's default tmux server. Each fixture gets a unique
// socket name; teardown delegates to the shared `killTmuxServer()` helper,
// which lists and kills every session on that isolated socket, so tmux's
// exit-empty default guarantees the isolated server exits.
// ---------------------------------------------------------------------------

interface Fixture {
  readonly url: string;
  readonly tmux: TmuxClient;
  readonly sessionName: string;
  readonly socketName: string;
  readonly httpServer: Server;
  readonly wss: WebSocketServer;
  shutdown(): Promise<void>;
  observabilityEvents: BridgeObservabilityEvent[];
}

interface BridgeOptions {
  readonly authenticateToken?: string;
  /** The close code the authenticate hook's denial names. */
  readonly denialCloseCode?: number;
  readonly deniedMethods?: ReadonlySet<string>;
  readonly requestTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly rateLimit?: { maxCalls: number; windowMs: number };
}

async function startFixture(
  sessionPrefix: string,
  options: BridgeOptions = {},
): Promise<Fixture> {
  const socketName = uniqueSocket(sessionPrefix);
  const sessionName = `s-${sessionPrefix}`;
  const tmux = await attachSession(socketName, sessionName);

  const observabilityEvents: BridgeObservabilityEvent[] = [];

  const bridge = createWebSocketBridge({
    createClient: () => tmux,
    authenticate: (req) => {
      if (options.authenticateToken === undefined) {
        return { ok: true, identity: undefined };
      }
      const headerToken =
        (req.headers["x-auth-token"] as string | undefined) ?? "";
      return headerToken === options.authenticateToken
        ? { ok: true, identity: { token: headerToken } }
        : {
            ok: false,
            reason: "bad token",
            code: options.denialCloseCode ?? 4401,
          };
    },
    authorize: options.deniedMethods
      ? (req) => {
          if (options.deniedMethods!.has(req.method)) {
            return { allow: false, reason: `method '${req.method}' denied` };
          }
          return { allow: true };
        }
      : undefined,
    requestTimeoutMs: options.requestTimeoutMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
    rateLimit: options.rateLimit,
    onEvent: (ev) => observabilityEvents.push(ev),
  });

  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer, path: "/tmux" });
  wss.on("connection", (ws: WsWebSocket, req) => {
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers))
      headers[k.toLowerCase()] = v;
    void bridge.handleConnection(ws as unknown as ServerWebSocketLike, {
      url: req.url,
      headers,
      remoteAddress: req.socket.remoteAddress ?? undefined,
    });
  });

  const port = await new Promise<number>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => {
      const addr = httpServer.address();
      resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });
  const url = `ws://127.0.0.1:${port}/tmux`;

  return {
    url,
    tmux,
    sessionName,
    socketName,
    httpServer,
    wss,
    observabilityEvents,
    async shutdown() {
      await bridge.shutdown(1_000);
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => httpServer.close(() => r()));
      tmux.close();
      // Kill the whole isolated server, not just the session, so there is
      // NO path by which this test can touch the developer's default tmux
      // server.
      killTmuxServer(socketName);
    },
  };
}

// ---------------------------------------------------------------------------
// Browser-side fixture: build a WebSocketTmuxClient that uses `ws` as the
// underlying WebSocket. The browser WebSocket adds "open" as an EventTarget
// event; `ws` exposes both .on("open") and .addEventListener, so the same
// WebSocketTmuxClient works unmodified.
// ---------------------------------------------------------------------------

function createWsBackedClient(
  url: string,
  extraHeaders: Record<string, string> = {},
  overrides: Partial<{
    requestTimeoutMs: number;
    heartbeatIntervalMs: number;
    heartbeatTimeoutMs: number;
  }> = {},
): {
  client: WebSocketTmuxClient;
  states: ConnectionState[];
  errors: BridgeError[];
} {
  const states: ConnectionState[] = [];
  const errors: BridgeError[] = [];
  const client = new WebSocketTmuxClient({
    url,
    createWebSocket: (u) =>
      new WsClient(u, {
        headers: extraHeaders,
      }) as unknown as BrowserWebSocketLike,
    autoConnect: true,
    requestTimeoutMs: overrides.requestTimeoutMs,
    heartbeatIntervalMs: overrides.heartbeatIntervalMs,
    heartbeatTimeoutMs: overrides.heartbeatTimeoutMs,
    onError: (e) => errors.push(e),
  });
  client.on("connection-state", (ev) => states.push(ev.state));
  return { client, states, errors };
}

// Every chunk `received` holds for one pane, decoded as one string.
function textOf(received: Map<number, Uint8Array[]>, paneId: number): string {
  return (received.get(paneId) ?? [])
    .map((d) => Buffer.from(d).toString())
    .join("");
}
function waitForStatus(
  client: WebSocketTmuxClient,
  target: ConnectionState["status"],
  timeoutMs = 5_000,
): Promise<ConnectionState> {
  return waitForState(client, (state) => state.status === target, timeoutMs);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)("WebSocket bridge — round-trip", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await startFixture("roundtrip");
  });
  afterEach(async () => {
    await fx.shutdown();
  });

  it("preserves repeated bytes in a viewer and a peer logger", async () => {
    const { client } = createWsBackedClient(fx.url);
    const { client: logger } = createWsBackedClient(fx.url);
    try {
      await Promise.all([
        waitForStatus(client, "ready"),
        waitForStatus(logger, "ready"),
      ]);
      await previewAcrossSessions(fx.socketName, client, logger);
    } finally {
      await client.close();
      await logger.close();
    }
  }, 20000);
  it("shares an explicit peer output interruption in order", async () => {
    const { client } = createWsBackedClient(fx.url);
    const { client: logger } = createWsBackedClient(fx.url);
    try {
      await Promise.all([
        waitForStatus(client, "ready"),
        waitForStatus(logger, "ready"),
      ]);
      await client.execute(
        "new-window -d 'stty raw -echo; printf READY; exec cat'",
      );
      const screen = () => tmux(fx.socketName, ["capture-pane", "-pt", "%1"]);
      await readUntil(screen, (text) => text.includes("READY"), "raw pane");
      const lines: string[] = [];
      const stop = attachLineSink(logger, (e) => lines.push(e.line), {
        scope: paneScope(1),
      });
      let bytes = "";
      const off = logger.attachBytesSink(
        {
          write: (e) => {
            bytes += Buffer.from(e.data).toString();
          },
          end() {},
        },
        { scope: paneScope(1) },
      );
      await client.execute("send-keys -t %1 PRE");
      await readUntil(
        () => bytes,
        (t) => t.endsWith("PRE"),
        "prefix",
      );
      await withSecondClient(fx.socketName, fx.sessionName, async () => {
        await setPaneAction(client, 1, PaneAction.Off);
        await client.execute("send-keys -t %1 LOST");
        await readUntil(screen, (t) => t.includes("PRELOST"), "interrupted");
        await setPaneAction(client, 1, PaneAction.On);
        await client.execute("send-keys -t %1 POST C-j");
        await readUntil(
          () => lines,
          (l) => l.length === 1,
          "suffix",
        );
        stop();
        off();
        expect(lines).toEqual(["POST"]);
      });
    } finally {
      await client.close();
      await logger.close();
    }
  }, 20000);
  it("handshake: client reaches 'ready' after welcome", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");
    expect(client.connectionState.status).toBe("ready");
    await client.close();
  }, 10_000);

  it("execute(list-windows) round-trips through the bridge", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");

    const response = await client.execute("list-windows");
    expect(response.success).toBe(true);
    expect(response.output.length).toBeGreaterThan(0);

    await client.close();
  }, 10_000);

  it("passes numeric pane zero through the string-target bridge", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");
    try {
      await client.splitWindow({ target: 0 });
      await client.sendKeys(0, "tmux-pane-zero");
      await readUntil(
        async () =>
          (await client.execute("capture-pane -p -t %0")).output.join(""),
        (screen) => screen.includes("tmux-pane-zero"),
        "input never reached pane zero",
      );
    } finally {
      await client.close();
    }
  }, 10_000);

  it("%output rides a binary frame and arrives decoded as Uint8Array", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");

    // Bytes flow through `attachBytesSink` (server scope = all panes) —
    // the WS client's emitter no longer carries `OutputMessage`.
    const seen: Uint8Array[] = [];
    const detach = client.attachBytesSink({
      write(msg) {
        // BytesSink contract: msg.data is read-only, copy before retention.
        seen.push(msg.data.slice());
      },
      end() {},
    });

    // Use a raw send-keys so the "Enter" key name is honored. No target:
    // sendKeys defaults to the active pane of the attached session, which
    // matches the existing client integration test's pattern.
    await client.execute(`send-keys 'echo websocket-bridge-ok' Enter`);

    // Poll for the printf to appear in the byte stream.
    const decoder = new TextDecoder();
    await readUntil(
      () => seen.map((data) => decoder.decode(data)).join(""),
      (text) => text.includes("websocket-bridge-ok"),
      "websocket-bridge-ok never reached the byte stream",
      5_000,
    );

    detach();
    await client.close();
  }, 15_000);

  it("events (non-pane-output) round-trip through JSON frames", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");

    const windowAdds: TmuxMessage[] = [];
    client.on("window-add", (m) => windowAdds.push(m));

    await client.execute("new-window");

    await readUntil(
      () => windowAdds.length,
      (n) => n > 0,
      "no window-add arrived",
      3_000,
    );
    expect(windowAdds[0].type).toBe("window-add");

    await client.close();
  }, 10_000);

  it("a hook's reply reaches the peer as unsolicited-response", async () => {
    tmux(fx.socketName, [
      "set-hook",
      "-g",
      "after-rename-window",
      "display-message -p hook-ran",
    ]);
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");
    const unsolicited: CommandResponse[] = [];
    client.on("unsolicited-response", (ev) => unsolicited.push(ev.response));

    const rename = await client.execute("rename-window renamed");

    expect(rename.output).toEqual([]);
    await readUntil(
      () => unsolicited.length,
      (n) => n > 0,
      "no unsolicited-response arrived",
      3_000,
    );
    expect(
      unsolicited.map(({ success, output }) => ({ success, output })),
    ).toEqual([{ success: true, output: ["hook-ran"] }]);

    await client.close();
  }, 10_000);
});

describe.skipIf(!RUN_INTEGRATION)("WebSocket bridge — policy hooks", () => {
  it("authenticate() rejection: connection closes with BRIDGE_AUTH_DENIED", async () => {
    const fx = await startFixture("auth", { authenticateToken: "secret" });
    try {
      const { client, errors } = createWsBackedClient(fx.url, {
        "x-auth-token": "wrong",
      });
      await waitForStatus(client, "closed", 3_000);
      // The errors list should carry at least one BRIDGE_AUTH_DENIED
      // OR the connection should have been closed without producing
      // any successful call; both are valid observable outcomes.
      const authDenied = errors.find((e) => e.code === "BRIDGE_AUTH_DENIED");
      expect(authDenied).toBeDefined();
    } finally {
      await fx.shutdown();
    }
  }, 10_000);

  // A raw `ws` peer, which closes only when the bridge does: `ws` throws on a
  // close code it may not send, so a hook's 401 reaching close() unchecked
  // would leave this socket open until the heartbeat deadline.
  it("authenticate() denial with an illegal close code: the bridge closes at once with 4401", async () => {
    const fx = await startFixture("auth-badcode", {
      authenticateToken: "secret",
      denialCloseCode: 401,
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 30_000,
    });
    try {
      const peer = new WsClient(fx.url, { headers: { "x-auth-token": "no" } });
      const closed = new Promise<number>((resolve) =>
        peer.on("close", (code) => resolve(code)),
      );
      await new Promise<void>((resolve) => peer.on("open", () => resolve()));
      peer.send(encodeClientFrame({ k: "hello" }));
      expect(await closed).toBe(4401);
      await readUntil(
        () => fx.observabilityEvents.map((e) => e.kind),
        (kinds) => kinds.includes("connection-closed"),
        "the bridge never observed connection-closed",
        2_000,
      );
      const ended = fx.observabilityEvents.find(
        (e) => e.kind === "connection-closed",
      );
      expect(ended).toMatchObject({ errorCode: "BRIDGE_AUTH_DENIED" });
      expect(ended?.kind === "connection-closed" && ended.reason).toMatch(
        /"bad token" \(401\)/,
      );
    } finally {
      await fx.shutdown();
    }
  }, 5_000);

  it("authenticate() acceptance: ready after matching token", async () => {
    const fx = await startFixture("auth-ok", { authenticateToken: "secret" });
    try {
      const { client } = createWsBackedClient(fx.url, {
        "x-auth-token": "secret",
      });
      await waitForStatus(client, "ready");
      expect(client.connectionState.status).toBe("ready");
      await client.close();
    } finally {
      await fx.shutdown();
    }
  }, 10_000);

  it("authorize() denial: execute rejects with BRIDGE_COMMAND_DENIED", async () => {
    const fx = await startFixture("authz", {
      deniedMethods: new Set(["execute"]),
    });
    try {
      const { client } = createWsBackedClient(fx.url);
      await waitForStatus(client, "ready");
      await expect(client.execute("list-windows")).rejects.toMatchObject({
        code: "BRIDGE_COMMAND_DENIED",
      });
      await client.close();
    } finally {
      await fx.shutdown();
    }
  }, 10_000);

  it("observability hook fires call + result events", async () => {
    const fx = await startFixture("obs");
    try {
      const { client } = createWsBackedClient(fx.url);
      await waitForStatus(client, "ready");
      await client.execute("list-windows");

      const call = fx.observabilityEvents.find((e) => e.kind === "call");
      const result = fx.observabilityEvents.find((e) => e.kind === "result");
      expect(call).toBeDefined();
      expect(result).toBeDefined();
      expect(call && call.kind === "call" ? call.method : undefined).toBe(
        "execute",
      );
      expect(result && result.kind === "result" ? result.ok : undefined).toBe(
        true,
      );

      await client.close();
    } finally {
      await fx.shutdown();
    }
  }, 10_000);
});

describe.skipIf(!RUN_INTEGRATION)("WebSocket bridge — timeouts + drain", () => {
  it("server drain sends 'draining' frame and rejects new calls", async () => {
    const fx = await startFixture("drain");
    try {
      // [LAW:no-ambient-temporal-coupling] The drain-window facts are
      // captured synchronously inside the onDraining callback: the client
      // sets its drain gate immediately before invoking it, so sampling
      // here observes the window at exactly notice delivery — the
      // assertions below never race the server's drain deadline on the
      // wall clock.
      let drainingDeadline: number | null = null;
      let statusAtNotice: ConnectionState["status"] | null = null;
      let rejectionAtNotice: Promise<unknown> | null = null;
      const client = new WebSocketTmuxClient({
        url: fx.url,
        createWebSocket: (u) =>
          new WsClient(u) as unknown as BrowserWebSocketLike,
        onDraining: (dl) => {
          drainingDeadline = dl;
          statusAtNotice = client.connectionState.status;
          rejectionAtNotice = client
            .execute("list-windows")
            .catch((e: unknown) => e);
        },
      });
      await waitForStatus(client, "ready");

      // Begin the drain but don't await it yet — the drain window (the
      // server announced its deadline, the socket is still open) is the
      // state under test.
      const shutdownDone = fx.shutdown();
      await readUntil(
        () => drainingDeadline,
        (dl) => dl !== null,
        "the draining notice never arrived",
        2_000,
      );

      // At notice delivery the connection was still "ready" (the socket
      // was open, in-flight calls being served) and a new call was
      // refused with a truthful reason.
      expect(statusAtNotice).toBe("ready");
      expect(await rejectionAtNotice).toMatchObject({
        code: "BRIDGE_CLOSED",
        message: expect.stringContaining("draining") as string,
      });

      await shutdownDone;

      // Once the server actually closes the socket, the client reaches
      // "closed" and calls reject with the closed reason.
      await waitForStatus(client, "closed", 2_000);
      expect(drainingDeadline).not.toBeNull();
    } finally {
      // fx.shutdown already called
    }
  }, 10_000);
});

// ---------------------------------------------------------------------------
// qz5.5 — subscription scoping across two WS connections.
//
// The audit (C2) called out that the WS bridge had no per-connection
// subscription scoping: a peer could unsubscribe a name owned by another
// peer and tear down its subscription. The qz5.5 lift routes
// subscribe/unsubscribe through a per-Connection BridgeConnection helper,
// so a peer's unsubscribe of a name it does not own is rejected with
// BRIDGE_UNKNOWN_SUBSCRIPTION (the same code the Electron bridge raises).
//
// This test runs against the REAL `ws` package + a real tmux process — the
// unit-test version (tests/unit/websocket-bridge.test.ts) covers the same
// shape with fakes; this version pins that the wire-frame round-trip
// preserves the contract end-to-end.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// qz5.4 — WebSocketTmuxClient outbox/pending lifecycle across reconnect/close.
//
// The unit-test sibling (tests/unit/websocket-client-lifecycle.test.ts)
// pins the structural invariants against a fake browser WebSocket: pending
// IS the queue (no separate outbox to drift), close() settles pending
// synchronously, finalize is idempotent. These integration tests pin the
// same contract against the REAL `ws` package + a real tmux process so a
// future regression in the actual socket lifecycle (e.g. `ws` upgrading
// its close semantics) is caught end-to-end.
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)(
  "WebSocket bridge — qz5.4 outbox/pending lifecycle (real socket)",
  () => {
    let fx: Fixture;
    beforeEach(async () => {
      fx = await startFixture("qz5-4");
    });
    afterEach(async () => {
      await fx.shutdown();
    });

    it("call queued during reconnecting completes through the new connection", async () => {
      // Capture the underlying ws so the test can terminate it on demand
      // to simulate a transport failure.
      let lastWs: WsClient | null = null;
      const client = new WebSocketTmuxClient({
        url: fx.url,
        createWebSocket: (u) => {
          const ws = new WsClient(u);
          lastWs = ws;
          return ws as unknown as BrowserWebSocketLike;
        },
        reconnect: {
          maxAttempts: 5,
          initialDelayMs: 25,
          maxDelayMs: 50,
          factor: 1,
          jitterMs: 0,
        },
        heartbeatIntervalMs: 0,
      });

      try {
        await waitForStatus(client, "ready");
        // Baseline: confirm normal call/result round-trips before we
        // break the socket.
        const before = await client.execute("list-windows");
        expect(before.success).toBe(true);

        // Forcibly close the live socket. ws.terminate() sends no close
        // frame; the bridge sees an abnormal close, finalize runs, the
        // reconnect timer fires.
        expect(lastWs).not.toBeNull();
        // Wait until the terminate's close has been OBSERVED by the
        // client — i.e. state has left "ready". Otherwise we'd race the
        // async close event and fire the call while the client still
        // thinks the socket is live, which would just reject through
        // the old connection's finalize with "close 1006". Armed before
        // the terminate: the reconnect lands 25ms later, so a sampled
        // status can miss the non-ready window entirely.
        // [LAW:no-ambient-temporal-coupling]
        const leftReady = waitForEvent(
          client,
          "connection-state",
          (ev) => ev.state.status !== "ready",
          2_000,
        );
        (lastWs as unknown as WsClient).terminate();
        await leftReady;

        // Fire a call while the client is mid-flux. With the fix the
        // call is added to pending; flushOutbox transmits it on the
        // NEW connection after welcome, and the result routes back to
        // this same promise. The pre-fix bug would have surfaced as
        // the queued frame riding the new connection with a stale id
        // whose pending entry was already rejected — silent drop.
        const after = await client.execute("list-windows");
        expect(after.success).toBe(true);
      } finally {
        await client.close();
      }
    }, 15_000);

    it("close() settles in-flight call before resolving (M3 over real ws)", async () => {
      const { client } = createWsBackedClient(fx.url);
      try {
        await waitForStatus(client, "ready");

        // Fire a call but immediately close — the only observable answer
        // for the caller must be BRIDGE_CLOSED, not "pending forever".
        const callPromise = client.execute("list-windows");
        let settled = false;
        callPromise.catch(() => {
          settled = true;
        });

        await client.close();
        // Microtask flush so the .catch handler runs after rejection.
        await Promise.resolve();
        await Promise.resolve();

        expect(settled).toBe(true);
        await expect(callPromise).rejects.toMatchObject({
          code: "BRIDGE_CLOSED",
        });
      } finally {
        // Idempotent.
        await client.close();
      }
    }, 10_000);

    // 6sp.sak: `ws` ignores an addEventListener `{ signal }`, so only
    // removeEventListener detaches the first socket from the client.
    it("close() then connect(): the first socket's close handshake leaves the second connection up", async () => {
      const sockets: WsClient[] = [];
      const client = new WebSocketTmuxClient({
        url: fx.url,
        createWebSocket: (u) => {
          const ws = new WsClient(u);
          sockets.push(ws);
          return ws as unknown as BrowserWebSocketLike;
        },
        heartbeatIntervalMs: 0,
      });
      try {
        await waitForStatus(client, "ready");
        const first = sockets[0];
        const firstClosed = new Promise<void>((r) => first.once("close", r));

        await client.close();
        void client.connect();
        await firstClosed;
        expect(client.connectionState.status).not.toBe("closed");
        await waitForStatus(client, "ready");

        expect(sockets.length).toBe(2);
        const response = await client.execute("list-windows");
        expect(response.success).toBe(true);
        expect(client.connectionState.status).toBe("ready");
      } finally {
        await client.close();
      }
    }, 10_000);

    // A `ws` socket closed while CONNECTING emits 'error' on the next tick;
    // with no listener left on it, that would throw in this process.
    it("close() during CONNECTING then connect(): the aborted socket's error does not escape", async () => {
      const sockets: WsClient[] = [];
      const client = new WebSocketTmuxClient({
        url: fx.url,
        createWebSocket: (u) => {
          const ws = new WsClient(u);
          sockets.push(ws);
          return ws as unknown as BrowserWebSocketLike;
        },
        heartbeatIntervalMs: 0,
      });
      try {
        const first = sockets[0];
        expect(first.readyState).toBe(WsClient.CONNECTING);
        const firstClosed = new Promise<void>((r) => first.once("close", r));

        await client.close();
        void client.connect();
        await firstClosed;
        await waitForStatus(client, "ready");

        const response = await client.execute("list-windows");
        expect(response.success).toBe(true);
      } finally {
        await client.close();
      }
    }, 10_000);
  },
);

describe.skipIf(!RUN_INTEGRATION)(
  "WebSocket bridge — qz5.5 subscription scoping (real socket)",
  () => {
    let fx: Fixture;
    beforeEach(async () => {
      fx = await startFixture("qz5-scope");
    });
    afterEach(async () => {
      await fx.shutdown();
    });

    it("peer B's unsubscribe of a name only peer A owns is rejected with BRIDGE_UNKNOWN_SUBSCRIPTION", async () => {
      const a = createWsBackedClient(fx.url);
      const b = createWsBackedClient(fx.url);
      await Promise.all([
        waitForStatus(a.client, "ready"),
        waitForStatus(b.client, "ready"),
      ]);

      // A subscribes "qz5-focus".
      const aSub = await a.client.subscribeRaw("qz5-focus", "", "#{pane_id}");
      expect(aSub.success).toBe(true);

      // B's unsubscribe must be rejected — B never claimed "qz5-focus"
      // through its own helper, so the bridge raises
      // BRIDGE_UNKNOWN_SUBSCRIPTION at the trust boundary. tmux is
      // never asked to unsubscribe.
      const err = await b.client.unsubscribe("qz5-focus").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BridgeError);
      expect((err as BridgeError).code).toBe("BRIDGE_UNKNOWN_SUBSCRIPTION");

      // A's subscription is preserved: A can still unsubscribe its
      // OWN name without surprises.
      const aUnsub = await a.client.unsubscribe("qz5-focus");
      expect(aUnsub.success).toBe(true);

      a.client.close();
      b.client.close();
    }, 15_000);
  },
);

// ---------------------------------------------------------------------------
// INT-20 & INT-21: WebSocket forwarder scope tests
//
// INT-20: serverScope delivers bytes from two different panes over the bridge.
// INT-21: sessionScope($A) delivers bytes from $A but not from $B.
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)("WebSocket bridge — bytes sink scope", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await startFixture("bytes-scope");
  });
  afterEach(async () => {
    await fx.shutdown();
  });

  it("INT-20: serverScope delivers bytes from two panes over WS bridge", async () => {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");

    // Open a second window so we have two panes on the server.
    await client.execute("new-window");

    // Get the two pane IDs.
    const listResp = await client.execute(
      "list-panes -a -F '#{pane_id} #{window_id} #{session_id}'",
    );
    const paneIds = listResp.output
      .flatMap((line) => {
        const p = parsePaneListLine(line);
        return p !== null ? [p.paneId] : [];
      })
      .slice(0, 2);
    expect(paneIds.length).toBeGreaterThanOrEqual(2);
    const [pane0, pane1] = paneIds;

    // Attach with serverScope — both panes should produce chunks.
    const received = new Map<number, Uint8Array[]>();
    const dispose = client.attachBytesSink(
      {
        write(msg) {
          const arr = received.get(msg.paneId) ?? [];
          arr.push(msg.data.slice());
          received.set(msg.paneId, arr);
        },
        end() {},
      },
      { scope: serverScope },
    );

    // Drive output in both panes via the main tmux client.
    await fx.tmux.execute(`send-keys -t %${pane0} 'echo ws-int20-p0' Enter`);
    await fx.tmux.execute(`send-keys -t %${pane1} 'echo ws-int20-p1' Enter`);

    await readUntil(
      () => ({ p0: textOf(received, pane0), p1: textOf(received, pane1) }),
      (seen) =>
        seen.p0.includes("ws-int20-p0") && seen.p1.includes("ws-int20-p1"),
      "serverScope never delivered both panes' markers",
      8_000,
    );

    dispose();
    await client.close();
  }, 20_000);

  it("INT-21: sessionScope($A) receives bytes from $A but not from $B", async () => {
    // Create a second session on the same tmux server.
    const sessionBName = `s-bytes-scope-B-${Date.now()}`;
    await fx.tmux.execute(`new-session -d -s ${sessionBName}`);

    // Determine the session ID for session A (the original session).
    const sessionIdResp = await fx.tmux.execute(
      `list-sessions -F '#{session_id} #{session_name}'`,
    );
    let sessionAId: number | null = null;
    for (const line of sessionIdResp.output) {
      const m = line.match(/^\$(\d+)\s+(.+)$/);
      if (m && m[2] === fx.sessionName) {
        sessionAId = Number(m[1]);
        break;
      }
    }
    expect(sessionAId).not.toBeNull();

    // Pick each pane by its session, never by list position: list-panes -a
    // order is not a contract, and assuming it made paneA land in $B.
    const listResp = await fx.tmux.execute(
      "list-panes -a -F '#{pane_id} #{window_id} #{session_id}'",
    );
    const panes = listResp.output
      .map(parsePaneListLine)
      .filter((p) => p !== null);
    const paneA = panes.find((p) => p.sessionId === sessionAId)?.paneId;
    const paneB = panes.find((p) => p.sessionId !== sessionAId)?.paneId;
    expect(paneA).toBeDefined();
    expect(paneB).toBeDefined();

    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");

    const received = new Map<number, Uint8Array[]>();
    const dispose = client.attachBytesSink(
      {
        write(msg) {
          const arr = received.get(msg.paneId) ?? [];
          arr.push(msg.data.slice());
          received.set(msg.paneId, arr);
        },
        end() {},
      },
      { scope: sessionScope(sessionAId!) },
    );

    // Provoke A exactly once, immediately: the attach-triggered bootstrap
    // resolves over the WebSocket after attachBytesSink returns, and output
    // that beats it must still reach the scope. A's arrival is also the proof
    // the scope is live, so B's provocation below tests exclusion.
    await fx.tmux.execute(
      `send-keys -t %${paneA} "printf 'ws-%s' int21-a" Enter`,
    );
    await readUntil(
      () => textOf(received, paneA!),
      (text) => text.includes("ws-int21-a"),
      "sessionScope never delivered session A's marker",
      8_000,
    );

    await fx.tmux.execute(
      `send-keys -t %${paneB!} "printf 'ws-%s' int21-b" Enter`,
    );
    // Brief wait to catch any session B leakage.
    await new Promise<void>((r) => setTimeout(r, 500));

    // Session B's pane should not have delivered bytes to this scope.
    expect(textOf(received, paneB!)).not.toContain("ws-int21-b");

    dispose();
    await client.close();
  }, 25_000);
});

// ---------------------------------------------------------------------------
// Upstream tmux death (tmux-server-events-6sp.41l)
//
// The unit sibling (tests/unit/websocket-bridge.test.ts, "upstream close")
// drives TmuxClient's close handler through a fake transport. This one kills
// the real tmux server under a real `ws` socket and asserts what the
// browser-side WebSocketTmuxClient actually sees: its in-flight call rejects
// with the upstream's death as the reason, and its connection reaches
// `closed` — not a `ready` connection that answers BRIDGE_CLOSED forever.
//
// The server is frozen with SIGSTOP before the call is issued and then killed
// with SIGKILL, so the call is provably unanswered when tmux dies: a control
// client gets its %begin/%end for `wait-for` and a foreground `run-shell` at
// once, and a graceful kill-server drains its queue before the client sees the
// exit, so none of those leaves a call in flight. A crash is the case the
// ticket names, and the one where tmux cannot say goodbye.
// ---------------------------------------------------------------------------

// SIGKILL a process that may already be gone: ESRCH is the passing run, where
// the test itself delivered the kill. Any other failure is real and surfaces.
function killIfAlive(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

describe.skipIf(!RUN_INTEGRATION)(
  "WebSocket bridge — upstream tmux death",
  () => {
    it("killing the bridge's tmux closes the client's socket with a reason naming the upstream", async () => {
      const fx = await startFixture("upstream-death");
      const serverPid = Number(
        (await fx.tmux.execute("display-message -p '#{pid}'")).output[0],
      );
      expect(Number.isInteger(serverPid) && serverPid > 1).toBe(true);
      try {
        const { client, states, errors } = createWsBackedClient(fx.url);
        await waitForStatus(client, "ready");

        // Frozen, tmux never reads the command: it is in flight at the bridge
        // and stays so until the kill. The bridge's `call` event and its
        // write to the tmux transport are one macrotask apart from nothing;
        // readUntil observes from a later one.
        process.kill(serverPid, "SIGSTOP");
        const pending = client.execute("list-windows").catch((e: unknown) => e);
        await readUntil(
          () => fx.observabilityEvents.map((e) => e.kind),
          (kinds) => kinds.includes("call"),
          "the bridge never observed the call",
        );

        process.kill(serverPid, "SIGKILL");

        expect(await pending).toMatchObject({
          code: "BRIDGE_CLOSED",
          message: expect.stringContaining("upstream") as string,
        });
        await waitForStatus(client, "closed");
        expect(states.filter((s) => s.status === "closed")).toEqual([
          { status: "closed", reason: "transport-error" },
        ]);
        expect(states.some((s) => s.status === "reconnecting")).toBe(false);
        expect(errors).toContainEqual(
          expect.objectContaining({
            code: "BRIDGE_CLOSED",
            message: expect.stringContaining("upstream") as string,
          }),
        );
        // The bridge's own close event lands once the close handshake has
        // round-tripped, after the client already observed the close.
        await readUntil(
          () => fx.observabilityEvents.map((e) => e.kind),
          (kinds) => kinds.includes("connection-closed"),
          "the bridge never observed connection-closed",
        );
        expect(
          fx.observabilityEvents.filter((e) => e.kind === "connection-closed"),
        ).toEqual([
          expect.objectContaining({
            errorCode: "BRIDGE_CLOSED",
            reason: expect.stringContaining("upstream") as string,
          }),
        ]);
        expect(
          fx.observabilityEvents.filter((e) => e.kind === "upstream-closed"),
        ).toEqual([expect.objectContaining({ reason: "transport-error" })]);
      } finally {
        // Between SIGSTOP and SIGKILL the server is frozen, and fx.shutdown()'s
        // synchronous kill-server would block forever on a socket nobody
        // answers.
        killIfAlive(serverPid);
        await fx.shutdown();
      }
    }, 15_000);
  },
);

// ---------------------------------------------------------------------------
// Client size: every page behind the bridge shares one tmux client, and each
// page's sizes are a claim of its own on it, so a page that leaves without
// clearing takes only its own sizes (tmux-terminal-444.3bi).
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)("WebSocket bridge — client size", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await startFixture("client-size");
  });
  afterEach(async () => {
    await fx.shutdown();
  });

  // Read through the bridge's own tmux client: a `tmux display` command
  // client makes tmux recompute window sizes as it exits, which would hide a
  // size change tmux never made.
  const untilWindowSize = (size: string): Promise<unknown> =>
    readUntil(
      () =>
        fx.tmux.execute(
          `display -p -t ${fx.sessionName} "#{window_width}x#{window_height}"`,
        ),
      (r) => r.output[0] === size,
      `window size ${size}`,
    );
  const windowId = (): number =>
    Number(
      tmux(fx.socketName, [
        "display",
        "-p",
        "-t",
        fx.sessionName,
        "#{window_id}",
      ]).slice(1),
    );

  async function page(): Promise<WebSocketTmuxClient> {
    const { client } = createWsBackedClient(fx.url);
    await waitForStatus(client, "ready");
    return client;
  }

  // A page sizes its window the way a window terminal does: the overall size
  // and the window's, together.
  async function declare(
    client: WebSocketTmuxClient,
    width: number,
    height: number,
  ): Promise<void> {
    await client.setSize(width, height);
    await client.setWindowSize(windowId(), width, height);
  }

  it.each(["latest", "smallest"])(
    "window-size %s: a page that closes without clearing leaves the window at the other page's size",
    async (policy) => {
      tmux(fx.socketName, ["set", "-g", "window-size", policy]);
      const b = await page();
      await declare(b, 110, 35);
      const a = await page();
      await declare(a, 100, 30);
      await untilWindowSize("100x30");
      a.close();
      await untilWindowSize("110x35");
      b.close();
    },
    15_000,
  );

  it("the last page to close without clearing gives the window back to the other tmux clients", async () => {
    tmux(fx.socketName, ["set", "-g", "window-size", "smallest"]);
    await withSecondClient(fx.socketName, fx.sessionName, async (user) => {
      await user.setSize(120, 40);
      const a = await page();
      await declare(a, 100, 30);
      await untilWindowSize("100x30");
      a.close();
      await untilWindowSize("120x40");
    });
  }, 15_000);

  it("a lone page that declared only the overall size gives the window back when it closes", async () => {
    tmux(fx.socketName, ["set", "-g", "window-size", "smallest"]);
    await withSecondClient(fx.socketName, fx.sessionName, async (user) => {
      await user.setSize(120, 40);
      const a = await page();
      await a.setSize(100, 30);
      await untilWindowSize("100x30");
      a.close();
      await untilWindowSize("120x40");
    });
  }, 15_000);
});

// ---------------------------------------------------------------------------
// N windows on one page: each window terminal on a page declares its own
// window through the page's claim (tmux-terminal-444.3bi).
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)(
  "WebSocket bridge — N windows on one page",
  () => {
    let fx: Fixture;

    beforeEach(async () => {
      fx = await startFixture("n-windows");
    });
    afterEach(async () => {
      await fx.shutdown();
    });

    const sizeOf = (windowId: string): string =>
      tmux(fx.socketName, [
        "display",
        "-p",
        "-t",
        windowId,
        "#{window_width}x#{window_height}",
      ]);

    // Window ids of the session, growing it to `count` windows first.
    function windowIds(count: number): string[] {
      const list = (): string[] =>
        tmux(fx.socketName, [
          "list-windows",
          "-t",
          fx.sessionName,
          "-F",
          "#{window_id}",
        ])
          .split("\n")
          .filter((line) => line !== "");
      while (list().length < count) {
        tmux(fx.socketName, ["new-window", "-d", "-t", fx.sessionName]);
      }
      return list().slice(0, count);
    }

    it("N terminals on one page each read their own declared size; disposing one leaves the rest", async () => {
      const ids = windowIds(4);
      const grids = [
        { cols: 100, rows: 30 },
        { cols: 60, rows: 20 },
        { cols: 80, rows: 24 },
      ];
      const { client: page } = createWsBackedClient(fx.url);
      await waitForStatus(page, "ready");

      const errors: unknown[] = [];
      const declarers = grids.map(
        (_, i) =>
          new ClientSizeDeclarer({
            connection: page,
            windowId: ids[i] as WindowId,
            onError: (e) => errors.push(e),
          }),
      );
      declarers.forEach((d, i) => d.apply({ kind: "declare", grid: grids[i] }));
      await readUntil(
        () => grids.map((_, i) => sizeOf(ids[i])),
        (sizes) =>
          sizes.every((s, i) => s === `${grids[i].cols}x${grids[i].rows}`),
        "the windows never took their declared sizes",
      );

      declarers[1].dispose();
      await readUntil(
        () => sizeOf(ids[1]),
        (size) => size !== "60x20",
        "the disposed terminal's window kept its declared size",
      );
      expect(sizeOf(ids[0])).toBe("100x30");
      expect(sizeOf(ids[2])).toBe("80x24");
      expect(errors).toEqual([]);

      page.close();
    }, 20_000);
  },
);

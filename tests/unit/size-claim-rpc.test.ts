import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { TmuxClient } from "../../src/client.js";
import type { ClientSizeClaim } from "../../src/client-size.js";
import { TmuxInvalidCommandError } from "../../src/errors.js";
import { createMainBridge } from "../../src/connectors/electron/main.js";
import { createRendererBridge } from "../../src/connectors/electron/renderer.js";
import { parseRpcRequest } from "../../src/connectors/rpc.js";
import { WebSocketTmuxClient } from "../../src/connectors/websocket/client.js";
import {
  createWebSocketBridge,
  type WebSocketBridgeOptions,
} from "../../src/connectors/websocket/server.js";
import type {
  BrowserWebSocketLike,
  ReconnectPolicy,
  ServerWebSocketLike,
} from "../../src/connectors/websocket/types.js";
import { ClientSizeDeclarer } from "../../src/window-terminal/sizing/client-size.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { createIpcHub } from "./_helpers/ipc-hub.js";
import { MockWebSocketHub, type MockWS } from "./_helpers/websocket-hub.js";
import { replyTo } from "./_helpers/wire.js";

function tmux(
  hold: (command: string) => Promise<undefined> | undefined = () => undefined,
) {
  let receive: (input: string) => void = () => undefined;
  let onCommand: (command: string) => void = () => undefined;
  const commands: string[] = [];
  const client = new TmuxClient({
    send(line) {
      const command = line.split("\n")[0];
      commands.push(command);
      const reply = (): void => {
        receive(replyTo(line));
        onCommand(command);
      };
      const gate = hold(command);
      if (gate === undefined) queueMicrotask(reply);
      else void gate.then(reply);
      return { ok: true };
    },
    onData(listener) {
      receive = listener;
    },
    onClose() {
      // The test owns the upstream client.
    },
    close() {
      // The test owns the upstream client.
    },
  });
  receive(STARTUP_GREETING);
  return {
    client,
    take: () => commands.splice(0),
    next(command: string): Promise<void> {
      const arrived = deferred<undefined>();
      onCommand = (received) => {
        if (received === command) arrived.resolve(undefined);
      };
      return arrived.promise;
    },
  };
}

interface Proxy {
  claimSize(): ClientSizeClaim;
  close(): void | Promise<void>;
}

function electron(upstream: TmuxClient) {
  const hub = createIpcHub();
  const bridge = createMainBridge(upstream, hub.ipcMain);
  return {
    async open() {
      const renderer = createRendererBridge(hub.createRenderer().ipcRenderer);
      await hub.settled();
      return renderer;
    },
    async close() {
      await hub.settled();
      bridge.dispose();
    },
  };
}

class ServerSocket extends EventEmitter implements ServerWebSocketLike {
  readonly bufferedAmount = 0;

  constructor(private readonly browser: MockWS) {
    super();
    browser.send = (data) => {
      queueMicrotask(() =>
        this.emit("message", data, typeof data !== "string"),
      );
    };
    browser.close = (code, reason) => this.close(code, reason);
  }

  get readyState() {
    return this.browser.readyState;
  }

  send(data: string | Uint8Array): void {
    queueMicrotask(() => this.browser.fire("message", { data }));
  }

  ping(): void {
    queueMicrotask(() => this.emit("pong"));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.browser.readyState = 3;
    queueMicrotask(() => {
      this.browser.fire("close", { code, reason });
      this.emit("close", code, reason);
    });
  }

  terminate(): void {
    this.close(1006);
  }
}

function websocket(
  upstream: TmuxClient,
  {
    admit = () => undefined,
    ...options
  }: Pick<WebSocketBridgeOptions<undefined>, "maxInflight" | "authorize"> & {
    admit?: () => void | Promise<void>;
  } = {},
) {
  const hub = new MockWebSocketHub();
  const bridge = createWebSocketBridge({
    async createClient() {
      await admit();
      return upstream;
    },
    disposeClient: () => undefined,
    heartbeatIntervalMs: 0,
    ...options,
  });
  return {
    makeProxy(reconnect?: ReconnectPolicy): WebSocketTmuxClient {
      return new WebSocketTmuxClient({
        url: "ws://local",
        reconnect,
        autoConnect: false,
        createWebSocket: (url) => {
          const browser = hub.factory(url);
          const server = new ServerSocket(browser);
          browser.readyState = 1;
          void bridge.handleConnection(server);
          queueMicrotask(() => browser.fire("open", {}));
          // The hub dispatches the browser events below with their real shapes.
          return Object.assign(browser, {
            binaryType: "arraybuffer",
          }) as unknown as BrowserWebSocketLike;
        },
      });
    },
    async open() {
      const proxy = this.makeProxy();
      await proxy.connect();
      return proxy;
    },
    disconnect() {
      hub.latest().close(1006);
    },
    close: () => bridge.shutdown(),
  };
}

describe("scoped size RPC", () => {
  it.each([
    ["Electron", electron],
    ["WebSocket", websocket],
  ] as const)(
    "%s refuses bad size claims and subscription scopes before writing to tmux",
    async (_name, setup) => {
      const upstream = tmux();
      const bridge = setup(upstream.client);
      const proxy = await bridge.open();
      try {
        const claim = proxy.claimSize();
        for (const reject of [
          () => proxy.setWindowSize(0, 10001, 24),
          () => claim.setTerminalSize(0, 80, 0.5),
          () => claim.clearWindowSize(0x100000000),
        ]) {
          await expect(reject()).rejects.toMatchObject({
            code: "BRIDGE_INVALID_ARG",
          });
        }
        await expect(
          proxy.subscribeRaw("width", "%4294967296", "#{pane_width}"),
        ).rejects.toBeInstanceOf(TmuxInvalidCommandError);
        expect(upstream.take()).toEqual([]);

        await claim.setWindowSize(0, 10000, 1);
        await proxy.subscribeRaw("width", "@*", "#{?window_active,1:2,3}");
        expect(upstream.take()).toEqual([
          "refresh-client -f '!ignore-size'",
          "refresh-client -C @0:10000x1",
          "refresh-client -B 'width':'@*':'#{?window_active,1:2,3}'",
        ]);
      } finally {
        await proxy.close();
        await bridge.close();
        upstream.client.close();
      }
    },
  );

  it.each([
    ["Electron", electron],
    ["WebSocket", websocket],
  ] as const)(
    "%s returns null when requests leave recorded tmux sizes unchanged",
    async (_name, setup) => {
      const upstream = tmux();
      const bridge = setup(upstream.client);
      const proxy = await bridge.open();
      const reply = {
        commandNumber: 1,
        timestamp: 1,
        output: [],
        success: true,
      };
      try {
        await expect(proxy.setSize(80, 24)).resolves.toEqual(reply);
        expect(upstream.take()).toContain("refresh-client -C 80x24");
        await expect(proxy.setSize(80, 24)).resolves.toBeNull();
        await expect(proxy.clearWindowSize(3)).resolves.toBeNull();
        expect(upstream.take()).toEqual([]);

        const first = proxy.claimSize();
        const sameSize = proxy.claimSize();
        await expect(first.setWindowSize(3, 80, 24)).resolves.toEqual(reply);
        expect(upstream.take()).toEqual(["refresh-client -C @3:80x24"]);
        await expect(sameSize.setWindowSize(3, 80, 24)).resolves.toBeNull();
        await expect(first.release()).resolves.toBeNull();
        await expect(first.release()).resolves.toBeNull();
        await expect(proxy.claimSize().release()).resolves.toBeNull();
        expect(upstream.take()).toEqual([]);

        await expect(sameSize.release()).resolves.toEqual(reply);
        expect(upstream.take()).toEqual(["refresh-client -C @3:"]);
      } finally {
        await proxy.close();
        await bridge.close();
        upstream.client.close();
      }
    },
  );

  it.each([
    ["Electron", electron],
    ["WebSocket", websocket],
  ] as const)(
    "%s preserves separate claims on a proxy and removes all its claims on close",
    async (_name, setup) => {
      const upstream = tmux();
      const bridge = setup(upstream.client);
      let keep: Proxy | undefined;
      let leave: Proxy | undefined;
      try {
        keep = await bridge.open();
        leave = await bridge.open();

        // Both peers can use their first id independently.
        const surviving = keep.claimSize();
        const first = leave.claimSize();
        const second = leave.claimSize();
        await surviving.setTerminalSize(3, 120, 40);
        await first.setTerminalSize(3, 100, 30);
        await second.setTerminalSize(3, 90, 28);
        upstream.take();

        await second.release();
        expect(upstream.take()).toEqual([
          "refresh-client -C 100x30",
          "refresh-client -C @3:100x30",
        ]);

        await leave.claimSize().setTerminalSize(3, 80, 24);
        upstream.take();
        const restored = upstream.next("refresh-client -C @3:120x40");
        await leave.close();
        await restored;
        expect(upstream.take()).toEqual([
          "refresh-client -C 120x40",
          "refresh-client -C @3:120x40",
        ]);
        await expect(first.setSize(90, 28)).rejects.toMatchObject({
          code: "BRIDGE_CLOSED",
        });
      } finally {
        await leave?.close();
        await keep?.close();
        await bridge.close();
        upstream.client.close();
      }
    },
  );

  it("disposal waits for a terminal edit occupying the WebSocket's only call slot", async () => {
    const entered = deferred<undefined>();
    const verdict = deferred<undefined>();
    const upstream = tmux((command) => {
      if (command !== "refresh-client -C @3:90x30") return undefined;
      entered.resolve(undefined);
      return verdict.promise;
    });
    const bridge = websocket(upstream.client, { maxInflight: 1 });
    const proxy = await bridge.open();
    try {
      const survivor = proxy.claimSize();
      await survivor.setTerminalSize(3, 120, 30);
      upstream.take();
      const errors: unknown[] = [];
      const terminal = new ClientSizeDeclarer({
        connection: proxy,
        windowId: "@3",
        onError: (error) => errors.push(error),
      });
      const declared = terminal.apply({
        kind: "declare",
        grid: { cols: 90, rows: 30 },
      });
      await entered.promise;
      const disposed = terminal.dispose();
      verdict.resolve(undefined);
      await Promise.all([declared, disposed]);

      expect(errors).toEqual([]);
      expect(upstream.take()).toEqual([
        "refresh-client -C 90x30",
        "refresh-client -C @3:90x30",
        "refresh-client -C 120x30",
        "refresh-client -C @3:120x30",
      ]);
      await survivor.release();
      expect(upstream.take()).toContain("refresh-client -C @3:");
    } finally {
      verdict.resolve(undefined);
      await proxy.close();
      await bridge.close();
      upstream.client.close();
    }
  });

  it("a disposed terminal can retry its withdrawal after a bridge policy denial", async () => {
    const upstream = tmux();
    let denyRelease = true;
    const bridge = websocket(upstream.client, {
      authorize: ({ method, args }) =>
        denyRelease && method === "sizeClaim" && args[1] === "release"
          ? { allow: false, reason: "cleanup is currently denied" }
          : { allow: true },
    });
    const proxy = await bridge.open();
    try {
      const other = proxy.claimSize();
      await other.setTerminalSize(3, 120, 30);
      const failures: unknown[] = [];
      let retry: (() => Promise<void>) | undefined;
      const terminal = new ClientSizeDeclarer({
        connection: proxy,
        windowId: "@3",
        onError: (error, recovery) => {
          failures.push(error);
          retry = recovery;
        },
      });
      await terminal.apply({ kind: "declare", grid: { cols: 90, rows: 30 } });
      upstream.take();

      await terminal.dispose();
      expect(failures).toMatchObject([
        { code: "BRIDGE_COMMAND_DENIED" },
        { code: "BRIDGE_COMMAND_DENIED" },
      ]);
      expect(upstream.take()).toEqual([]);
      if (!retry) throw new Error("expected a recovery callback");

      denyRelease = false;
      await retry();
      expect(upstream.take()).toEqual([
        "refresh-client -C 120x30",
        "refresh-client -C @3:120x30",
      ]);
      await other.release();
      expect(upstream.take()).toContain("refresh-client -C @3:");
    } finally {
      await proxy.close();
      await bridge.close();
      upstream.client.close();
    }
  });

  it("a reconnected WebSocket can take a new claim but cannot edit an old one", async () => {
    const upstream = tmux();
    const bridge = websocket(upstream.client);
    const proxy = await bridge.open();
    try {
      const old = proxy.claimSize();
      await old.setTerminalSize(3, 100, 30);
      const closed = deferred<undefined>();
      proxy.on("connection-state", ({ state }) => {
        if (state.status === "closed") closed.resolve(undefined);
      });
      await proxy.close();
      await closed.promise;

      const connecting = proxy.connect();
      const current = proxy.claimSize();
      const declared = current.setTerminalSize(3, 90, 28);
      await expect(old.setTerminalSize(3, 80, 24)).rejects.toMatchObject({
        code: "BRIDGE_CLOSED",
      });
      await Promise.all([connecting, declared]);
      upstream.take();

      await old.release();
      expect(upstream.take()).toEqual([]);
      await current.release();
      expect(upstream.take()).toContain("refresh-client -C @3:");
    } finally {
      await proxy.close();
      await bridge.close();
      upstream.client.close();
    }
  });

  it("retires a size queued before welcome when the WebSocket closes", async () => {
    const upstream = tmux();
    const entered = deferred<undefined>();
    const allow = deferred<undefined>();
    const bridge = websocket(upstream.client, {
      admit: () => {
        entered.resolve(undefined);
        return allow.promise;
      },
    });
    const proxy = bridge.makeProxy();
    try {
      const connecting = expect(proxy.connect()).rejects.toMatchObject({
        code: "BRIDGE_CLOSED",
      });
      const stale = proxy.claimSize();
      const queued = expect(
        stale.setTerminalSize(3, 100, 30),
      ).rejects.toMatchObject({
        code: "BRIDGE_CLOSED",
      });
      await entered.promise;
      await proxy.close();
      allow.resolve(undefined);
      await Promise.all([connecting, queued]);
      await proxy.connect();

      await expect(stale.setTerminalSize(3, 80, 24)).rejects.toMatchObject({
        code: "BRIDGE_CLOSED",
      });
      expect(upstream.take()).toEqual([]);
    } finally {
      allow.resolve(undefined);
      await proxy.close();
      await bridge.close();
      upstream.client.close();
    }
  });

  it("a fresh WebSocket claim can queue its first edit during reconnect backoff", async () => {
    const upstream = tmux();
    const bridge = websocket(upstream.client);
    const proxy = bridge.makeProxy({
      maxAttempts: 1,
      initialDelayMs: 1,
      jitterMs: 0,
    });
    try {
      await proxy.connect();
      const backingOff = deferred<undefined>();
      proxy.on("connection-state", ({ state }) => {
        if (state.status === "reconnecting") backingOff.resolve(undefined);
      });
      bridge.disconnect();
      await backingOff.promise;

      const fresh = proxy.claimSize();
      await fresh.setTerminalSize(3, 100, 30);
      expect(upstream.take()).toContain("refresh-client -C @3:100x30");
    } finally {
      await proxy.close();
      await bridge.close();
      upstream.client.close();
    }
  });

  it.each([
    { method: "setSize", args: [0, 24] },
    { method: "setWindowSize", args: [3, 10001, 24] },
    { method: "setWindowSize", args: ["@0", 80, 24] },
    { method: "clearWindowSize", args: [2 ** 32] },
    { method: "sizeClaim", args: [1, "setSize", 0, 24] },
    { method: "sizeClaim", args: [1, "setTerminalSize", 3, 80, 10001] },
    { method: "sizeClaim", args: [1, "clearWindowSize", -1] },
    { method: "sizeClaim", args: [1, "release", 24] },
    { method: "sizeClaim", args: [0, "release"] },
    { method: "subscribeRaw", args: ["focus", "@4294967296", "#{window_id}"] },
    { method: "subscribeRaw", args: ["focus", null, "#{window_id}"] },
    { method: "subscribeRaw", args: ["focus", "@*", 1] },
  ])("rejects invalid size RPC input %j", (request) => {
    expect(() => parseRpcRequest(request)).toThrow("INVALID_ARG");
  });
});

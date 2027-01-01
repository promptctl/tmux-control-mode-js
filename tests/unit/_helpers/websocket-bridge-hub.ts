import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WebSocketTmuxClient } from "../../../src/connectors/websocket/client.js";
import {
  createWebSocketBridge,
  type WebSocketBridgeOptions,
} from "../../../src/connectors/websocket/server.js";
import type {
  BrowserWebSocketLike,
  ReconnectPolicy,
  ServerWebSocketLike,
} from "../../../src/connectors/websocket/types.js";
import { MockWebSocketHub, type MockWS } from "./websocket-hub.js";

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

  ping(token: string): void {
    queueMicrotask(() => this.emit("pong", token));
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

export function createWebSocketBridgeHub(
  createClient: WebSocketBridgeOptions<undefined>["createClient"],
  options: Pick<
    WebSocketBridgeOptions<undefined>,
    "maxInflight" | "authorize"
  > = {},
) {
  const hub = new MockWebSocketHub();
  const bridge = createWebSocketBridge({
    createClient,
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
    settled: nextTurn,
    disconnect() {
      hub.latest().close(1006);
    },
    close: () => bridge.shutdown(),
  };
}

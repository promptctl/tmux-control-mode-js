// tests/integration/demo-pane-stream-bridge.test.ts
//
// BridgePaneStreamClient over the page's real WebSocket bridge, talking to the
// demo's own bridge server in-process: the page dials it as a browser would,
// from the demo's origin, and every frame reaches the page as its own task.
// The seam cases run the server over mock tmux clients and need the network,
// not tmux. The move cases are the ones tests/integration/pane-scope.test.ts
// runs on TmuxClient, so the demo follows every move the library does; they
// drive real tmux and are gated behind TMUX_INTEGRATION=1.
//
// The demo reads the package's built dist/: run `pnpm run build` first.

import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import {
  spawnTmux,
  type TmuxTransport,
} from "@promptctl/tmux-control-mode-js/transport";
import {
  TmuxCommandError,
  serverScope,
  windowScope,
  type TopologyError,
} from "@promptctl/tmux-control-mode-js/protocol";
import { MockTmuxServer } from "../../src/mock/index.js";
import { listPaneTopology } from "../../src/protocol/encoder.js";
import { readUntil, tmux, waitForEvent } from "../helpers/integration.js";
import { describeTopologyMoves } from "../helpers/topology-moves.js";
import {
  startBridge,
  type BridgeHandle,
} from "../../examples/web-multiplexer/server/bridge.js";
import type { SpawnControlClient } from "../../examples/web-multiplexer/server/control-client.js";
import { WEB_ORIGINS } from "../../examples/web-multiplexer/shared/config.js";
import type { TmuxBridge } from "../../examples/web-multiplexer/web/bridge.js";
import { BridgePaneStreamClient } from "../../examples/web-multiplexer/web/pane-stream-bridge.js";
import {
  webSocketBridge,
  type CreateWebSocket,
} from "../../examples/web-multiplexer/web/ws-bridge.js";

/** A browser's WebSocket on the demo page: it sends the page's Origin, and
 *  hands the page each frame as a task of its own. Node's `ws` speaks the
 *  browser API, but its binaryType also admits Node-only values the browser
 *  type does not list. */
const pageSocket: CreateWebSocket = (url, protocols) =>
  new WebSocket(url, protocols, {
    headers: { Origin: WEB_ORIGINS[0] },
    allowSynchronousEvents: false,
  }) as unknown as ReturnType<CreateWebSocket>;

let servers: BridgeHandle[] = [];
let pages: TmuxBridge[] = [];
afterEach(async () => {
  // A page left connected would dial the closed server for ever.
  pages.forEach((bridge) => bridge.disconnect());
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
  pages = [];
});

/** The demo page, on a bridge server whose tmux clients `spawnClient` makes. */
async function page(spawnClient: SpawnControlClient): Promise<{
  bridge: TmuxBridge;
  conn: BridgePaneStreamClient;
}> {
  const server = startBridge({
    port: 0,
    spawnClient,
    startFirehose: () => ({
      start: () => Promise.resolve(),
      stop: () => undefined,
    }),
    complete: () => Promise.reject(new Error("the copilot is not used here")),
  });
  servers.push(server);
  const { port } = await server.listening;
  const bridge = webSocketBridge(
    { protocol: "http:", host: `127.0.0.1:${port}` },
    pageSocket,
  );
  pages.push(bridge);
  const conn = new BridgePaneStreamClient(bridge);
  bridge.connect();
  await readUntil(
    () => conn.connectionState.status,
    (status) => status === "ready",
    "the page's connection never became ready",
  );
  return { bridge, conn };
}

/** A tmux client over `server`, attached; `transport` may stand between. */
function mockClient(
  server: MockTmuxServer,
  transport: TmuxTransport = server,
): TmuxClient {
  const client = new TmuxClient(transport);
  server.start();
  return client;
}

const noSink = { write: () => undefined, end: () => undefined };

describe("BridgePaneStreamClient command seam", () => {
  it("rejects a direct command refusal and accepts an empty refresh of a missing window", async () => {
    const refused = "list-panes -t @9";
    const refresh = listPaneTopology({ windowId: 9 });
    const queries: string[] = [];
    const tmuxServer = new MockTmuxServer({
      respond: (command) => {
        queries.push(command);
        if (command === refused)
          return { kind: "error", output: ["can't find window: @9"] };
        if (command === refresh) return { kind: "ok", output: [] };
      },
    });
    const { conn } = await page(() => mockClient(tmuxServer));
    const reported: TopologyError[] = [];
    conn.on("topology-error", (ev) => reported.push(ev.error));

    await expect(conn.execute(refused)).rejects.toBeInstanceOf(
      TmuxCommandError,
    );
    conn.attachBytesSink(noSink, { scope: windowScope(9) });
    const closed = waitForEvent(
      conn,
      "window-close",
      (ev) => ev.windowId === 9,
    );
    tmuxServer.emit({ type: "window-close", windowId: 9 });
    await closed;
    // The router asked for the window's panes as the close reached it, before
    // this command, so its reply has been handled once this one's has.
    await conn.execute("display-message -p barrier");

    expect(queries).toContain(refresh);
    expect(reported).toEqual([]);
  });

  it("retires the failed listing on a bridge disconnect and keeps the scoped sink", async () => {
    // The server's tmux client ends with the router's first command in flight.
    let loseOnCommand = false;
    const tmuxServer = new MockTmuxServer();
    const dying: TmuxTransport = {
      send: (command) => {
        if (loseOnCommand) {
          tmuxServer.close();
          return { ok: true };
        }
        return tmuxServer.send(command);
      },
      onData: (cb) => tmuxServer.onData(cb),
      onClose: (cb) => tmuxServer.onClose(cb),
      close: () => tmuxServer.close(),
    };
    const { conn } = await page(() => mockClient(tmuxServer, dying));
    const reported: TopologyError[] = [];
    conn.on("topology-error", (ev) => reported.push(ev.error));
    const unavailable = waitForEvent(
      conn,
      "connection-state",
      ({ state }) => state.status !== "ready",
    );
    let ended = false;
    loseOnCommand = true;

    const stop = conn.attachBytesSink(
      { ...noSink, end: () => (ended = true) },
      { scope: windowScope(1) },
    );
    await unavailable;

    expect(ended).toBe(false);
    expect(reported).toEqual([]);
    stop();
  });

  it("delivers connection-state after the consumer code running when the bridge closed, never inside it", async () => {
    const tmuxServer = new MockTmuxServer();
    const { bridge, conn } = await page(() => mockClient(tmuxServer));
    const order: string[] = [];
    conn.on("connection-state", ({ state }) => order.push(state.status));
    conn.attachBytesSink(
      {
        write: () => {
          order.push("write");
          bridge.disconnect();
          order.push("write returned");
        },
        end: () => undefined,
      },
      { scope: serverScope },
    );

    tmuxServer.emitOutput(1, new Uint8Array([0x61]));
    await readUntil(
      () => order,
      (seen) => seen.includes("closed"),
      "the page never heard its bridge close",
    );

    expect(order).toEqual(["write", "write returned", "closed"]);
  });

  it("retires the router's connection before consumers hear it closed, so a window sink attached then asks nothing of it", async () => {
    const { bridge, conn } = await page(() => mockClient(new MockTmuxServer()));
    const calls: string[] = [];
    bridge.onWire((entry) => {
      if (entry.dir === "out") calls.push(entry.call.kind);
    });
    let attachedOnClose = false;
    conn.on("connection-state", ({ state }) => {
      if (state.status !== "closed") return;
      conn.attachBytesSink(noSink, { scope: windowScope(1) });
      attachedOnClose = true;
    });

    // The close, and whatever its handlers set off, runs inside disconnect().
    bridge.disconnect();

    // A bootstrap on the dropped connection would be a call on the wire.
    expect(attachedOnClose).toBe(true);
    expect(calls).toEqual([]);
  });
});

describeTopologyMoves("BridgePaneStreamClient", async (socketName, session) => {
  tmux(socketName, ["new-session", "-d", "-s", session]);
  const { bridge, conn } = await page(
    () =>
      new TmuxClient(
        spawnTmux(["attach-session", "-t", session], {
          socketPath: socketName,
        }),
      ),
  );
  return { conn, close: () => bridge.disconnect() };
});

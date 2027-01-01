// tests/integration/demo-bridge-server.test.ts
//
// The demo's bridge server, run whole on a free loopback port over mock tmux
// clients: only the demo page's origin reaches tmux or the LLM, the server
// listens on loopback only, a page is handed its tmux client only once tmux
// has attached it, and no bad frame or broken socket takes the server down.
// Needs the network, not tmux, so it is not gated on TMUX_INTEGRATION.

import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "node:net";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { MockTmuxServer } from "../../src/mock/index.js";
// The demo resolves the package to dist/, so its clients come from there too.
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import {
  WebSocketTmuxClient,
  type WebSocketTmuxClientOptions,
} from "@promptctl/tmux-control-mode-js/websocket/client";
import type { ConnectionState } from "@promptctl/tmux-control-mode-js/protocol";
import {
  startBridge,
  type BridgeHandle,
} from "../../examples/web-multiplexer/server/bridge.js";
import { chatCompletion } from "../../examples/web-multiplexer/server/llm-client.js";
import {
  FIREHOSE_WS_PATH,
  TMUX_WS_PATH,
  WEB_ORIGINS,
} from "../../examples/web-multiplexer/shared/config.js";
import { MIRROR_WS_PATH } from "../../examples/web-multiplexer/shared/mirror-frame.js";
import { COLLAB_WS_PATH } from "../../examples/web-multiplexer/shared/collab-frame.js";
import {
  COPILOT_MAX_REQUEST_BYTES,
  COPILOT_PATH,
} from "../../examples/web-multiplexer/shared/copilot-frame.js";
import type { CompleteChat } from "../../examples/web-multiplexer/server/copilot.js";
import { deferred } from "../../examples/web-multiplexer/web/test-utils.js";
import { waitForState } from "../helpers/integration.js";
import { PAGE_RECONNECT } from "../../examples/web-multiplexer/web/ws-bridge.ts";

const PAGE = WEB_ORIGINS[0];

type PageSocketFactory = NonNullable<
  WebSocketTmuxClientOptions["createWebSocket"]
>;
/** A browser's WebSocket on the demo page: it sends the page's Origin. Node's
 *  `ws` speaks the browser API, but its binaryType also admits Node-only
 *  values the browser type does not list. */
const pageSocket: PageSocketFactory = (url, protocols) =>
  new WebSocket(url, protocols, {
    headers: { Origin: PAGE },
  }) as unknown as ReturnType<PageSocketFactory>;
const EVIL = "http://evil.com:44173";

interface Rig {
  readonly bridge: BridgeHandle;
  readonly port: number;
  /** How many tmux clients the server has spawned. */
  spawned(): number;
  /** How many times the server has called the LLM. */
  llmCalls(): number;
}

let open: Rig[] = [];
afterEach(async () => {
  await Promise.all(open.map((rig) => rig.bridge.close()));
  open = [];
});

/** Run a page's startup against the mock transport, with control over when
 * its startup reply and exit reach the bridge. */
async function startRig(
  start: (server: MockTmuxServer) => void = (server) => server.start(),
  complete: CompleteChat = () => Promise.resolve("ok"),
): Promise<Rig> {
  let spawned = 0;
  let llmCalls = 0;
  const bridge = startBridge({
    port: 0,
    spawnClient: () => {
      spawned += 1;
      const server = new MockTmuxServer();
      const client = new TmuxClient(server);
      queueMicrotask(() => start(server));
      return client;
    },
    startFirehose: () => ({
      start: () => Promise.resolve(),
      stop: () => undefined,
    }),
    complete: (messages, signal) => {
      llmCalls += 1;
      return complete(messages, signal);
    },
  });
  const { port } = await bridge.listening;
  const rig = {
    bridge,
    port,
    spawned: () => spawned,
    llmCalls: () => llmCalls,
  };
  open.push(rig);
  return rig;
}

/** The status an upgrade request gets: 101 when it opens. */
function upgradeStatus(
  port: number,
  path: string,
  origin: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: { Origin: origin },
    });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      resolve(101);
      ws.terminate();
    });
    ws.on("error", reject);
  });
}

/** A page's library client on `/ws`, retrying as the page does, at its
 *  first state past connecting, and the errors it reported on the way. */
async function pageState(port: number): Promise<{
  client: WebSocketTmuxClient;
  state: ConnectionState;
  errors: string[];
}> {
  const errors: string[] = [];
  const client = new WebSocketTmuxClient({
    url: `ws://127.0.0.1:${port}${TMUX_WS_PATH}`,
    createWebSocket: pageSocket,
    reconnect: PAGE_RECONNECT,
    onError: (err) => errors.push(err.message),
  });
  const state = await waitForState(
    client,
    (next) => next.status !== "connecting",
  );
  return { client, state, errors };
}

interface Reply {
  readonly status: number;
  readonly allow: string | undefined;
  readonly body: string;
}

interface Send {
  readonly method?: string;
  readonly path?: string;
  readonly body?: Buffer;
}

function send(
  port: number,
  origin: string,
  { method = "POST", path = COPILOT_PATH, body = Buffer.alloc(0) }: Send = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { Origin: origin, "content-type": "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            allow: res.headers.allow,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function post(port: number, origin: string, body: Buffer): Promise<Reply> {
  return send(port, origin, { body });
}

const MESSAGES = JSON.stringify({
  messages: [{ role: "user", content: "hi" }],
});

describe("the demo bridge server", () => {
  it("listens on loopback only", async () => {
    const rig = await startRig();
    expect((await rig.bridge.listening).address).toBe("127.0.0.1");
  });

  it.each([TMUX_WS_PATH, FIREHOSE_WS_PATH, MIRROR_WS_PATH, COLLAB_WS_PATH])(
    "refuses another site's page on %s with 403, before any tmux client exists",
    async (path) => {
      const rig = await startRig();
      expect(await upgradeStatus(rig.port, path, EVIL)).toBe(403);
      expect(rig.spawned()).toBe(0);
    },
  );

  it("hands the demo page a tmux client it can run commands on", async () => {
    const rig = await startRig();
    const { client, state } = await pageState(rig.port);
    try {
      expect(state.status).toBe("ready");
      await expect(client.execute("list-sessions")).resolves.toMatchObject({
        success: true,
      });
    } finally {
      await client.close();
    }
  });

  it.each([
    {
      reason: "no sessions",
      start(server: MockTmuxServer) {
        server.emit({ type: "exit", reason: "no sessions" });
        server.close();
      },
    },
    {
      reason: "tmux command failed (%error)",
      start(server: MockTmuxServer) {
        const guard = { timestamp: 1, commandNumber: 1, flags: 0 } as const;
        server.emit({ type: "begin", ...guard });
        server.emit({ type: "error", ...guard });
        // No exit yet: the bridge must reject on the startup reply alone.
      },
    },
  ])(
    "sends no welcome and reports $reason to the retrying page",
    async ({ start, reason }) => {
      const rig = await startRig(start);
      const { client, state } = await pageState(rig.port);
      try {
        expect(state).toMatchObject({
          status: "reconnecting",
          lastError: { message: expect.stringContaining(reason) },
        });
        expect(rig.spawned()).toBe(1);
      } finally {
        await client.close();
      }
    },
  );

  it("closes a peer that skips hello with 1002 and serves the next page", async ({
    signal,
  }) => {
    const rig = await startRig();
    const bad = new WebSocket(`ws://127.0.0.1:${rig.port}${TMUX_WS_PATH}`, {
      headers: { Origin: PAGE },
    });
    const terminateBad = () => bad.terminate();
    signal.addEventListener("abort", terminateBad, { once: true });
    const replies: unknown[] = [];
    const close = new Promise<{ code: number; reason: string }>(
      (resolve, reject) => {
        bad.once("open", () =>
          bad.send(JSON.stringify({ k: "ping", id: "early" })),
        );
        bad.on("message", (data) => {
          try {
            replies.push(JSON.parse(data.toString()) as unknown);
          } catch (err) {
            reject(err);
          }
        });
        bad.once("close", (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        );
        bad.on("error", reject);
      },
    );

    try {
      await expect(close).resolves.toMatchObject({
        code: 1002,
        reason: expect.stringContaining("before hello"),
      });
      expect(replies).toMatchObject([
        { k: "error", fatal: true, error: { code: "BRIDGE_PROTOCOL_ERROR" } },
      ]);
      expect(rig.spawned()).toBe(0);
    } finally {
      signal.removeEventListener("abort", terminateBad);
      terminateBad();
    }

    const { client, state } = await pageState(rig.port);
    try {
      expect(state.status).toBe("ready");
      await expect(client.execute("list-sessions")).resolves.toMatchObject({
        success: true,
      });
      expect(rig.spawned()).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("survives a client that writes garbage onto an upgraded socket", async () => {
    const rig = await startRig();
    await new Promise<void>((resolve, reject) => {
      const raw = connect(rig.port, "127.0.0.1", () => {
        raw.write(
          [
            `GET ${TMUX_WS_PATH} HTTP/1.1`,
            `Host: 127.0.0.1:${rig.port}`,
            `Origin: ${PAGE}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n"),
        );
      });
      raw.once("data", () => {
        // An unmasked frame with reserved bits set: invalid from a client.
        raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
      });
      raw.on("close", () => resolve());
      raw.on("error", reject);
    });

    const { client, state } = await pageState(rig.port);
    await client.close();
    expect(state.status).toBe("ready");
  });

  it("survives another site's page resetting the socket it was refused on", async () => {
    const rig = await startRig();
    const heard = deferred<string>();
    const warn = vi
      .spyOn(console, "warn")
      .mockImplementation((message: unknown) => {
        if (
          typeof message === "string" &&
          message.startsWith("[bridge] upgrade socket:")
        ) {
          heard.resolve(message);
        }
      });
    try {
      const raw = connect(rig.port, "127.0.0.1", () => {
        raw.write(
          [
            `GET ${TMUX_WS_PATH} HTTP/1.1`,
            `Host: 127.0.0.1:${rig.port}`,
            `Origin: ${EVIL}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n"),
        );
      });
      raw.on("error", () => undefined);
      // The peer resets once it has read the 403: the server's end of the
      // socket is still open to read, so the reset reaches it as an error.
      raw.once("data", () => raw.resetAndDestroy());

      expect(await heard.promise).toMatch(/ECONNRESET/);
      expect(await upgradeStatus(rig.port, TMUX_WS_PATH, EVIL)).toBe(403);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses the copilot to another site's page, and calls no LLM", async () => {
    const rig = await startRig();
    const reply = await post(rig.port, EVIL, Buffer.from(MESSAGES));
    expect(reply.status).toBe(403);
    expect(rig.llmCalls()).toBe(0);
  });

  it("answers a copilot body one byte over the cap with 413 and the typed refusal, and calls no LLM", async () => {
    const rig = await startRig();
    const reply = await post(
      rig.port,
      PAGE,
      Buffer.alloc(COPILOT_MAX_REQUEST_BYTES + 1, 0x20),
    );
    expect([reply.status, JSON.parse(reply.body)]).toEqual([
      413,
      {
        ok: false,
        error: `copilot request too large: over the ${COPILOT_MAX_REQUEST_BYTES}-byte limit`,
      },
    ]);
    expect(rig.llmCalls()).toBe(0);
  });

  it("answers a malformed copilot body with 400 and the typed refusal, and calls no LLM", async () => {
    const rig = await startRig();
    const reply = await post(rig.port, PAGE, Buffer.from("{not json"));
    expect([reply.status, JSON.parse(reply.body)]).toEqual([
      400,
      {
        ok: false,
        error: expect.stringMatching(
          /^malformed copilot request: the body is not JSON: /,
        ) as unknown,
      },
    ]);
    expect(rig.llmCalls()).toBe(0);
  });

  it("answers a path it does not serve with 404, and the copilot's path by another method with 405", async () => {
    const rig = await startRig();
    expect(
      await send(rig.port, PAGE, { method: "GET", path: "/" }),
    ).toMatchObject({ status: 404 });
    expect(await send(rig.port, PAGE, { method: "GET" })).toMatchObject({
      status: 405,
      allow: "POST",
    });
  });

  it("relays the demo page's copilot request to the LLM", async () => {
    const rig = await startRig();
    const reply = await post(rig.port, PAGE, Buffer.from(MESSAGES));
    expect(reply).toEqual({
      status: 200,
      body: JSON.stringify({ ok: true, content: "ok" }),
    });
    expect(rig.llmCalls()).toBe(1);
  });

  it("closes once however many callers ask, without waiting on an LLM that has not answered", async () => {
    const asked = deferred<undefined>();
    const rig = await startRig(undefined, () => {
      asked.resolve(undefined);
      return new Promise<string>(() => undefined);
    });
    const reply = post(rig.port, PAGE, Buffer.from(MESSAGES));
    await asked.promise;

    const closing = rig.bridge.close();
    expect(rig.bridge.close()).toBe(closing);
    await closing;
    // The request's socket went with the server.
    await expect(reply).rejects.toThrow();
  });
});

describe("the copilot's LLM call", () => {
  let stalled: Server | undefined;
  afterEach(() => {
    stalled?.closeAllConnections();
    stalled?.close();
    stalled = undefined;
  });

  it("stops waiting on an endpoint that never answers once its signal aborts", async () => {
    // An endpoint that accepts the request and never answers.
    stalled = createServer(() => undefined);
    const listening = new Promise<AddressInfo>((resolve) =>
      stalled!.listen(0, "127.0.0.1", () =>
        resolve(stalled!.address() as AddressInfo),
      ),
    );
    const { port } = await listening;
    const deadline = new AbortController();

    const reply = chatCompletion(
      [{ role: "user", content: "hi" }],
      { baseUrl: `http://127.0.0.1:${port}/v1`, model: "m", apiKey: "k" },
      deadline.signal,
    );
    deadline.abort(new Error("the LLM took too long"));

    await expect(reply).rejects.toThrow("the LLM took too long");
  });
});

// examples/web-multiplexer/server/bridge.ts
// Bridge server: exposes tmux to the demo page over WebSocket.
//
// Architecture:
//   page (library WebSocket client) <-- /ws --> bridge <-- tmux -C --> tmux
//   page <-- pane-output frames (/firehose-ws) -- bridge <-- pipe-pane taps
//   page -- POST /copilot/suggest --> bridge --> the LLM
//
// [LAW:one-source-of-truth] /ws is the library's own bridge and wire
// (`createWebSocketBridge` here, `WebSocketTmuxClient` on the page); the demo
// adds no protocol of its own on it.

import {
  createServer,
  STATUS_CODES,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { createWebSocketBridge } from "@promptctl/tmux-control-mode-js/websocket";
import { PaneFirehose } from "./pane-firehose.js";
import { FirehoseEndpoint, type StartFirehose } from "./firehose-endpoint.js";
import {
  spawnDemoClient,
  whenReady,
  type SpawnControlClient,
} from "./control-client.js";
import {
  BRIDGE_HOST,
  BRIDGE_PORT,
  TMUX_WS_PATH,
  WEB_PORT,
} from "../shared/config.js";
import {
  admitHttp,
  admitUpgrade,
  type HttpRoute,
  type HttpRefusal,
  type Route,
} from "./trust-gate.js";
import { MirrorRegistry, type MirrorViewer } from "./mirror-registry.js";
import { CollabInput } from "./collab-input.js";
import {
  parseMirrorPane,
  MIRROR_WS_PATH,
  type MirrorControlFrame,
} from "../shared/mirror-frame.js";
import { COLLAB_WS_PATH } from "../shared/collab-frame.js";
import {
  COPILOT_MAX_REQUEST_BYTES,
  COPILOT_PATH,
  parseCopilotRequest,
  refusalResponse,
  type CopilotRefusal,
} from "../shared/copilot-frame.js";
import { readBoundedBody, suggest, type CompleteChat } from "./copilot.js";
import { chatCompletion, llmConfigFromEnv } from "./llm-client.js";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";
import { describeError } from "../shared/describe-error.js";

// ---------------------------------------------------------------------------
// Pane viewers: /mirror-ws (read-only) and /collab-ws (read-write)
// ---------------------------------------------------------------------------

/** What a viewer socket's inbound frame does, for the pane it views. */
type ViewerInbound = (paneId: number, raw: Buffer, isBinary: boolean) => void;

/**
 * Wire a WebSocket to the registry as a viewer of the pane named in its query
 * string (`?pane=%3`): binary frames carry pane bytes (seed then live), JSON
 * text frames carry lifecycle (size / viewers / gone / error).
 * [LAW:one-source-of-truth] The one viewer lifecycle; a mirror and a
 * collaborator differ only in `inbound`.
 */
function attachViewer(
  ws: WebSocket,
  registry: MirrorRegistry,
  requestUrl: string,
  route: "mirror" | "collab",
  inbound: ViewerInbound,
): void {
  const q = requestUrl.indexOf("?");
  const paneId = parseMirrorPane(q === -1 ? "" : requestUrl.slice(q));
  const send = (frame: MirrorControlFrame): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };

  if (paneId === null) {
    send({ kind: "error", message: `${route} requires a ?pane=%N query` });
    ws.close();
    return;
  }

  const viewer: MirrorViewer = {
    sendControl: send,
    sendBytes: (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    },
    close: () => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close();
      }
    },
  };

  ws.on("message", (raw: Buffer, isBinary: boolean) =>
    inbound(paneId, raw, isBinary),
  );
  // [LAW:no-ambient-temporal-coupling] The registration is held as its
  //   promise, so a socket that closes during the seed disposes once the seed
  //   is done, with no flag recording which came first.
  const registered = registry.addViewer(paneId, viewer);
  ws.on("close", () => {
    void registered.then((dispose) => dispose());
  });
}

/**
 * Wire a `/mirror-ws` socket as a read-only viewer. MUTE by construction: no
 * inbound frame reaches tmux. [LAW:single-enforcer] [LAW:no-silent-failure]
 * One read-only contract, enforced server-side too: any inbound frame is
 * misuse and closes the socket loudly. A legitimate viewer never sends.
 */
function handleMirrorConnection(
  ws: WebSocket,
  registry: MirrorRegistry,
  requestUrl: string,
): void {
  attachViewer(ws, registry, requestUrl, "mirror", () =>
    ws.close(1003, "mirror is read-only"),
  );
}

/**
 * Wire a `/collab-ws` socket as a READ-WRITE collaborator: the mirror's
 * output, plus one capability — an inbound binary frame's bytes go to the
 * pane via `sendKeyBytes`. Many browsers can collaborate on one pane; tmux
 * serialises their input and the result fans back through the shared tap, so
 * "two browsers, one pane" needs no CRDT. [LAW:composability]
 * [LAW:no-silent-failure] A text frame is misuse, not data: it closes the
 * socket (1003).
 */
export function handleCollabConnection(
  ws: WebSocket,
  registry: MirrorRegistry,
  input: CollabInput,
  requestUrl: string,
): void {
  attachViewer(ws, registry, requestUrl, "collab", (paneId, raw, isBinary) => {
    if (isBinary) void input.sendKeyBytes(paneId, raw);
    else ws.close(1003, "collab expects binary input frames");
  });
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------

/** A running bridge server. */
export interface BridgeHandle {
  /** Where the server listens, once it does. [LAW:no-ambient-temporal-coupling]
   *  A caller waits on this, not on time, before it connects. */
  readonly listening: Promise<AddressInfo>;
  /** Tear down every connection and the listener; resolves once each page's
   *  tmux client is disposed and the listener has closed. A second call
   *  returns the same teardown. */
  close(): Promise<void>;
}

/** What `startBridge` runs on. Every field defaults to the live demo's.
 *  [LAW:effects-at-boundaries] tmux, the taps, the LLM and time come in here,
 *  so a test runs the whole server over doubles of each. */
export interface BridgeOptions {
  /** 0 lets the OS pick a free port (tests). */
  readonly port?: number;
  /** Spawns the `tmux -C` client each `/ws` page and the firehose run on. */
  readonly spawnClient?: SpawnControlClient;
  readonly startFirehose?: StartFirehose;
  /** The co-pilot's LLM call; by default the env-configured endpoint. */
  readonly complete?: CompleteChat;
  /** Keeps every deadline and respawn window the server runs. */
  readonly clock?: Clock;
}

// ---------------------------------------------------------------------------
// AI co-pilot — the one outbound LLM effect (HTTP POST /copilot/suggest)
// ---------------------------------------------------------------------------

/** How long a client may take to send a whole request, its body included. */
const REQUEST_TIMEOUT_MS = 10_000;

const REFUSAL_STATUS: Record<CopilotRefusal, 400 | 413> = {
  "too-large": 413,
  malformed: 400,
};

/** Write a JSON body with the given status. */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

/**
 * Answer a `/copilot/suggest` POST. [LAW:no-silent-failure] An oversized body
 * is a 413 and a malformed one a 400, each with the typed reply the page
 * reads; an LLM failure is a 200 `{ ok: false }` the page renders.
 */
async function handleCopilotRequest(
  req: IncomingMessage,
  res: ServerResponse,
  complete: CompleteChat,
  clock: Clock,
): Promise<void> {
  const parsed = parseCopilotRequest(
    await readBoundedBody(req, COPILOT_MAX_REQUEST_BYTES),
  );
  if (parsed.kind === "refused") {
    writeJson(res, REFUSAL_STATUS[parsed.refusal], refusalResponse(parsed));
    return;
  }
  writeJson(res, 200, await suggest(parsed.request, complete, clock));
}

/** The LLM endpoint the environment names, logged once as it is chosen. */
function completeFromEnv(): CompleteChat {
  const config = llmConfigFromEnv();
  console.log(
    `[bridge] AI co-pilot at POST ${COPILOT_PATH} → LLM ${config.baseUrl} (${config.model})`,
  );
  return (messages, signal) => chatCompletion(messages, config, signal);
}

function writeRefusal(res: ServerResponse, refusal: HttpRefusal): void {
  res.writeHead(refusal.status, {
    "content-type": "text/plain",
    ...(refusal.status === 405 ? { allow: refusal.allow } : {}),
  });
  res.end(`${refusal.reason}\n`);
}

/**
 * Construct the HTTP + WebSocket bridge and start listening. Returns a handle
 * whose `close()` centralizes teardown (Ctrl+C, watcher restart, test cleanup)
 * through one path. [LAW:single-enforcer]
 *
 * The process entry (`server/main.ts`) owns the signal handlers; importing
 * this module performs no I/O; `options` lets a test run the whole server
 * on a free port over its own tmux. [LAW:effects-at-boundaries]
 */
export function startBridge(options: BridgeOptions = {}): BridgeHandle {
  const port = options.port ?? BRIDGE_PORT;
  const spawnClient = options.spawnClient ?? spawnDemoClient;
  // [LAW:no-ambient-temporal-coupling] One clock for every deadline below.
  const clock = options.clock ?? SYSTEM_CLOCK;
  const startFirehose: StartFirehose =
    options.startFirehose ??
    ((execute, sink) => new PaneFirehose(execute, sink, { clock }));
  const complete: CompleteChat = options.complete ?? completeFromEnv();

  // The AI co-pilot's LLM call is the one plain-HTTP route: a request /
  // response RPC, not a stream. [LAW:decomposition]
  const httpRoutes: Record<
    HttpRoute,
    (req: IncomingMessage, res: ServerResponse) => void
  > = {
    copilot: (req, res) => {
      handleCopilotRequest(req, res, complete, clock).catch((err: unknown) => {
        // [LAW:no-silent-failure] The request's own stream failed: its client
        //   is gone, so the failure is logged here and the socket let go.
        console.warn("[bridge] copilot request failed:", err);
        res.destroy();
      });
    },
  };

  const httpServer = createServer(
    { requestTimeout: REQUEST_TIMEOUT_MS },
    (req, res) => {
      // [LAW:single-enforcer] The same gate as every upgrade: a cross-site
      // POST would otherwise spend the user's LLM credentials.
      const admission = admitHttp(req);
      if (admission.kind === "refused") {
        console.warn(`[bridge] refused HTTP: ${admission.reason}`);
        writeRefusal(res, admission);
        return;
      }
      httpRoutes[admission.route](req, res);
    },
  );

  const mirrorRegistry = new MirrorRegistry(spawnClient, clock);
  // The collaborative endpoint reuses the SAME mirror registry for output
  // (one tap per pane, shared with read-only viewers — a read-only mirror and
  // a writable collaborator of one pane share its byte stream and viewer count)
  // and adds the write side via a dedicated `CollabInput`. [LAW:one-source-of-
  // truth] one pane, one tap, regardless of how each browser connects.
  const collabInput = new CollabInput(spawnClient, clock);

  // [LAW:types-are-the-program] One handler per route, keyed by `Route` like
  // the gate's path table: a route missing from either does not compile.
  // Each page gets its own tmux client, so one page's session never reaches
  // another's. [LAW:no-ambient-temporal-coupling] The library sends its
  // welcome once `createClient` returns, so the client is handed over only
  // once tmux has attached it (`whenReady`).
  // [LAW:types-are-the-program] The demo attaches to whatever session the
  // server has, so no target can be refused for good: a tmux that ends first,
  // or never answers, is a failure the page retries, carrying tmux's reason.
  const tmuxBridge = createWebSocketBridge({
    createClient: async () => whenReady(spawnClient(), clock),
    disposeClient: (client: TmuxClient) => client.close(),
  });

  const firehoseEndpoint = new FirehoseEndpoint(
    spawnClient,
    startFirehose,
    clock,
  );

  const routes: Record<
    Route,
    (ws: WebSocket, request: IncomingMessage) => void
  > = {
    tmux: (ws, request) => {
      tmuxBridge
        .handleConnection(ws, {
          url: request.url,
          headers: request.headers,
          remoteAddress: request.socket.remoteAddress,
        })
        .catch((err: unknown) =>
          console.error("[bridge] tmux connection failed:", err),
        );
    },
    firehose: (ws) => firehoseEndpoint.accept(ws),
    mirror: (ws, request) =>
      handleMirrorConnection(ws, mirrorRegistry, request.url ?? ""),
    collab: (ws, request) =>
      handleCollabConnection(
        ws,
        mirrorRegistry,
        collabInput,
        request.url ?? "",
      ),
  };

  // [LAW:single-enforcer] One `upgrade` router: every socket passes the trust
  //   gate before any upgrade, then one `noServer` WebSocketServer upgrades it.
  //   (Two `WebSocketServer({server})` on one HTTP server each handle every
  //   upgrade and abort the other's handshake, hence `noServer`.)
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (request, socket, head) => {
    // [LAW:no-silent-failure] Node takes its own 'error' listener off a socket
    //   before it emits `upgrade`, and an unheard 'error' is an uncaught
    //   exception: a peer resetting the socket it was refused on would end
    //   the process. The socket is heard here until `ws` takes it over.
    const onSocketError = (err: Error): void =>
      console.warn(`[bridge] upgrade socket: ${describeError(err)}`);
    socket.on("error", onSocketError);
    const admission = admitUpgrade(request);
    if (admission.kind === "refused") {
      console.warn(`[bridge] refused upgrade: ${admission.reason}`);
      socket.end(
        `HTTP/1.1 ${admission.status} ${STATUS_CODES[admission.status]}\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off("error", onSocketError);
      // [LAW:no-silent-failure] `ws` throws an unheard 'error' as an uncaught
      // exception, so every socket gets its listener here, once, before any
      // route sees it.
      ws.on("error", (err) =>
        console.error(`[bridge] ${admission.route} socket error:`, err),
      );
      console.log(`[bridge] ${admission.route} connected`);
      try {
        routes[admission.route](ws, request);
      } catch (err) {
        console.error(`[bridge] ${admission.route} connection failed:`, err);
        ws.close();
      }
    });
  });

  const listening = new Promise<AddressInfo>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.once("listening", () => {
      // [LAW:parse-dont-validate] Read once, here: everything after holds
      // the TCP address, never the pipe name or null `address()` admits.
      const address = httpServer.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`bridge is listening on ${address}, not a TCP port`));
        return;
      }
      console.log(
        `[bridge] listening on http://${BRIDGE_HOST}:${address.port} (WS at ${TMUX_WS_PATH})`,
      );
      console.log(
        `[bridge] read-only pane mirror at ${MIRROR_WS_PATH}?pane=%N`,
      );
      console.log(`[bridge] collaborative pane at ${COLLAB_WS_PATH}?pane=%N`);
      console.log(
        `[bridge] open the Vite dev server (default http://localhost:${WEB_PORT})`,
      );
      resolve(address);
    });
  });
  httpServer.listen(port, BRIDGE_HOST);

  async function shutdown(): Promise<void> {
    firehoseEndpoint.close("bridge shutting down");
    mirrorRegistry.close();
    collabInput.close();
    wss.close();
    const closed = new Promise<void>((resolve, reject) =>
      httpServer.close((err) => (err ? reject(err) : resolve())),
    );
    // A request still in flight (a copilot call waiting on its LLM) would
    // hold the listener open until it answered; the server is going, so its
    // sockets go now.
    httpServer.closeAllConnections();
    await Promise.all([tmuxBridge.shutdown(), closed]);
  }

  // [LAW:single-enforcer] One teardown, however many callers ask for it.
  let closing: Promise<void> | undefined;
  return {
    listening,
    close(): Promise<void> {
      closing ??= shutdown();
      return closing;
    },
  };
}

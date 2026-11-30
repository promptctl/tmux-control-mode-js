// examples/web-multiplexer/electron/main.ts
// Electron main-process entry for the web-multiplexer demo: the composition
// root that binds Electron, tmux and the filesystem to the demo's host.
//
//   1. Remove the files of dead tmux sockets, so the renderer's socket picker
//      can trust a listing of the socket directory (./tmux-sockets.ts).
//   2. Attach to the demo's own session (./demo-host.ts). A failed attach
//      leaves the app up, disconnected, saying why; the picker can switch.
//   3. Answer every `demo:*` channel the preload exposes.
//   4. Open a BrowserWindow with contextIsolation+sandbox enabled and load the
//      renderer bundle Vite produced under dist/electron/. The page loads once
//      the first attach has settled, so its tmux proxies register with the
//      library's main bridge when there is one.
//   5. On quit, let go of the connection and kill the servers the demo
//      started itself.

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import * as path from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";

import {
  TmuxClient,
  spawnTmux,
  tmuxSocketDir,
  listTmuxSocketNames,
  isTmuxServerAlive,
} from "@promptctl/tmux-control-mode-js";
import {
  createMainBridge,
  sentByLivePage,
  watchPageEnd,
  type MainBridgeOptions,
} from "@promptctl/tmux-control-mode-js/electron/main";
import { PaneFirehose } from "../server/pane-firehose.js";
import { chatCompletion, llmConfigFromEnv } from "../server/llm-client.js";
import { DemoHost, invokeHandlers } from "./demo-host.js";
import { TmuxSockets, type SocketHost } from "./tmux-sockets.js";
import {
  DEMO_INVOKE,
  DEMO_INVOKE_METHODS,
  DEMO_PUSH,
} from "../shared/demo-ipc-channels.js";

// [LAW:single-enforcer] One pair of (socket, session) names drives the
// demo's INITIAL connection. Both default to `web-multiplexer-demo` but
// can be overridden via env so e2e runs are inherently isolated. After
// boot, the renderer's socket picker can switch to any other live socket.
const INITIAL_SOCKET = process.env.TMUX_DEMO_SOCKET ?? "web-multiplexer-demo";
const INITIAL_SESSION = process.env.TMUX_DEMO_SESSION ?? "web-multiplexer-demo";

const socketHost: SocketHost = {
  tmux(socket, args) {
    // [LAW:single-enforcer] Every one-shot tmux command main runs crosses the
    // process boundary here, as an argv array: socket and session names never
    // pass through a shell. (The control client is `spawnTmux`'s, argv too.)
    const run = spawnSync("tmux", ["-L", socket, ...args], {
      encoding: "utf8",
    });
    if (run.error !== undefined) throw run.error;
    return run.status === 0
      ? { ok: true, stdout: run.stdout }
      : { ok: false, status: run.status, stderr: run.stderr };
  },
  isAlive: isTmuxServerAlive,
  names: listTmuxSocketNames,
  removeFile: (socket) =>
    rmSync(path.join(tmuxSocketDir(), socket), { force: true }),
};

function bridgeOptions(): MainBridgeOptions {
  const high = process.env.TMUX_BRIDGE_HIGH_WATERMARK;
  const low = process.env.TMUX_BRIDGE_LOW_WATERMARK;
  return {
    ...(high !== undefined
      ? { outputHighWatermark: Number.parseInt(high, 10) }
      : {}),
    ...(low !== undefined
      ? { outputLowWatermark: Number.parseInt(low, 10) }
      : {}),
  };
}

function openWindow(): BrowserWindow {
  return new BrowserWindow({
    width: 1280,
    height: 800,
    backgroundColor: "#0b1120",
    title: "tmux-control-mode-js — Multiplexer (Electron)",
    show: process.env.TMUX_DEMO_HEADLESS !== "1",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
}

async function start(): Promise<void> {
  const sockets = new TmuxSockets(socketHost);
  sockets.prune();

  // The window the host pushes to, once it is open. [LAW:no-shared-mutable-globals]
  //   Held by this root alone; the host reaches it only through `page`.
  let window: BrowserWindow | null = null;
  const llmConfig = llmConfigFromEnv();
  const host = new DemoHost(
    {
      sockets,
      attach: (socket, session) =>
        new TmuxClient(
          spawnTmux(["-L", socket, "attach-session", "-t", session]),
        ),
      // ipcMain is a process singleton: one bridge at a time, which the host
      // disposes before it installs the next.
      installBridge: (client) =>
        createMainBridge(client, ipcMain, bridgeOptions()),
      startFirehose: (execute, sink) => new PaneFirehose(execute, sink),
      page: {
        firehoseBytes: (paneId, data) =>
          window?.webContents.send(DEMO_PUSH.firehoseBytes, paneId, data),
        firehoseEnded: (reason) =>
          window?.webContents.send(DEMO_PUSH.firehoseEnded, reason),
        hostConnection: (connection) =>
          window?.webContents.send(DEMO_PUSH.hostConnection, connection),
      },
      complete: (messages, signal) =>
        chatCompletion(messages, llmConfig, signal),
    },
    INITIAL_SOCKET,
    INITIAL_SESSION,
  );

  const handlers = invokeHandlers(host);
  for (const method of DEMO_INVOKE_METHODS) {
    ipcMain.handle(DEMO_INVOKE[method], (event, ...args: unknown[]) => {
      // [LAW:single-enforcer] A message the page sent before it ended (a
      //   reload's in-flight IPC) is refused here, as the library's bridge
      //   refuses one, so the host acts only for the page shown.
      if (!sentByLivePage(event)) {
        throw new Error(
          `${DEMO_INVOKE[method]}: the page that sent it has ended`,
        );
      }
      return handlers[method](
        { watchEnd: (onEnd) => watchPageEnd(event, onEnd) },
        ...args,
      );
    });
  }

  // By the time `window-all-closed` fires, every window's WebContents is
  // destroyed, so no page hears the connection close: during a normal quit
  // there is nobody left to tell.
  app.on("window-all-closed", () => {
    host.shutdown();
    // [self-cleanup principle] The demo created these servers; nobody else
    // is going to stop them.
    sockets.killCreated();
    app.quit();
  });

  await host.started;
  const win = openWindow();
  window = win;
  win.on("closed", () => {
    if (window === win) window = null;
  });
  // Vite's multi-page build emits the electron renderer at
  // dist/electron/index.html; this bundle lives at dist-electron/main.mjs.
  await win.loadFile(
    path.join(__dirname, "..", "dist", "electron", "index.html"),
  );
}

// [LAW:no-silent-failure] A launch that cannot open its window says why and
//   exits non-zero, rather than leave a process with no window running.
app
  .whenReady()
  .then(start)
  .catch((err: unknown) => {
    console.error("[electron] the demo did not start:", err);
    app.exit(1);
  });

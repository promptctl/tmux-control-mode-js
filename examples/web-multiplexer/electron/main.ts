// examples/web-multiplexer/electron/main.ts
// Electron main-process entry for the web-multiplexer demo: the composition
// root that binds Electron, tmux and the filesystem to the demo's host.
//
// A failed attach leaves the picker available. Closing the window releases
// our client. The server and its sessions belong to the user.

import * as path from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";

import {
  listTmuxSocketNames,
  isTmuxServerAlive,
} from "@promptctl/tmux-control-mode-js/transport";
import {
  createMainBridge,
  type MainBridgeOptions,
} from "@promptctl/tmux-control-mode-js/electron/main";
import { PaneFirehose } from "../server/pane-firehose.js";
import { chatCompletion, llmConfigFromEnv } from "../server/llm-client.js";
import { DemoHost, invokeHandlers } from "./demo-host.js";
import { spawnDemoClient } from "../server/control-client.js";
import {
  DEMO_INVOKE,
  DEMO_INVOKE_METHODS,
  DEMO_PUSH,
} from "../shared/demo-ipc-channels.js";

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
  // The window the host pushes to, once it is open. [LAW:no-shared-mutable-globals]
  //   Held by this root alone; the host reaches it only through `page`.
  let window: BrowserWindow | null = null;
  const llmConfig = llmConfigFromEnv();
  const host = new DemoHost({
    socketNames: listTmuxSocketNames,
    isAlive: (socketName) => isTmuxServerAlive({ socketName }),
    attach: spawnDemoClient,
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
    complete: (messages, signal) => chatCompletion(messages, llmConfig, signal),
  });

  const handlers = invokeHandlers(host);
  for (const method of DEMO_INVOKE_METHODS) {
    ipcMain.handle(DEMO_INVOKE[method], (event, ...args: unknown[]) =>
      handlers[method](event, ...args),
    );
  }

  // By the time `window-all-closed` fires, every window's WebContents is
  // destroyed, so no page hears the connection close: during a normal quit
  // there is nobody left to tell.
  app.on("window-all-closed", () => {
    host.shutdown();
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

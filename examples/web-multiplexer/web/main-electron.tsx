// examples/web-multiplexer/web/main-electron.tsx
// Renderer entry point for the Electron variant. Builds the bridge over
// window.tmuxIpc (exposed by the preload script
// under contextIsolation+sandbox) and renders the same App.tsx tree the
// web entry uses.
//
// [LAW:one-source-of-truth] One App component, two entry points. Adding
// a UI feature in App is automatically picked up by both transports.

import { mountRoot } from "./mount-root.ts";
import { MantineProvider, createTheme } from "@mantine/core";
import "@mantine/core/styles.css";
import "@xterm/xterm/css/xterm.css";
import "./fonts.css";
import "./window-terminal.css";
import { App } from "./App.tsx";
import { pageRoot } from "./page-root.ts";
import { electronBridge } from "./electron-bridge.ts";
import { getDemoIpc } from "./demo-ipc.ts";
import { IpcLlmClient } from "./llm-client.ts";
import type { IpcRendererLike } from "@promptctl/tmux-control-mode-js/electron/renderer";

declare global {
  interface Window {
    /**
     * Provided by examples/web-multiplexer/electron/preload.ts via
     * contextBridge.exposeInMainWorld. Structurally assignable to the
     * library's IpcRendererLike contract — no casts needed downstream.
     */
    readonly tmuxIpc: IpcRendererLike;
  }
}

const theme = createTheme({
  primaryColor: "teal",
  defaultRadius: "sm",
});

// demoIpc is always present in the Electron variant (exposed by preload.ts);
// the firehose channel rides it. [LAW:no-silent-failure] If the preload didn't
// install it, fail loudly at construction rather than silently losing the
// firehose feature.
const demoIpc = getDemoIpc();
if (demoIpc === null) {
  throw new Error(
    "Electron entry: window.demoIpc is missing — preload did not expose it",
  );
}
// [LAW:single-enforcer] One bridge and one set of page stores per page load,
// as the web entry builds them.
const root = pageRoot(
  electronBridge(window.tmuxIpc, demoIpc),
  new IpcLlmClient(demoIpc),
  { kind: "main", main: demoIpc },
);

mountRoot(
  <MantineProvider theme={theme} defaultColorScheme="dark">
    <App root={root} />
  </MantineProvider>,
);

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import {
  BRIDGE_HOST,
  BRIDGE_PORT,
  FIREHOSE_WS_PATH,
  TMUX_WS_PATH,
  WEB_PORT,
} from "./shared/config";
import { MIRROR_WS_PATH } from "./shared/mirror-frame";
import { COLLAB_WS_PATH } from "./shared/collab-frame";
import { COPILOT_PATH } from "./shared/copilot-frame";

// Four HTML entries, one toolchain. Vite emits:
//   dist/index.html             (web entry, web/main.tsx → webSocketBridge)
//   dist/electron/index.html    (electron entry, web/main-electron.tsx → electronBridge)
//   dist/mirror.html            (read-only viewer, web/main-mirror.tsx → MirrorViewerBridge)
//   dist/collab.html            (read-write collaborator, web/main-collab.tsx → CollabBridge)
//
// `pnpm run dev:web` keeps serving the web entry from the project root for
// fast iteration; the Electron path is build-only (pnpm run demo:electron).
//
// Asset path policy: the web target loads over http(s) from a Vite server,
// so absolute paths (/assets/...) are correct. The Electron target loads
// over file:// where absolute paths resolve to the filesystem root and
// 404; emitted assets must be referenced relatively. We set
// `base: ./` only when ELECTRON_BUILD=1 — the build:electron script
// flips it.
const electronBuild = process.env.ELECTRON_BUILD === "1";

// [LAW:one-source-of-truth] The dev server forwards each bridge route by the
// path the page and the bridge both import. The mirror and collab socket
// paths differ from their pages (`/mirror.html`, `/collab.html`), which Vite
// serves itself, so no prefix-matched proxy shadows a page.
const bridgeSocket = {
  target: `ws://${BRIDGE_HOST}:${BRIDGE_PORT}`,
  ws: true,
  changeOrigin: true,
};
// The AI co-pilot's LLM relay is the one plain-HTTP route.
const bridgeHttp = {
  target: `http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
  changeOrigin: true,
};

export default defineConfig({
  plugins: [react()],
  base: electronBuild ? "./" : "/",
  server: {
    port: WEB_PORT,
    strictPort: true,
    proxy: {
      [TMUX_WS_PATH]: bridgeSocket,
      [FIREHOSE_WS_PATH]: bridgeSocket,
      [MIRROR_WS_PATH]: bridgeSocket,
      [COLLAB_WS_PATH]: bridgeSocket,
      [COPILOT_PATH]: bridgeHttp,
    },
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        electron: resolve(__dirname, "electron/index.html"),
        // Standalone read-only viewer page (the "second browser").
        mirror: resolve(__dirname, "mirror.html"),
        // Standalone read-write collaborator page (the "second browser" that
        // can also type).
        collab: resolve(__dirname, "collab.html"),
      },
    },
  },
});

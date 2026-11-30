// examples/web-multiplexer/electron/preload.ts
// Runs with sandbox: true + contextIsolation: true.
//
// Exposes two API surfaces, each on its own contextBridge name:
//
//   window.tmuxIpc — the ipcRenderer surface required by the library's
//     `createRendererBridge`. Typed as IpcRendererLike, so the compiler
//     checks it against the contract main-electron.tsx hands to
//     electronBridge with no casts.
//
//   window.demoIpc — demo-specific RPC for the socket picker. Strict
//     allowlist of methods (no generic invoke escape hatch). Lives on a
//     separate object so the library's bridge contract stays clean.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  AddressedEvent,
  IpcRendererLike,
  IpcRendererOnListener,
} from "@promptctl/tmux-control-mode-js/electron/renderer";
import { createWrapperTracker } from "./wrapper-tracker.ts";
import {
  readCopilotResponse,
  type ChatMessage,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.ts";

const TMUX_CHANNELS = new Set([
  "tmux:event",
  "tmux:invoke",
  "tmux:register",
  "tmux:unregister",
  "tmux:ack",
]);

function assertChannel(channel: string): void {
  if (!TMUX_CHANNELS.has(channel)) {
    throw new Error(
      `tmuxIpc: channel "${channel}" is not in the tmux bridge allowlist`,
    );
  }
}

type Wrapper = (event: IpcRendererEvent, addressed: AddressedEvent) => void;

const tracker = createWrapperTracker<IpcRendererOnListener, Wrapper>();

// assertChannel still runs on every call: the page calling it is untrusted.
const tmuxIpc: IpcRendererLike = {
  invoke(channel, call) {
    assertChannel(channel);
    return ipcRenderer.invoke(channel, call);
  },

  send(channel: string, ...args: unknown[]): void {
    assertChannel(channel);
    ipcRenderer.send(channel, ...args);
  },

  on(channel, listener) {
    assertChannel(channel);
    const wrapped: Wrapper = (event, addressed): void => {
      listener(event, addressed);
    };
    tracker.add(channel, listener, wrapped);
    ipcRenderer.on(channel, wrapped);
  },

  removeListener(channel, listener) {
    assertChannel(channel);
    const wrapped = tracker.remove(channel, listener);
    if (wrapped === null) return;
    ipcRenderer.removeListener(channel, wrapped);
  },
};
contextBridge.exposeInMainWorld("tmuxIpc", tmuxIpc);

// Demo-only RPC for the socket picker. Each method is a fixed wrapper
// over its own ipcRenderer.invoke channel — no generic invoke surface
// is exposed, so the renderer can't reach anything outside this list.
contextBridge.exposeInMainWorld("demoIpc", {
  listSockets(): Promise<readonly string[]> {
    return ipcRenderer.invoke("demo:list-sockets") as Promise<
      readonly string[]
    >;
  },
  currentSocket(): Promise<string | null> {
    return ipcRenderer.invoke("demo:current-socket") as Promise<string | null>;
  },
  switchSocket(name: string): Promise<void> {
    return ipcRenderer.invoke("demo:switch-socket", name) as Promise<void>;
  },
  startFirehose(): Promise<void> {
    return ipcRenderer.invoke("demo:firehose-start") as Promise<void>;
  },
  stopFirehose(): Promise<void> {
    return ipcRenderer.invoke("demo:firehose-stop") as Promise<void>;
  },
  // The request crosses as the same text the page POSTs, and the reply is
  // parsed as the page parses the bridge's. [LAW:single-enforcer]
  async copilotSuggest(
    messages: readonly ChatMessage[],
  ): Promise<CopilotSuggestResponse> {
    return readCopilotResponse(
      await ipcRenderer.invoke(
        "demo:copilot-suggest",
        JSON.stringify({ messages }),
      ),
    );
  },
  onFirehose(handler: (paneId: number, data: Uint8Array) => void): () => void {
    // Fixed wrapper over one channel — no generic listener surface escapes.
    // Each subscription gets its own wrapper so the disposer detaches exactly
    // this handler. [LAW:single-enforcer]
    const wrapped = (
      _event: IpcRendererEvent,
      paneId: number,
      data: Uint8Array,
    ): void => {
      handler(paneId, data);
    };
    ipcRenderer.on("demo:firehose-bytes", wrapped);
    return () => {
      ipcRenderer.removeListener("demo:firehose-bytes", wrapped);
    };
  },
  onFirehoseEnded(handler: (reason: string) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, reason: string): void => {
      handler(reason);
    };
    ipcRenderer.on("demo:firehose-ended", wrapped);
    return () => {
      ipcRenderer.removeListener("demo:firehose-ended", wrapped);
    };
  },
});

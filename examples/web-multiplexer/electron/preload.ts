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
//   window.demoIpc — the demo's own RPC (`DemoIpc`): the socket picker, the
//     firehose and the co-pilot relay. A fixed set of methods, each over its
//     own `demo:*` channel, with no generic invoke escape hatch. Lives on a
//     separate object so the library's bridge contract stays clean.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  IPC,
  type AddressedEvent,
  type IpcRendererLike,
  type IpcRendererOnListener,
} from "@promptctl/tmux-control-mode-js/electron/renderer";
import { createWrapperTracker } from "./wrapper-tracker.ts";
import {
  readCopilotResponse,
  type ChatMessage,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.ts";
import {
  DEMO_INVOKE,
  DEMO_PUSH,
  parseEndedReason,
  parseFirehoseChunk,
  parseHostConnection,
  parseSocketNames,
  type HostConnection,
} from "../shared/demo-ipc-channels.ts";
import type { DemoIpc } from "../web/demo-ipc.ts";

// [LAW:one-source-of-truth] The library's own channel names, not a copy.
const TMUX_CHANNELS: ReadonlySet<string> = new Set(Object.values(IPC));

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

// [LAW:parse-dont-validate] Each reply and push from main crosses a process
//   boundary, so it is parsed here, once, into the type the page reads.
async function hostConnection(): Promise<HostConnection> {
  return parseHostConnection(
    await ipcRenderer.invoke(DEMO_INVOKE.hostConnection),
  );
}

const demoIpc = {
  async listSockets(): Promise<readonly string[]> {
    return parseSocketNames(await ipcRenderer.invoke(DEMO_INVOKE.listSockets));
  },
  hostConnection,
  async switchSocket(name: string): Promise<void> {
    await ipcRenderer.invoke(DEMO_INVOKE.switchSocket, name);
  },
  async startFirehose(): Promise<void> {
    await ipcRenderer.invoke(DEMO_INVOKE.startFirehose);
  },
  async stopFirehose(): Promise<void> {
    await ipcRenderer.invoke(DEMO_INVOKE.stopFirehose);
  },
  // The request crosses as the bytes the page would POST, and the reply is
  // parsed as the page parses the bridge's. [LAW:single-enforcer]
  async copilotSuggest(
    messages: readonly ChatMessage[],
  ): Promise<CopilotSuggestResponse> {
    return readCopilotResponse(
      await ipcRenderer.invoke(
        DEMO_INVOKE.copilotSuggest,
        new TextEncoder().encode(JSON.stringify({ messages })),
      ),
    );
  },
  // Each subscription gets its own wrapper, so its disposer detaches exactly
  // that handler, and no generic listener surface escapes.
  onFirehose(handler: (paneId: number, data: Uint8Array) => void): () => void {
    const wrapped = (
      _event: IpcRendererEvent,
      paneId: unknown,
      data: unknown,
    ): void => {
      const chunk = parseFirehoseChunk(paneId, data);
      handler(chunk.paneId, chunk.data);
    };
    ipcRenderer.on(DEMO_PUSH.firehoseBytes, wrapped);
    return () => {
      ipcRenderer.removeListener(DEMO_PUSH.firehoseBytes, wrapped);
    };
  },
  onHostConnection(handler: (connection: HostConnection) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, connection: unknown): void => {
      handler(parseHostConnection(connection));
    };
    ipcRenderer.on(DEMO_PUSH.hostConnection, wrapped);
    return () => {
      ipcRenderer.removeListener(DEMO_PUSH.hostConnection, wrapped);
    };
  },
  onFirehoseEnded(handler: (reason: string) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, reason: unknown): void => {
      handler(parseEndedReason(reason));
    };
    ipcRenderer.on(DEMO_PUSH.firehoseEnded, wrapped);
    return () => {
      ipcRenderer.removeListener(DEMO_PUSH.firehoseEnded, wrapped);
    };
  },
} satisfies DemoIpc;
contextBridge.exposeInMainWorld("demoIpc", demoIpc);

// examples/web-multiplexer/web/demo-ipc.ts
// Renderer-side typed accessor for the demo's Electron-only IPC surface.
//
// The Electron preload exposes `window.demoIpc` with a fixed allowlist of
// methods; the WebSocket entry has no equivalent. The Electron entry reads it
// once (`getDemoIpc()`) and hands it to the page's root (./page-root.ts).

import type {
  ChatMessage,
  CopilotSuggestResponse,
} from "../shared/copilot-frame.ts";
import type { HostConnection } from "../shared/demo-ipc-channels.ts";

export type { HostConnection } from "../shared/demo-ipc-channels.ts";

export interface DemoIpc {
  /**
   * Names in /tmp/tmux-$UID/, minus the currently-attached socket. `default`
   * is included when present. Trusted directly: pruning runs at app launch
   * (and any other policy-defined moment) so callers never re-probe liveness.
   */
  listSockets(): Promise<readonly string[]>;

  /**
   * The main process's tmux connection: the socket it is on, and whether a
   * client is attached there now or why not.
   */
  hostConnection(): Promise<HostConnection>;

  /**
   * Subscribe to each move of the main process's tmux connection, as main
   * makes it. Returns a disposer.
   */
  onHostConnection(handler: (connection: HostConnection) => void): () => void;

  /**
   * Detach from the current socket and re-attach the demo's TmuxClient
   * to the named one. Resolves once the new bridge is installed. Rejects,
   * leaving main disconnected, when the attach fails; rejects with nothing
   * torn down when the name is not a socket file name, its server is not
   * alive, or another attach is in flight.
   */
  switchSocket(name: string): Promise<void>;

  /**
   * Open the cross-terminal firehose in the main process: `pipe-pane` taps on
   * every pane in every session, bytes streamed back over `onFirehose`. The
   * Electron analogue of opening `/firehose-ws`.
   */
  startFirehose(): Promise<void>;

  /** Close the firehose taps in the main process. */
  stopFirehose(): Promise<void>;

  /**
   * Subscribe to firehose pane bytes pushed from the main process. Returns a
   * disposer that removes the listener.
   */
  onFirehose(handler: (paneId: number, data: Uint8Array) => void): () => void;

  /**
   * Subscribe to the main process ending the taps without being asked: its
   * tmux connection ended, or a socket switch settled (attached to the new
   * socket, or failed to). The Electron analogue of the server closing
   * `/firehose-ws`. Returns a disposer.
   */
  onFirehoseEnded(handler: (reason: string) => void): () => void;

  /**
   * Complete the co-pilot's chat messages in the main process, which holds
   * the LLM endpoint and key: the Electron analogue of the bridge's
   * `POST /copilot/suggest`, which a `file://` page has no server to reach.
   */
  copilotSuggest(
    messages: readonly ChatMessage[],
  ): Promise<CopilotSuggestResponse>;
}

declare global {
  interface Window {
    /** Optional — only present in the Electron variant of the demo. */
    readonly demoIpc?: DemoIpc;
  }
}

/** Returns the demo's Electron IPC surface, or null on the web target. */
export function getDemoIpc(): DemoIpc | null {
  return typeof window !== "undefined" && window.demoIpc !== undefined
    ? window.demoIpc
    : null;
}

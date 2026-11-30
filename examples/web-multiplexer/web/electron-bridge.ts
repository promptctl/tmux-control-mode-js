// examples/web-multiplexer/web/electron-bridge.ts
// The Electron entry's bridge: the library's renderer-side `TmuxClientProxy`
// over the preload's `tmuxIpc`, and the firehose over the demo's own IPC.

import {
  createRendererBridge,
  type IpcRendererLike,
} from "@promptctl/tmux-control-mode-js/electron/renderer";
import { describeError } from "../shared/describe-error.ts";
import type { DemoIpc } from "./demo-ipc.ts";
import type { FirehoseTapEvents, OpenFirehose } from "./firehose-feed.ts";
import { LibraryBridge, type LibraryBridgeOptions } from "./library-bridge.ts";

export function electronBridge(
  ipcRenderer: IpcRendererLike,
  demoIpc: DemoIpc,
  options: LibraryBridgeOptions = {},
): LibraryBridge {
  return new LibraryBridge(
    {
      openConnection: () => createRendererBridge(ipcRenderer),
      openFirehose: ipcFirehose(demoIpc),
      // The proxy's close is the renderer's own: main's tmux client stays
      // attached whatever the page does.
      detach: {
        kind: "unavailable",
        reason: "the main process owns the tmux client",
      },
    },
    options,
  );
}

/**
 * The main process's taps as one firehose tap: its bytes and its ends come
 * over IPC for as long as the tap is open.
 */
export function ipcFirehose(demoIpc: DemoIpc): OpenFirehose {
  return (events: FirehoseTapEvents) => {
    const offBytes = demoIpc.onFirehose(events.bytes);
    const offEnded = demoIpc.onFirehoseEnded((reason) =>
      events.ended({ kind: "lost", reason }),
    );
    // Main answers a start once its taps run. A start it refuses opened
    // nothing: the tap has ended, and a later start may find a tmux client
    // this one did not.
    demoIpc.startFirehose().then(
      () => events.opened(),
      (err: unknown) =>
        events.ended({ kind: "lost", reason: describeError(err) }),
    );
    return {
      close: () => {
        offBytes();
        offEnded();
        demoIpc
          .stopFirehose()
          .catch((err: unknown) => events.failed(describeError(err)));
      },
    };
  };
}

// examples/web-multiplexer/web/ws-bridge.ts
// The web entry's bridge: the library's WebSocket connector on `/ws`, and the
// firehose on its own socket at `/firehose-ws`.
//
// [LAW:effects-at-boundaries] The page's location and its WebSocket
//   constructor come from the entry point (main.tsx), so a test serves both.

import {
  WebSocketTmuxClient,
  type WebSocketTmuxClientOptions,
} from "@promptctl/tmux-control-mode-js/websocket/client";
import { decodePaneOutput } from "@promptctl/tmux-control-mode-js/websocket/protocol";
import { FIREHOSE_WS_PATH, TMUX_WS_PATH } from "../shared/config.ts";
import { describeError } from "../shared/describe-error.ts";
import type { FirehoseTapEvents, OpenFirehose } from "./firehose-feed.ts";
import { LibraryBridge, type LibraryBridgeOptions } from "./library-bridge.ts";

/** Where the page was served from; both sockets go to the same host. */
export interface PageLocation {
  readonly protocol: string;
  readonly host: string;
}

/** Open a browser WebSocket, as the library's client takes it. */
export type CreateWebSocket = NonNullable<
  WebSocketTmuxClientOptions["createWebSocket"]
>;

/** `ws://` or `wss://` to `path` on the page's own host, as Vite proxies it. */
function socketUrl(page: PageLocation, path: string): string {
  const scheme = page.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${page.host}${path}`;
}

/** The server ends a page's socket with a retryable close when its tmux
 *  client fails to start or is lost; the page keeps trying. */
export const PAGE_RECONNECT: NonNullable<
  WebSocketTmuxClientOptions["reconnect"]
> = { maxAttempts: Infinity };

export function webSocketBridge(
  page: PageLocation,
  createWebSocket: CreateWebSocket,
  options: LibraryBridgeOptions = {},
): LibraryBridge {
  return new LibraryBridge(
    {
      openConnection: (reportError) =>
        new WebSocketTmuxClient({
          url: socketUrl(page, TMUX_WS_PATH),
          createWebSocket,
          reconnect: PAGE_RECONNECT,
          onError: (err) => reportError(err.message),
        }),
      openFirehose: firehoseSocket(
        socketUrl(page, FIREHOSE_WS_PATH),
        createWebSocket,
      ),
      // The server disposes the page's tmux client when its socket goes.
      detach: { kind: "disconnect" },
    },
    options,
  );
}

/**
 * One firehose socket per tap. [LAW:single-enforcer] The server taps every
 * pane for exactly as long as the socket is open, so closing it is the tap's
 * close, and the server closing it is the tap's end.
 */
export function firehoseSocket(
  url: string,
  createWebSocket: CreateWebSocket,
): OpenFirehose {
  return (events: FirehoseTapEvents) => {
    const socket = createWebSocket(url);
    socket.binaryType = "arraybuffer";
    // `close` follows an `error` and says what ended; a socket with no
    // `error` listener may throw in its host instead.
    socket.addEventListener("error", () => undefined);
    socket.addEventListener("open", () => events.opened());
    socket.addEventListener("message", (ev) => {
      let output: ReturnType<typeof decodePaneOutput>;
      try {
        output = decodeFrame(ev.data);
      } catch (err) {
        // A frame the page cannot read is the server breaking the protocol,
        // which the next socket would do the same way.
        events.ended({ kind: "protocol-error", reason: describeError(err) });
        return;
      }
      events.bytes(output.paneId, output.data);
    });
    socket.addEventListener("close", (ev) =>
      events.ended({
        kind: "lost",
        reason: `socket closed (${ev.code ?? "no code"}${ev.reason ? `: ${ev.reason}` : ""})`,
      }),
    );
    return { close: () => socket.close() };
  };
}

/** A firehose frame's pane bytes; throws on anything but a pane-output frame.
 *  [LAW:parse-dont-validate] The decoder is the frame's one check. */
function decodeFrame(data: unknown): ReturnType<typeof decodePaneOutput> {
  if (!(data instanceof ArrayBuffer)) {
    throw new Error("the server sent a firehose frame that is not binary");
  }
  return decodePaneOutput(new Uint8Array(data));
}

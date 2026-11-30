// examples/web-multiplexer/server/firehose-endpoint.ts
// The `/firehose-ws` endpoint: live bytes from every pane, one socket per page.
//
// [LAW:no-ambient-temporal-coupling] A socket's lifetime IS its firehose's
//   lifetime: opening the socket starts the taps, closing it stops them. There
//   is no start/stop message, so no request can outlive the socket it was sent
//   on or reach the next one.
// [LAW:one-source-of-truth] Frames are the library's pane-output frames
//   (`encodePaneOutput`), the same codec `/ws` uses for attached pane bytes.
// The channel is server-to-browser only: an inbound frame closes the socket.
// Every socket's taps run on the endpoint's one tmux client; when tmux takes
// it away, every socket closes and its page reopens one.

import { encodePaneOutput } from "@promptctl/tmux-control-mode-js/websocket";
import type { FirehoseExecute, FirehoseSink } from "./pane-firehose.js";
import {
  DedicatedControlClient,
  type SpawnControlClient,
} from "./control-client.js";
import type { Clock } from "../shared/clock.js";

/** The firehose an endpoint socket drives: started once, stopped once. */
export interface Firehose {
  start(): Promise<void>;
  stop(): void;
}

export type StartFirehose = (
  execute: FirehoseExecute,
  sink: FirehoseSink,
) => Firehose;

/** The part of a server-side `ws` socket the endpoint uses. */
export interface FirehoseSocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: Uint8Array): void;
  close(code: number, reason: string): void;
  on(event: "message" | "close", listener: () => void): void;
}

/** Close code for a frame the browser had no business sending. */
const UNSUPPORTED_DATA = 1003;
/** Close code for the tap failing on the server side. */
const INTERNAL_ERROR = 1011;

export class FirehoseEndpoint {
  private readonly sockets = new Set<FirehoseSocket>();
  private readonly control: DedicatedControlClient;
  private readonly execute: FirehoseExecute;

  constructor(
    spawn: SpawnControlClient,
    private readonly startFirehose: StartFirehose,
    clock?: Clock,
  ) {
    this.control = new DedicatedControlClient(
      "[firehose]",
      () => this.closeAll("tmux connection lost"),
      spawn,
      clock,
    );
    this.execute = (command) =>
      this.control.ready().then((client) => client.execute(command));
  }

  accept(ws: FirehoseSocket): void {
    this.sockets.add(ws);
    const firehose = this.startFirehose(this.execute, (paneId, data) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(encodePaneOutput({ paneId, data }));
      }
    });
    // [LAW:no-silent-failure] A frame from the page is misuse, closed loudly.
    ws.on("message", () =>
      ws.close(UNSUPPORTED_DATA, "the firehose is server-to-browser only"),
    );
    ws.on("close", () => {
      this.sockets.delete(ws);
      firehose.stop();
    });
    // [LAW:no-silent-failure] Taps that fail to start close the socket with
    //   why, so the page reopens it rather than wait on a dead feed.
    firehose.start().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      ws.close(INTERNAL_ERROR, closeReason(`firehose failed: ${message}`));
    });
  }

  /** Close every socket and the tmux client, for good. */
  close(reason: string): void {
    this.closeAll(reason);
    this.control.close();
  }

  private closeAll(reason: string): void {
    for (const ws of [...this.sockets]) {
      ws.close(INTERNAL_ERROR, closeReason(reason));
    }
  }
}

/** The most bytes a WebSocket close reason may hold (RFC 6455 §5.5); `ws`
 *  throws past it. */
const MAX_CLOSE_REASON_BYTES = 123;
const CUT = "…";

/** `text` as a close reason: whole if it fits, else cut on a character
 *  boundary and marked as cut. */
export function closeReason(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_CLOSE_REASON_BYTES) return text;
  let end = MAX_CLOSE_REASON_BYTES - Buffer.byteLength(CUT);
  // A UTF-8 continuation byte (10xxxxxx) at the cut means the character
  // before it would be split: cut before that character instead.
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + CUT;
}

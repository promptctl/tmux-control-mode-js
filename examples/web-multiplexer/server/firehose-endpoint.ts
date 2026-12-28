// examples/web-multiplexer/server/firehose-endpoint.ts
// The `/firehose-ws` endpoint: live bytes from every pane, to every page that
// opens it.
//
// [LAW:single-enforcer] The endpoint runs ONE firehose, however many sockets
//   are open. tmux holds one pipe per pane, so a firehose per socket would
//   replace another socket's pipes and, stopping, close them. The first socket
//   starts the firehose, every open socket gets its bytes, and the last socket
//   to leave stops it.
// [LAW:no-ambient-temporal-coupling] The sockets' lifetimes are the firehose's
//   lifetime: there is no start/stop message, so no request can outlive the
//   socket it was sent on or reach the next one.
// [LAW:one-source-of-truth] Frames are the library's pane-output frames
//   (`encodePaneOutput`), the same codec `/ws` uses for attached pane bytes.
// The channel is server-to-browser only: an inbound frame closes the socket.
// The firehose runs on the endpoint's one tmux client; when tmux takes it
// away, every socket closes and its page reopens one.

import {
  encodePaneOutput,
  truncateCloseReason,
} from "@promptctl/tmux-control-mode-js/websocket/protocol";
import type { FirehoseExecute, FirehoseSink } from "./pane-firehose.js";
import {
  DedicatedControlClient,
  type SpawnControlClient,
} from "./control-client.js";
import type { Clock } from "../shared/clock.js";
import { describeError } from "../shared/describe-error.js";

/** The firehose an endpoint runs: started once, stopped once. */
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
  /** Bytes sent to the socket that it has not yet written out. */
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(code: number, reason: string): void;
  on(event: "message" | "close", listener: () => void): void;
}

/**
 * How far one page may fall behind the firehose, in bytes queued to its
 * socket. A busy pane feeding a backgrounded tab would otherwise grow the
 * server's memory without bound; past this the socket is closed, and its page
 * reopens one and hears that bytes were lost.
 */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Close code for a frame the browser had no business sending. */
const UNSUPPORTED_DATA = 1003;
/** Close code for the tap failing on the server side. */
const INTERNAL_ERROR = 1011;
/** Close code for a page that fell too far behind: try again later. */
const TRY_AGAIN_LATER = 1013;

interface Idle {
  readonly kind: "idle";
}

/** The one firehose, and the sockets its bytes go to. */
interface Running {
  readonly kind: "running";
  readonly firehose: Firehose;
  readonly sockets: Set<FirehoseSocket>;
}

const IDLE: Idle = { kind: "idle" };

export class FirehoseEndpoint {
  private state: Idle | Running = IDLE;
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
    const sockets =
      this.state.kind === "running" ? this.state.sockets : this.begin();
    // [LAW:no-silent-failure] A frame from the page is misuse, closed loudly.
    ws.on("message", () =>
      this.drop(
        sockets,
        ws,
        UNSUPPORTED_DATA,
        "the firehose is server-to-browser only",
      ),
    );
    ws.on("close", () => this.leave(sockets, ws));
    sockets.add(ws);
  }

  /** Close every socket and the tmux client, for good. */
  close(reason: string): void {
    this.closeAll(reason);
    this.control.close();
  }

  /** Start the one firehose; returns the set of sockets it feeds. */
  private begin(): Set<FirehoseSocket> {
    const sockets = new Set<FirehoseSocket>();
    const firehose = this.startFirehose(this.execute, (paneId, data) => {
      const frame = encodePaneOutput({ paneId, data });
      for (const ws of [...sockets]) this.send(sockets, ws, frame);
    });
    this.state = { kind: "running", firehose, sockets };
    // [LAW:no-silent-failure] Taps that fail to start are logged, and close
    //   every socket with why, so each page reopens rather than wait on a
    //   dead feed.
    firehose.start().catch((err: unknown) => {
      const reason = `firehose failed: ${describeError(err)}`;
      console.warn(`[firehose] ${reason}`);
      for (const ws of [...sockets]) {
        this.drop(sockets, ws, INTERNAL_ERROR, reason);
      }
    });
    return sockets;
  }

  private send(
    sockets: Set<FirehoseSocket>,
    ws: FirehoseSocket,
    frame: Uint8Array,
  ): void {
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.drop(
        sockets,
        ws,
        TRY_AGAIN_LATER,
        `the page fell ${ws.bufferedAmount} bytes behind the firehose`,
      );
      return;
    }
    ws.send(frame);
  }

  /** Take `ws` off the firehose and close it with why. */
  private drop(
    sockets: Set<FirehoseSocket>,
    ws: FirehoseSocket,
    code: number,
    reason: string,
  ): void {
    this.leave(sockets, ws);
    ws.close(code, truncateCloseReason(reason));
  }

  /**
   * `ws` gets no more bytes from the firehose feeding `sockets`; the last
   * socket to leave the running firehose stops it.
   */
  private leave(sockets: Set<FirehoseSocket>, ws: FirehoseSocket): void {
    sockets.delete(ws);
    const state = this.state;
    if (sockets.size > 0 || state.kind !== "running") return;
    if (state.sockets !== sockets) return;
    this.state = IDLE;
    state.firehose.stop();
  }

  private closeAll(reason: string): void {
    const state = this.state;
    if (state.kind === "idle") return;
    for (const ws of [...state.sockets]) {
      this.drop(state.sockets, ws, INTERNAL_ERROR, reason);
    }
  }
}

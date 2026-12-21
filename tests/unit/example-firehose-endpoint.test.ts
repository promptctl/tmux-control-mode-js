// tests/unit/example-firehose-endpoint.test.ts
//
// The firehose endpoint runs one firehose for every open socket: the first
// socket starts it, each socket gets the library's pane-output frames, and
// the last to leave stops it. A socket that misbehaves, falls behind, or
// outlives its firehose is closed with why.

import { describe, it, expect, vi } from "vitest";
import { decodePaneOutput } from "@promptctl/tmux-control-mode-js/websocket/protocol";
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { truncateCloseReason } from "../../src/connectors/websocket/protocol.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import { deferred } from "../../examples/web-multiplexer/web/test-utils.js";
import type {
  FirehoseExecute,
  FirehoseSink,
} from "../../examples/web-multiplexer/server/pane-firehose.js";
import {
  FirehoseEndpoint,
  MAX_BUFFERED_BYTES,
  type Firehose,
  type FirehoseSocket,
} from "../../examples/web-multiplexer/server/firehose-endpoint.js";
import { ManualClock } from "../../src/chaos/index.js";

interface FakeSocket extends FirehoseSocket {
  bufferedAmount: number;
  readonly sent: Uint8Array[];
  readonly closes: { code: number; reason: string }[];
  /** A frame arrives from the page. */
  receive(): void;
  /** The closing handshake completes: `ws` emits `close`. */
  closed(): void;
}

function fakeSocket(): FakeSocket {
  const listeners: Record<"message" | "close", (() => void)[]> = {
    message: [],
    close: [],
  };
  const socket: FakeSocket = {
    bufferedAmount: 0,
    sent: [],
    closes: [],
    send(data) {
      socket.sent.push(data);
    },
    close(code, reason) {
      socket.closes.push({ code, reason });
    },
    on(event, listener) {
      listeners[event].push(listener);
    },
    receive() {
      listeners.message.forEach((l) => l());
    },
    closed() {
      listeners.close.forEach((l) => l());
    },
  };
  return socket;
}

/** Firehoses that record their lifecycle and hand their sinks to the test. */
function fakeFirehoses(
  start: (execute: FirehoseExecute) => Promise<void> = () => Promise.resolve(),
): {
  started: number;
  stopped: number;
  sinks: FirehoseSink[];
  startFirehose: (execute: FirehoseExecute, sink: FirehoseSink) => Firehose;
} {
  const rig = {
    started: 0,
    stopped: 0,
    sinks: [] as FirehoseSink[],
    startFirehose: (execute: FirehoseExecute, sink: FirehoseSink): Firehose => {
      rig.sinks.push(sink);
      return {
        start: () => {
          rig.started += 1;
          return start(execute);
        },
        stop: () => {
          rig.stopped += 1;
        },
      };
    },
  };
  return rig;
}

const noSpawn = (): TmuxClient => {
  throw new Error("not used by these cases");
};

const BYTES = new Uint8Array([0x00, 0x1b, 0x5b, 0xff, 0x0a]);

describe("FirehoseEndpoint", () => {
  it("runs one firehose for every open socket, stopped when the last one leaves", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const [a, b] = [fakeSocket(), fakeSocket()];

    endpoint.accept(a);
    endpoint.accept(b);
    expect([rig.started, rig.stopped]).toEqual([1, 0]);

    a.closed();
    expect([rig.started, rig.stopped]).toEqual([1, 0]);

    b.closed();
    expect([rig.started, rig.stopped]).toEqual([1, 1]);
  });

  it("starts a fresh firehose for a socket that opens after the last one left", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const a = fakeSocket();
    endpoint.accept(a);
    a.closed();

    const b = fakeSocket();
    endpoint.accept(b);
    expect([rig.started, rig.stopped]).toEqual([2, 1]);

    rig.sinks[1](7, BYTES);
    expect(b.sent).toHaveLength(1);
  });

  it("sends each tapped chunk to every socket as a pane-output frame of the same pane and bytes", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const sockets = [fakeSocket(), fakeSocket()];
    sockets.forEach((ws) => endpoint.accept(ws));

    rig.sinks[0](7, BYTES);

    for (const ws of sockets) {
      expect(ws.sent).toHaveLength(1);
      const frame = decodePaneOutput(ws.sent[0]);
      expect(frame.paneId).toBe(7);
      expect([...frame.data]).toEqual([...BYTES]);
    }
  });

  it("closes a socket that sends anything with 1003, and sends it nothing more while it closes", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const [rude, other] = [fakeSocket(), fakeSocket()];
    endpoint.accept(rude);
    endpoint.accept(other);

    rude.receive();
    rig.sinks[0](7, BYTES);

    expect(rude.closes.map((c) => c.code)).toEqual([1003]);
    expect(rude.sent).toHaveLength(0);
    expect(other.sent).toHaveLength(1);
    expect(rig.stopped).toBe(0);
  });

  it("closes a socket that fell too far behind with 1013 and why, and keeps feeding the rest", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const [slow, fast] = [fakeSocket(), fakeSocket()];
    endpoint.accept(slow);
    endpoint.accept(fast);
    slow.bufferedAmount = MAX_BUFFERED_BYTES + 1;

    rig.sinks[0](7, BYTES);
    rig.sinks[0](7, BYTES);

    expect(slow.sent).toHaveLength(0);
    expect(slow.closes).toEqual([
      {
        code: 1013,
        reason: `the page fell ${MAX_BUFFERED_BYTES + 1} bytes behind the firehose`,
      },
    ]);
    expect(fast.sent).toHaveLength(2);
  });

  it("logs a firehose that fails to start and closes every socket with 1011 and the failure, cut to fit a close frame", async () => {
    const failed = deferred<undefined>();
    const rig = fakeFirehoses(() => failed.promise);
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const sockets = [fakeSocket(), fakeSocket()];
    sockets.forEach((ws) => endpoint.accept(ws));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      failed.reject(new Error("é".repeat(200)));
      await failed.promise.catch(() => undefined);
      await Promise.resolve();

      const reason = `firehose failed: ${"é".repeat(200)}`;
      for (const ws of sockets) {
        expect(ws.closes).toEqual([
          { code: 1011, reason: truncateCloseReason(reason) },
        ]);
      }
      expect(warn.mock.calls).toEqual([[`[firehose] ${reason}`]]);
      expect(rig.stopped).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("closes every open socket when tmux ends the connection the firehose runs on", async () => {
    const server = new MockTmuxServer();
    const listed: Promise<unknown>[] = [];
    const rig = fakeFirehoses((execute) => {
      listed.push(execute("list-panes -a -F '#{pane_id}'"));
      return Promise.resolve();
    });
    const endpoint = new FirehoseEndpoint(
      () => {
        const client = new TmuxClient(server);
        server.start();
        return client;
      },
      rig.startFirehose,
      new ManualClock(),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const sockets = [fakeSocket(), fakeSocket()];
      sockets.forEach((ws) => endpoint.accept(ws));
      // The one firehose has listed panes over the endpoint's one client.
      await Promise.all(listed);
      expect(server.sentCommands).toHaveLength(1);

      server.emit({ type: "exit", reason: "server exited" });
      server.close();

      expect(sockets.map((ws) => ws.closes)).toEqual([
        [{ code: 1011, reason: "tmux connection lost" }],
        [{ code: 1011, reason: "tmux connection lost" }],
      ]);
      expect(rig.stopped).toBe(1);
    } finally {
      warn.mockRestore();
      endpoint.close("test over");
    }
  });
});

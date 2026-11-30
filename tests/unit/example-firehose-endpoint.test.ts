// tests/unit/example-firehose-endpoint.test.ts
//
// A firehose socket taps every pane for exactly as long as it is open, and
// carries nothing but the library's pane-output frames.

import { describe, it, expect, vi } from "vitest";
import { decodePaneOutput } from "@promptctl/tmux-control-mode-js/websocket/protocol";
import { TmuxClient } from "@promptctl/tmux-control-mode-js";
import { MockTmuxServer } from "../../src/mock/index.js";
import { deferred } from "../../examples/web-multiplexer/web/test-utils.js";
import type {
  FirehoseExecute,
  FirehoseSink,
} from "../../examples/web-multiplexer/server/pane-firehose.js";
import {
  FirehoseEndpoint,
  closeReason,
  type Firehose,
  type FirehoseSocket,
} from "../../examples/web-multiplexer/server/firehose-endpoint.js";
import { ManualClock } from "../helpers/manual-clock.js";

interface FakeSocket extends FirehoseSocket {
  readonly sent: Uint8Array[];
  readonly closes: { code: number; reason: string }[];
  receive(): void;
}

function fakeSocket(): FakeSocket {
  const listeners: Record<"message" | "close", (() => void)[]> = {
    message: [],
    close: [],
  };
  const socket: FakeSocket = {
    OPEN: 1,
    readyState: 1,
    sent: [],
    closes: [],
    send(data) {
      socket.sent.push(data);
    },
    close(code, reason) {
      socket.closes.push({ code, reason });
      (socket as { readyState: number }).readyState = 3;
      listeners.close.forEach((l) => l());
    },
    on(event, listener) {
      listeners[event].push(listener);
    },
    receive() {
      listeners.message.forEach((l) => l());
    },
  };
  return socket;
}

/** A firehose that records its lifecycle and hands its sink to the test. */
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

describe("FirehoseEndpoint", () => {
  it("starts the taps when a socket opens and stops them when it closes", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const ws = fakeSocket();

    endpoint.accept(ws);
    expect([rig.started, rig.stopped]).toEqual([1, 0]);

    ws.close(1000, "page left");
    expect([rig.started, rig.stopped]).toEqual([1, 1]);
  });

  it("sends a tapped chunk as a pane-output frame that decodes to the same pane and bytes", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const ws = fakeSocket();
    endpoint.accept(ws);
    const bytes = new Uint8Array([0x00, 0x1b, 0x5b, 0xff, 0x0a]);

    rig.sinks[0](7, bytes);

    expect(ws.sent).toHaveLength(1);
    const frame = decodePaneOutput(ws.sent[0]);
    expect(frame.paneId).toBe(7);
    expect([...frame.data]).toEqual([...bytes]);
  });

  it("closes a socket that sends anything with 1003, and stops its taps", () => {
    const rig = fakeFirehoses();
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const ws = fakeSocket();
    endpoint.accept(ws);

    ws.receive();

    expect(ws.closes.map((c) => c.code)).toEqual([1003]);
    expect(rig.stopped).toBe(1);
  });

  it("closes the socket with 1011 and the failure, cut to fit a close frame, when the taps fail to start", async () => {
    const failed = deferred<undefined>();
    const rig = fakeFirehoses(() => failed.promise);
    const endpoint = new FirehoseEndpoint(noSpawn, rig.startFirehose);
    const ws = fakeSocket();
    endpoint.accept(ws);

    failed.reject(new Error("é".repeat(200)));
    await failed.promise.catch(() => undefined);
    await Promise.resolve();

    expect(ws.closes).toEqual([
      {
        code: 1011,
        reason: closeReason(`firehose failed: ${"é".repeat(200)}`),
      },
    ]);
  });

  it("closes every open socket when tmux ends the connection the taps run on", async () => {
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
      // Both sockets' taps have listed panes over the one client.
      await Promise.all(listed);
      expect(server.sentCommands).toHaveLength(2);

      server.emit({ type: "exit", reason: "server exited" });
      server.close();

      expect(sockets.map((ws) => ws.closes)).toEqual([
        [{ code: 1011, reason: "tmux connection lost" }],
        [{ code: 1011, reason: "tmux connection lost" }],
      ]);
      expect(rig.stopped).toBe(2);
    } finally {
      warn.mockRestore();
      endpoint.close("test over");
    }
  });
});

describe("closeReason", () => {
  it("keeps a reason that fits", () => {
    expect(closeReason("tmux connection lost")).toBe("tmux connection lost");
  });

  it("cuts a reason past 123 bytes on a character boundary and marks the cut", () => {
    // 2 + 3·41 bytes: the cut falls inside a three-byte character.
    const reason = closeReason(`ab${"€".repeat(41)}`);
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
    expect(reason).toBe(`ab${"€".repeat(39)}…`);
  });
});

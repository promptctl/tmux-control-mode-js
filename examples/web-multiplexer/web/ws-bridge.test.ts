// examples/web-multiplexer/web/ws-bridge.test.ts
//
// The web entry's bridge: the library WebSocket connector on /ws and the
// firehose socket beside it, both over the library's own mock socket hub,
// with the page's location and socket constructor injected as main.tsx
// injects them.
//
// The file reads the package's built dist/ as the demo does: run
// `pnpm run build` first.

import { beforeEach, describe, expect, it } from "vitest";
import {
  encodePaneOutput,
  PANE_OUTPUT_MAGIC,
  encodeServerFrame,
} from "@promptctl/tmux-control-mode-js/websocket/protocol";
import type { ConnectionState } from "@promptctl/tmux-control-mode-js/protocol";
import {
  MockWebSocketHub,
  type MockWS,
} from "../../../tests/unit/_helpers/websocket-hub.ts";
import { ManualClock } from "@promptctl/tmux-control-mode-js/chaos";
import { FIREHOSE_WS_PATH, TMUX_WS_PATH } from "../shared/config.ts";
import { FIRST_REOPEN_MS } from "./firehose-feed.ts";
import type { LibraryBridge } from "./library-bridge.ts";
import { webSocketBridge, type CreateWebSocket } from "./ws-bridge.ts";
import { tick } from "./test-utils.ts";

const PAGE = { protocol: "http:", host: "localhost:44173" };
const TMUX_URL = `ws://localhost:44173${TMUX_WS_PATH}`;
const FIREHOSE_URL = `ws://localhost:44173${FIREHOSE_WS_PATH}`;

/** A binary frame as a browser hands it over with binaryType "arraybuffer". */
function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

function paneOutput(paneId: number, bytes: number[]): ArrayBuffer {
  return arrayBuffer(encodePaneOutput({ paneId, data: new Uint8Array(bytes) }));
}

function reservedFlags(): ArrayBuffer {
  const frame = paneOutput(2, []);
  new Uint8Array(frame)[1] = 0x80;
  return frame;
}

// [LAW:no-ambient-temporal-coupling] The welcome has taken effect when
// the bridge reports ready, regardless of how the socket schedules frames.
async function welcome(): Promise<void> {
  const ready = new Promise<void>((resolve) => {
    const off = bridge.onState((state) => {
      if (state.status === "ready") {
        off();
        resolve();
      }
    });
  });
  hub.welcome();
  await ready;
}

let hub: MockWebSocketHub;
let clock: ManualClock;
let bridge: LibraryBridge;
let errors: string[];

beforeEach(() => {
  hub = new MockWebSocketHub();
  clock = new ManualClock();
  // [LAW:types-are-the-program] exception: the hub's MockWS models the
  //   socket events the client uses, not the whole browser surface.
  const createWebSocket = hub.factory as unknown as CreateWebSocket;
  bridge = webSocketBridge(PAGE, createWebSocket, {
    clock,
  });
  errors = [];
  bridge.onError((message) => errors.push(message));
});

/** The sockets the bridge opened to `url`, oldest first. */
function socketsTo(url: string): MockWS[] {
  return hub.sockets.filter((s) => s.url === url);
}

describe("webSocketBridge /ws", () => {
  it("dials /ws on the page's host and is ready once the server welcomes it", async () => {
    const states: ConnectionState["status"][] = [];
    bridge.onState((s) => states.push(s.status));

    bridge.connect();
    hub.open();
    hub.welcome();
    await tick();

    expect(hub.latest().url).toBe(TMUX_URL);
    expect(states.at(-1)).toBe("ready");
    bridge.disconnect();
  });

  it("delivers a pane-output frame on onPaneOutput", async () => {
    const chunks: { paneId: number; bytes: number[] }[] = [];
    bridge.onPaneOutput(({ paneId, data }) =>
      chunks.push({ paneId, bytes: [...data] }),
    );
    bridge.connect();
    hub.open();
    hub.welcome();
    await tick();

    hub.latest().fire("message", { data: paneOutput(4, [0x68, 0x69]) });
    await tick();

    expect(chunks).toEqual([{ paneId: 4, bytes: [0x68, 0x69] }]);
    bridge.disconnect();
  });

  it("keeps trying when the server ends the page's socket with a retryable close", async () => {
    const states: ConnectionState["status"][] = [];
    bridge.onState((s) => states.push(s.status));
    bridge.connect();
    hub.open();
    hub.welcome();
    await tick();

    hub.fireClose(-1, 1011, "tmux connection lost");
    await tick();

    expect(states.at(-1)).toBe("reconnecting");
    bridge.disconnect();
  });

  it("is refused, with the server's reason, when the server sends no welcome but a fatal error", async () => {
    const states: ConnectionState[] = [];
    bridge.onState((s) => states.push(s));
    bridge.connect();
    hub.open();

    hub.latest().fire("message", {
      data: encodeServerFrame({
        k: "error",
        fatal: true,
        error: { code: "BRIDGE_REFUSED", message: "tmux did not attach" },
      }),
    });
    // The server closes a refused page with a 44xx code after the frame.
    hub.fireClose(-1, 4403, "refused");
    await tick();

    expect(states.at(-1)).toMatchObject({
      status: "closed",
      reason: "refused",
      error: {
        code: "BRIDGE_REFUSED",
        message: expect.stringContaining("tmux did not attach"),
      },
    });
    bridge.disconnect();
  });
});

describe("webSocketBridge firehose", () => {
  it("opens its own socket at /firehose-ws while a handler is subscribed, and closes it after", () => {
    const dispose = bridge.onFirehose(() => undefined);

    const [socket] = socketsTo(FIREHOSE_URL);
    expect((socket as MockWS & { binaryType?: string }).binaryType).toBe(
      "arraybuffer",
    );
    expect(socket.readyState).not.toBe(3);

    dispose();

    expect(socket.readyState).toBe(3);
    expect(socketsTo(FIREHOSE_URL)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("delivers each pane-output frame to every handler", () => {
    const received: { paneId: number; bytes: number[] }[] = [];
    bridge.onFirehose((paneId, data) =>
      received.push({ paneId, bytes: [...data] }),
    );

    socketsTo(FIREHOSE_URL)[0].fire("message", { data: paneOutput(2, [1]) });

    expect(received).toEqual([{ paneId: 2, bytes: [1] }]);
  });

  it.each([
    {
      name: "a truncated pane header",
      data: arrayBuffer(new Uint8Array([PANE_OUTPUT_MAGIC])),
      reason: "truncated",
    },
    {
      name: "reserved pane flags",
      data: reservedFlags(),
      reason: "reserved flag",
    },
    { name: "a text frame", data: "hello", reason: "not binary" },
    {
      name: "a binary frame that is not pane output",
      data: arrayBuffer(new Uint8Array([0x01, 0x02])),
      reason: "pane-output frame",
    },
  ])(
    "stops the firehose on $name, reports it once, and shows it failed",
    ({ data, reason }) => {
      const received: number[] = [];
      const statuses: string[] = [];
      bridge.onFirehoseStatus((status) => statuses.push(status.kind));
      bridge.onFirehose((paneId) => received.push(paneId));
      const [socket] = socketsTo(FIREHOSE_URL);

      socket.fire("message", { data });

      expect(received).toEqual([]);
      expect(socket.readyState).toBe(3);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^firehose stopped: /);
      expect(errors[0]).toContain(reason);
      expect(statuses).toEqual(["closed", "opening", "failed"]);

      // A server that sent one unreadable frame would send another.
      clock.advance(FIRST_REOPEN_MS);
      expect(socketsTo(FIREHOSE_URL)).toHaveLength(1);
    },
  );

  it("reports a close it did not ask for once, and reopens on a fresh socket", () => {
    const statuses: string[] = [];
    bridge.onFirehoseStatus((status) => statuses.push(status.kind));
    bridge.onFirehose(() => undefined);

    hub.fireClose(-1, 1011, "tmux connection lost");
    clock.advance(FIRST_REOPEN_MS);

    expect(errors).toEqual([
      "firehose ended: socket closed (1011: tmux connection lost); reopening in 0.5s",
    ]);
    expect(socketsTo(FIREHOSE_URL)).toHaveLength(2);
    expect(statuses).toEqual(["closed", "opening", "reopening", "opening"]);
  });

  it.each(["live", "retrying"])(
    "explicit disconnect suspends a %s feed until the reconnected page is ready",
    async (phase) => {
      bridge.connect();
      hub.open();
      await welcome();
      const received: number[] = [];
      const dispose = bridge.onFirehose((paneId) => received.push(paneId));
      const first = hub.latest();
      if (phase === "retrying") hub.fireClose();
      bridge.detach();
      expect(first.readyState).toBe(3);
      first.fire("message", { data: paneOutput(1, [1]) });
      clock.advance(FIRST_REOPEN_MS);
      bridge.connect();
      hub.open();
      expect(socketsTo(FIREHOSE_URL)).toHaveLength(1);
      await welcome();
      expect(socketsTo(FIREHOSE_URL)).toHaveLength(2);
      hub.latest().fire("message", { data: paneOutput(2, [1]) });
      expect(received).toEqual([2]);
      dispose();
      bridge.disconnect();
    },
  );

  it("keeps a replacement reader paused even when disconnect runs inside a ready handler", async () => {
    const statuses: string[] = [];
    bridge.onFirehoseStatus((s) => statuses.push(s.kind));
    const first = bridge.onFirehose(() => undefined);
    bridge.connect();
    hub.open();
    const detached = new Promise<void>((resolve) => {
      const off = bridge.onState((s) => {
        if (s.status !== "ready") return;
        off();
        bridge.disconnect();
        first();
        bridge.onFirehose(() => undefined);
        resolve();
      });
    });
    hub.welcome();
    await detached;
    expect(statuses.slice(-3)).toEqual(["suspended", "closed", "suspended"]);
    expect(socketsTo(FIREHOSE_URL)).toHaveLength(1);
    bridge.connect();
    hub.open();
    await welcome();
    expect(socketsTo(FIREHOSE_URL)).toHaveLength(2);
    bridge.disconnect();
  });

  it("says the firehose is opening until its socket opens", () => {
    const statuses: string[] = [];
    bridge.onFirehoseStatus((status) => statuses.push(status.kind));
    bridge.onFirehose(() => undefined);
    const [socket] = socketsTo(FIREHOSE_URL);

    expect(statuses).toEqual(["closed", "opening"]);

    hub.open(hub.sockets.indexOf(socket));

    expect(statuses).toEqual(["closed", "opening", "open"]);
  });
});

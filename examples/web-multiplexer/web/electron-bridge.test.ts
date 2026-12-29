// examples/web-multiplexer/web/electron-bridge.test.ts
//
// The Electron bridge keeps the TmuxBridge contract the WebSocket bridge keeps:
// a tmux %error rejects with TmuxCommandError and is logged as the response it
// is; only a bridge failure reaches onError; the bridge is ready while main's
// tmux client is. The library's renderer proxy runs for real over a fake IPC.
// The firehose rides the demo's own IPC, opened while a handler is subscribed
// and reopened when main ends it; detach is main's, so the page reports it
// unavailable.
// Over the in-memory IPC hub to a real main bridge, a page's pane streams
// follow every move the library does and re-route against the new server
// after a socket swap; those cases drive real tmux and are gated behind
// TMUX_INTEGRATION=1.
//
// The file reads the package's built dist/ as the demo does: run
// `pnpm run build` first.

import { describe, it, expect } from "vitest";
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { spawnTmux } from "@promptctl/tmux-control-mode-js/transport";
import {
  TmuxCommandError,
  windowScope,
} from "@promptctl/tmux-control-mode-js/protocol";
import { createMainBridge } from "@promptctl/tmux-control-mode-js/electron/main";
import type {
  InvokeResultEnvelope,
  IpcEventMessage,
  IpcRendererLike,
  IpcRendererEventLike,
  IpcRendererOnListener,
  ProxyId,
} from "@promptctl/tmux-control-mode-js/electron/renderer";
import type { CommandResponse } from "@promptctl/tmux-control-mode-js/protocol";
import { IPC } from "../../../src/connectors/electron/types.ts";
import { createIpcHub } from "../../../tests/unit/_helpers/ipc-hub.ts";
import { ManualClock } from "@promptctl/tmux-control-mode-js/chaos";
import {
  readUntil,
  tmux,
  waitForEvent,
  uniqueName,
  uniqueSocket,
} from "../../../tests/helpers/integration.ts";
import { killTmuxServer } from "../../../tests/helpers/reap-test-sockets.ts";
import {
  describeTopologyMoves,
  listAllPanesOn,
  makeRecordingSink,
  sendOutputToPane,
  textOf,
  type ArrivedChunk,
} from "../../../tests/helpers/topology-moves.ts";
import type {
  ConnectionState,
  TopologyError,
} from "@promptctl/tmux-control-mode-js/protocol";
import type { WireEntry } from "./bridge.ts";
import type { DemoIpc } from "./demo-ipc.ts";
import { electronBridge } from "./electron-bridge.ts";
import { FIRST_REOPEN_MS } from "./firehose-feed.ts";
import type { LibraryBridge } from "./library-bridge.ts";
import { BridgePaneStreamClient } from "./pane-stream-bridge.ts";
import { deferred, tick, type Deferred } from "./test-utils.ts";

const unused = (): Promise<never> =>
  Promise.reject(new Error("not used by these cases"));

const demoIpc: DemoIpc = {
  listSockets: unused,
  hostConnection: unused,
  switchSocket: unused,
  startFirehose: unused,
  stopFirehose: unused,
  onFirehose: () => () => undefined,
  onFirehoseEnded: () => () => undefined,
  onHostConnection: () => () => undefined,
  copilotSuggest: unused,
};

/** A bridge connected over fake IPC. Main answers the proxy's registration
 *  with `onRegister` as it happens, before `send` returns. */
function connectedBridge(
  reply: InvokeResultEnvelope | (() => InvokeResultEnvelope) = {
    status: "ok",
    response: { commandNumber: 0, timestamp: 0, output: [], success: true },
  },
  onRegister: readonly IpcEventMessage[] = [],
): {
  bridge: LibraryBridge;
  errors: string[];
  wire: WireEntry["dir"][];
  states: ConnectionState["status"][];
  fromMain(msg: IpcEventMessage): void;
} {
  const listeners: IpcRendererOnListener[] = [];
  // The one proxy's address, as its register names it.
  let to: ProxyId | undefined;
  const fromMain = (msg: IpcEventMessage): void => {
    // Main addresses nothing to a proxy before it registers.
    if (to === undefined)
      throw new Error("fromMain before the proxy registered");
    const addressed = { to, msg };
    listeners.forEach((l) => l({} as IpcRendererEventLike, addressed));
  };
  const ipc: IpcRendererLike = {
    invoke: (_channel, { id }) => {
      const result = typeof reply === "function" ? reply() : reply;
      fromMain({ type: "invoke-reply", id, result });
      return Promise.resolve({ via: "event" });
    },
    send: (channel: string, proxy: ProxyId) => {
      to = proxy;
      if (channel === IPC.register) onRegister.forEach(fromMain);
    },
    on: (_channel, listener) => listeners.push(listener),
    removeListener: () => undefined,
  };
  const bridge = electronBridge(ipc, demoIpc);
  const errors: string[] = [];
  const wire: WireEntry["dir"][] = [];
  const states: ConnectionState["status"][] = [];
  bridge.onError((message) => errors.push(message));
  bridge.onWire((entry) => wire.push(entry.dir));
  bridge.onState((s) => states.push(s.status));
  bridge.connect();
  return {
    bridge,
    errors,
    wire,
    states,
    fromMain,
  };
}

const READY: IpcEventMessage = {
  type: "connection-state",
  state: { status: "ready" },
};

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("the Electron bridge's command contract", () => {
  it("rejects a tmux %error with TmuxCommandError, logged as a response and not as a bridge error", async () => {
    const failed: CommandResponse = {
      commandNumber: 0,
      timestamp: 0,
      output: ["can't find window: @9"],
      success: false,
    };
    const { bridge, errors, wire } = connectedBridge({
      status: "tmux-error",
      response: failed,
    });

    const p = bridge.execute("list-panes -t @9");
    await expect(p).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(p).rejects.toMatchObject({ response: failed });
    expect(errors).toEqual([]);
    expect(wire).toEqual(["out", "in-response"]);
    bridge.disconnect();
  });

  it("rejects a bridge failure and reports it", async () => {
    const { bridge, errors, wire } = connectedBridge({
      status: "bridge-error",
      error: { code: "BRIDGE_CLOSED", message: "main went away" },
    });

    await expect(bridge.execute("list-panes")).rejects.toThrow(
      "main went away",
    );
    expect(errors).toHaveLength(1);
    expect(wire).toEqual(["out", "in-error"]);
    bridge.disconnect();
  });
});

describe("the Electron bridge's state", () => {
  it("follows main's tmux client: connecting until main says ready, closed when it closes", async () => {
    const { bridge, states, fromMain } = connectedBridge();
    await settle();
    expect(states.at(-1)).toBe("connecting");

    fromMain(READY);
    await settle();
    expect(states.at(-1)).toBe("ready");

    fromMain({
      type: "connection-state",
      state: { status: "closed", reason: "transport-error" },
    });
    await settle();

    expect(states.at(-1)).toBe("closed");
    bridge.disconnect();
  });

  it("is ready when main's ready snapshot answers the registration before connect() returns", () => {
    const { bridge, states } = connectedBridge(undefined, [READY]);

    expect(states.at(-1)).toBe("ready");
    bridge.disconnect();
  });
});

describe("the Electron bridge's pane output", () => {
  it("delivers a pane's bytes on onPaneOutput and logs them as in-output, never as an event", async () => {
    const { bridge, wire, fromMain } = connectedBridge();
    fromMain(READY);
    await settle();
    const chunks: { paneId: number; text: string }[] = [];
    const events: string[] = [];
    bridge.onPaneOutput(({ paneId, data }) =>
      chunks.push({ paneId, text: new TextDecoder().decode(data) }),
    );
    bridge.onEvent((ev) => events.push(ev.type));

    fromMain({
      type: "output",
      paneId: 3,
      data: new TextEncoder().encode("hi"),
    });
    await settle();

    expect(chunks).toEqual([{ paneId: 3, text: "hi" }]);
    expect(events).toEqual([]);
    expect(wire).toEqual(["in-output"]);
    bridge.disconnect();
  });
});

describe("BridgePaneStreamClient over the Electron bridge", () => {
  it("keeps the pending listing and held output on a repeated ready snapshot", async () => {
    const { bridge, fromMain, wire } = connectedBridge({
      status: "ok",
      response: {
        commandNumber: 1,
        timestamp: 0,
        output: ["%7 @1 $1"],
        success: true,
      },
    });
    const conn = new BridgePaneStreamClient(bridge);
    const events: string[] = [];
    conn.on("connection-state", ({ state }) => events.push(state.status));
    conn.on("reconnected", () => events.push("reconnected"));
    fromMain(READY);

    const delivered = deferred<ArrivedChunk>();
    const chunks: ArrivedChunk[] = [];
    const stop = conn.attachBytesSink(
      {
        write: (chunk) => {
          chunks.push(chunk);
          delivered.resolve(chunk);
        },
        gap: () => events.push("gap"),
        end: () => events.push("end"),
      },
      { scope: windowScope(1) },
    );
    try {
      fromMain({
        type: "output",
        paneId: 7,
        data: new TextEncoder().encode("held"),
      });
      // Deliver the snapshot before the successful invoke's promise settles.
      fromMain(READY);
      expect(chunks).toEqual([]);
      expect(wire.filter((dir) => dir === "out")).toHaveLength(1);

      await delivered.promise;
      expect(chunks).toHaveLength(1);
      expect(textOf(chunks, 7)).toBe("held");
      expect(events).toEqual(["ready", "ready"]);
      expect(wire.filter((dir) => dir === "out")).toHaveLength(1);
    } finally {
      stop();
      bridge.disconnect();
    }
  });

  it("recovers scoped byte delivery after a failed send on a ready bridge", async () => {
    let calls = 0;
    const { bridge, fromMain } = connectedBridge(() =>
      ++calls === 1
        ? {
            status: "bridge-error",
            error: { code: "BRIDGE_CLOSED", message: "upstream send refused" },
          }
        : {
            status: "ok",
            response: {
              commandNumber: 1,
              timestamp: 0,
              output: ["%7 @1 $1"],
              success: true,
            },
          },
    );
    const conn = new BridgePaneStreamClient(bridge);
    const failure = deferred<TopologyError>();
    conn.on("topology-error", ({ error }) => failure.resolve(error));
    fromMain(READY);

    const first: ArrivedChunk[] = [];
    const stopFirst = conn.attachBytesSink(makeRecordingSink(first), {
      scope: windowScope(1),
    });
    expect(await failure.promise).toMatchObject({
      kind: "bootstrap",
      cause: expect.objectContaining({ code: "BRIDGE_CLOSED" }),
    });
    expect(conn.connectionState).toEqual({ status: "ready" });

    const second = deferred<ArrivedChunk>();
    const stopSecond = conn.attachBytesSink(
      { write: second.resolve, end: () => undefined },
      { scope: windowScope(1) },
    );
    expect(calls).toBe(2);
    fromMain({
      type: "output",
      paneId: 7,
      data: new TextEncoder().encode("recovered"),
    });
    expect(await second.promise).toEqual(first[0]);
    expect(textOf(first, 7)).toBe("recovered");
    stopSecond();
    stopFirst();
    bridge.disconnect();
  });
});

// The demo's Electron main process, attached as electron/main.ts attaches it:
// a TmuxClient attached to `session`, exposed to renderers by the library's
// main bridge once tmux's attach handshake has settled. Every command main
// sends to tmux lands in `sent`. Swapping sockets there disposes both and
// installs a fresh pair.
async function attachMain(
  hub: ReturnType<typeof createIpcHub>,
  socketName: string,
  session: string,
): Promise<{ sent: string[]; close(): void }> {
  const sent: string[] = [];
  const inner = spawnTmux(["attach-session", "-t", session], {
    socketPath: socketName,
  });
  const client = new TmuxClient({
    send: (cmd) => {
      const result = inner.send(cmd);
      if (result.ok) sent.push(cmd);
      return result;
    },
    onData: (cb) => inner.onData(cb),
    onClose: (cb) => inner.onClose(cb),
    close: () => inner.close(),
  });
  const attached = waitForEvent(client, "session-changed");
  let handle: ReturnType<typeof createMainBridge>;
  try {
    await attached;
    handle = createMainBridge(client, hub.ipcMain);
  } catch (err) {
    client.close();
    throw new Error(`main never came up on ${session}`, { cause: err });
  }
  return {
    sent,
    close: () => {
      handle.dispose();
      client.close();
    },
  };
}

/** A page in the Electron demo: the renderer's bridge and the adapter every
 *  PaneStream on the page shares, over in-process IPC to a real main. */
async function electronPage(
  socketName: string,
  session: string,
): Promise<{
  conn: BridgePaneStreamClient;
  /** What each main the page has been connected to sent to tmux, in order. */
  sentByMain: string[][];
  swapMain(socketName: string, session: string): Promise<void>;
  close(): void;
}> {
  tmux(socketName, ["new-session", "-d", "-s", session]);
  const hub = createIpcHub();
  let main = await attachMain(hub, socketName, session);
  const sentByMain = [main.sent];
  const bridge = electronBridge(hub.createRenderer().ipcRenderer, demoIpc);
  const conn = new BridgePaneStreamClient(bridge);
  bridge.connect();
  const close = (): void => {
    bridge.disconnect();
    main.close();
  };
  try {
    await readUntil(
      () => conn.connectionState.status,
      (status) => status === "ready",
      "the Electron page never became ready",
    );
  } catch (err) {
    close();
    throw err;
  }
  return {
    conn,
    sentByMain,
    // SocketBadge's swap: the page lets go of main, main re-attaches to the
    // chosen server, the page connects again.
    swapMain: async (nextSocket, nextSession) => {
      bridge.disconnect();
      main.close();
      main = await attachMain(hub, nextSocket, nextSession);
      sentByMain.push(main.sent);
      bridge.connect();
    },
    close,
  };
}

describeTopologyMoves(
  "BridgePaneStreamClient over the Electron bridge",
  (s, n) => electronPage(s, n),
);

describe.skipIf(process.env.TMUX_INTEGRATION !== "1")(
  "a socket swap on the Electron page",
  () => {
    it("re-learns the new server's topology: a window sink attached before the swap routes the new server's panes, and each main gets one list-panes bootstrap", async () => {
      const socketA = uniqueSocket("electron-swap-a");
      const socketB = uniqueSocket("electron-swap-b");
      const sessionB = uniqueName("swap-b");
      try {
        const page = await electronPage(socketA, uniqueName("swap-a"));
        try {
          // Pane %1 has a window of its own on A and shares %0's on B, so a
          // router still holding A's table after the swap misroutes it. The
          // page hears A's new window before any sink needs topology, so the
          // only query on each server is the bootstrap.
          const windowAdded = waitForEvent(page.conn, "window-add");
          tmux(socketA, ["new-window", "-d"]);
          await windowAdded;
          tmux(socketB, ["new-session", "-d", "-s", sessionB]);
          tmux(socketB, ["split-window", "-d"]);
          const onA = listAllPanesOn(socketA);
          const window = listAllPanesOn(socketB).find(
            (p) => p.paneId === 1,
          )!.windowId;
          expect(onA.find((p) => p.paneId === 1)!.windowId).not.toBe(window);
          const paneOnA = onA.find((p) => p.windowId === window)!.paneId;

          const arrived: ArrivedChunk[] = [];
          let ended = false;
          let reconnects = 0;
          page.conn.on("reconnected", () => reconnects++);
          page.conn.attachBytesSink(
            { ...makeRecordingSink(arrived), end: () => (ended = true) },
            { scope: windowScope(window) },
          );
          await sendOutputToPane(page.conn, paneOnA);
          await readUntil(
            () => textOf(arrived, paneOnA),
            (text) => text.includes(`scope-test-${paneOnA}`),
            `pane %${paneOnA}'s marker never reached the window sink on A`,
          );

          await page.swapMain(socketB, sessionB);
          await readUntil(
            () => page.conn.connectionState.status,
            (status) => status === "ready",
            "the page never became ready on B",
          );
          await sendOutputToPane(page.conn, 1);
          await readUntil(
            () => textOf(arrived, 1),
            (text) => text.includes("scope-test-1"),
            "pane %1's marker never reached the window sink on B",
          );

          expect(ended).toBe(false);
          expect(reconnects).toBe(1);
          // [LAW:one-source-of-truth] The page keeps one topology: one
          //   whole-server bootstrap per connection, where a second router
          //   needing topology would send its own.
          expect(
            page.sentByMain.map(
              (sent) =>
                sent.filter((c) => c.startsWith("list-panes -a ")).length,
            ),
          ).toEqual([1, 1]);
        } finally {
          page.close();
        }
      } finally {
        killTmuxServer(socketA);
        killTmuxServer(socketB);
      }
    }, 20000);
  },
);

/** Main's side of the firehose IPC, as the test drives it. */
interface MainFirehose {
  readonly ipc: DemoIpc;
  readonly starts: Deferred<void>[];
  stops: number;
  bytes(paneId: number, data: Uint8Array): void;
  ended(reason: string): void;
  /** How many byte and end listeners the page holds. */
  listeners(): number;
}

function mainFirehose(): MainFirehose {
  const onBytes = new Set<(paneId: number, data: Uint8Array) => void>();
  const onEnded = new Set<(reason: string) => void>();
  const main: MainFirehose = {
    ipc: {
      ...demoIpc,
      startFirehose: () => {
        const started: Deferred<void> = deferred();
        main.starts.push(started);
        return started.promise;
      },
      stopFirehose: () => {
        main.stops += 1;
        return Promise.resolve();
      },
      onFirehose: (h) => {
        onBytes.add(h);
        return () => onBytes.delete(h);
      },
      onFirehoseEnded: (h) => {
        onEnded.add(h);
        return () => onEnded.delete(h);
      },
    },
    starts: [],
    stops: 0,
    bytes: (paneId, data) => onBytes.forEach((h) => h(paneId, data)),
    ended: (reason) => onEnded.forEach((h) => h(reason)),
    listeners: () => onBytes.size + onEnded.size,
  };
  return main;
}

function firehoseBridge(): {
  bridge: LibraryBridge;
  main: MainFirehose;
  clock: ManualClock;
  errors: string[];
} {
  const main = mainFirehose();
  const clock = new ManualClock();
  const unusedIpc: IpcRendererLike = {
    invoke: unused,
    send: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
  };
  const bridge = electronBridge(unusedIpc, main.ipc, {
    clock,
  });
  const errors: string[] = [];
  bridge.onError((message) => errors.push(message));
  return { bridge, main, clock, errors };
}

describe("the Electron bridge's firehose", () => {
  it("asks main for the taps while a handler is subscribed, and lets them go after the last", () => {
    const { bridge, main } = firehoseBridge();
    const received: number[] = [];

    const dispose = bridge.onFirehose((paneId) => received.push(paneId));
    main.bytes(6, new Uint8Array([0x61]));
    dispose();
    main.bytes(7, new Uint8Array([0x62]));

    expect(main.starts).toHaveLength(1);
    expect(received).toEqual([6]);
    expect(main.stops).toBe(1);
    expect(main.listeners()).toBe(0);
  });

  it("reports the taps main ended once, and asks for them again after the backoff", () => {
    const { bridge, main, clock, errors } = firehoseBridge();
    bridge.onFirehose(() => undefined);

    main.ended("tmux connection ended");
    clock.advance(FIRST_REOPEN_MS);

    expect(errors).toEqual([
      "firehose ended: tmux connection ended; reopening in 0.5s",
    ]);
    expect(main.starts).toHaveLength(2);
    // The ended taps' listeners went with them.
    expect(main.listeners()).toBe(2);
  });

  it("says the firehose is opening until main has started its taps", async () => {
    const { bridge, main } = firehoseBridge();
    const statuses: string[] = [];
    bridge.onFirehoseStatus((status) => statuses.push(status.kind));
    bridge.onFirehose(() => undefined);

    expect(statuses).toEqual(["closed", "opening"]);

    main.starts[0].resolve();
    await tick();

    expect(statuses).toEqual(["closed", "opening", "open"]);
  });

  it("takes a start main refused as an end", async () => {
    const { bridge, main, errors } = firehoseBridge();
    bridge.onFirehose(() => undefined);

    main.starts[0].reject(new Error("no active tmux client"));
    await tick();

    expect(errors).toEqual([
      "firehose ended: no active tmux client; reopening in 0.5s",
    ]);
  });
});

describe("the Electron bridge's detach", () => {
  it("reports detach unavailable, and keeps the connection", () => {
    const { bridge, errors, states } = connectedBridge(undefined, [READY]);

    bridge.detach();

    expect(errors).toEqual([
      "detach is unavailable: the main process owns the tmux client",
    ]);
    expect(states.at(-1)).toBe("ready");
    bridge.disconnect();
  });
});

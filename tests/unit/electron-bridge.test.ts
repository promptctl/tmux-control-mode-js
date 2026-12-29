import { subscribeRaw, unsubscribe } from "../../src/commands/index.js";
// tests/unit/electron-bridge.test.ts
// Unit tests for the Electron IPC bridge: createMainBridge + createRendererBridge.
//
// Uses an in-memory IPC hub to couple a fake IpcMain with one or more fake
// IpcRenderers, plus a fake TmuxTransport to drive a real TmuxClient. No real
// Electron is involved.
//
// IMPORTANT: the fake IpcMain mirrors real Electron semantics — second
// handle() call for the same channel throws. The audit (e07.5/C1) called out
// that the previous silent-overwrite hub hid a real production crash.

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { TmuxClient } from "../../src/client.js";
import { isTmuxMessage } from "../../src/emitter.js";
import {
  isConnectionGone,
  TmuxCommandError,
  TmuxInvalidCommandError,
  TmuxReplyFormatError,
} from "../../src/errors.js";
import { dispatchBridgeRequest } from "../../src/connectors/bridge-dispatch.js";
import { createBridgeConnection } from "../../src/connectors/bridge-connection.js";
import type {
  TmuxTransport,
  TransportClose,
} from "../../src/transport/types.js";
import { PaneAction, type TmuxMessage } from "../../src/protocol/types.js";
import type { TopologyError } from "../../src/protocol.js";
import { paneScope, sessionScope } from "../../src/pane-output.js";
import {
  IPC,
  type InvokeReturn,
  type IpcRendererLike,
  type IpcRendererOnListener,
  type MainBridgeOptions,
  type ProxyId,
  parseAckMessage,
  BridgeError,
} from "../../src/connectors/electron/types.js";
import { createMainBridge } from "../../src/connectors/electron/main.js";
import {
  createRendererBridge,
  TmuxClientProxy,
} from "../../src/connectors/electron/renderer.js";
import { RPC_METHOD_NAMES } from "../../src/connectors/rpc.js";
import { PaneStream } from "../../src/window-terminal/engine/pane-stream.js";
import { createIpcHub, invokeRaw, RAW_PROXY } from "./_helpers/ipc-hub.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { captureHostErrors } from "./_helpers/host-errors.js";
import { lineNumberOf, replyTo, sentinelOf } from "./_helpers/wire.js";
import { windowLayoutFields } from "../../src/protocol/layout.js";
import { seedCaptureFooter } from "../helpers/seed-state.js";
import {
  listPaneTopology,
  refreshClientClearFlags,
  refreshClientClearWindowSize,
  refreshClientPaneAction,
  refreshClientSetFlags,
  refreshClientUnsubscribe,
  refreshClientWindowSize,
} from "../../src/protocol/encoder.js";

// ---------------------------------------------------------------------------
// Test-only types
// ---------------------------------------------------------------------------
// `FakeRenderer` and `createIpcHub` live in `./_helpers/ipc-hub.ts` so other
// test files (e.g. connection-state) can drive the bridges without
// duplicating the in-memory IPC scaffolding.

interface FakeTransport {
  readonly transport: TmuxTransport;
  /** Every string the client sent, verbatim. */
  readonly sent: string[];
  /** The command each sent line carried, without its sentinel line. */
  commands(): string[];
  feed(chunk: string): void;
  /** tmux's reply to the oldest line it has not answered yet. */
  answer(output?: readonly string[], terminator?: "end" | "error"): void;
  fireClose(end: TransportClose): void;
}

function createFakeTransport(): FakeTransport {
  let dataCb: ((chunk: string) => void) | null = null;
  let closeCb: ((end: TransportClose) => void) | null = null;
  const sent: string[] = [];
  const unanswered: string[] = [];

  const transport: TmuxTransport = {
    send(cmd) {
      sent.push(cmd);
      unanswered.push(cmd);
      return { ok: true };
    },
    onData(cb) {
      dataCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    close() {
      closeCb?.({ kind: "closed" });
    },
  };

  const feed = (chunk: string): void => dataCb?.(chunk);
  return {
    transport,
    sent,
    commands: () => sent.map((line) => line.split("\n")[0]),
    feed,
    answer(output = [], terminator = "end") {
      const line = unanswered.shift();
      if (line === undefined) throw new Error("no line is awaiting a reply");
      feed(replyTo(line, output, terminator));
    },
    fireClose(end) {
      closeCb?.(end);
    },
  };
}

// ---------------------------------------------------------------------------
// C1 — single-instance enforcement
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — C1 single-instance", () => {
  it("throws ALREADY_REGISTERED on a second createMainBridge for the same ipcMain", () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    expect(() => createMainBridge(client, hub.ipcMain)).toThrow(
      /ALREADY_REGISTERED/,
    );
  });

  it("releases the ipcMain on dispose so a fresh bridge can install", () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);
    handle.dispose();

    // Should not throw.
    const handle2 = createMainBridge(client, hub.ipcMain);
    expect(handle2).toBeDefined();
    handle2.dispose();
  });
});

// ---------------------------------------------------------------------------
// C2 — input validation on renderer requests
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — C2 input validation", () => {
  it("rejects unknown methods without touching the client", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);

    await expect(
      invokeRaw(renderer.ipcRenderer, {
        method: "kill-server",
        args: [],
      }),
    ).resolves.toMatchObject({
      status: "bridge-error",
      error: { code: "BRIDGE_UNKNOWN_METHOD" },
    });
    expect(t.sent).toEqual([]);
  });

  it("rejects malformed envelope (non-object, missing method, non-array args)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);

    await expect(
      invokeRaw(renderer.ipcRenderer, "not-an-object"),
    ).resolves.toMatchObject({
      status: "bridge-error",
      error: { code: "BRIDGE_INVALID_REQUEST" },
    });
    await expect(
      invokeRaw(renderer.ipcRenderer, { args: [] }),
    ).resolves.toMatchObject({
      status: "bridge-error",
      error: { code: "BRIDGE_INVALID_REQUEST" },
    });
    await expect(
      invokeRaw(renderer.ipcRenderer, {
        method: "execute",
        args: "not-an-array",
      }),
    ).resolves.toMatchObject({
      status: "bridge-error",
      error: { code: "BRIDGE_INVALID_REQUEST" },
    });
    expect(t.sent).toEqual([]);
  });

  it("rejects bad arg shapes (wrong arity, wrong type)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);

    const expectInvalidArg = async (req: object): Promise<void> => {
      await expect(invokeRaw(renderer.ipcRenderer, req)).resolves.toMatchObject(
        {
          status: "bridge-error",
          error: { code: "BRIDGE_INVALID_ARG" },
        },
      );
    };

    // execute requires 1 string arg.
    await expectInvalidArg({ method: "execute", args: [] });
    await expectInvalidArg({ method: "execute", args: [42] });
    // sendKeys requires 2 strings.
    await expectInvalidArg({ method: "sendKeys", args: ["%0"] });
    // setPaneAction requires (number, PaneAction).
    await expectInvalidArg({
      method: "setPaneAction",
      args: [1, "bogus-action"],
    });
    // setFlags requires string[].
    await expectInvalidArg({ method: "setFlags", args: [[1, 2, 3]] });
    expect(t.sent).toEqual([]);
  });

  it("rejects malformed raw subscriptions as invalid arguments and preserves a held subscription", async () => {
    const hub = createIpcHub();
    const transport = createFakeTransport();
    const client = new TmuxClient(transport.transport);
    transport.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);

    const format = "#{pane_id}:#{pane_width}:#{pane_height}";
    const subscribe = invokeRaw(renderer.ipcRenderer, {
      method: "subscribeRaw",
      args: ["size", "%3", format],
    });
    await hub.settled();
    const wire = `refresh-client -B 'size':'%3':'${format}'`;
    expect(transport.commands()).toEqual([wire]);
    transport.answer();
    await expect(subscribe).resolves.toMatchObject({ status: "ok" });

    const requests = [
      { method: "unsubscribe", args: ["private-name\0"] },
      { method: "subscribeRaw", args: ["size", "%3\0", format] },
      { method: "subscribeRaw", args: ["size", "%3:private-target", format] },
      { method: "subscribeRaw", args: ["size", "%3", "secret\0suffix"] },
    ];
    for (const request of requests) {
      await expect(
        invokeRaw(renderer.ipcRenderer, request),
      ).resolves.toMatchObject({
        status: "bridge-error",
        error: {
          code: "BRIDGE_INVALID_ARG",
          message: expect.stringMatching(
            /^(?!.*(?:private-name|private-target|secret)).*subscription/,
          ),
        },
      });
    }
    expect(transport.commands()).toEqual([wire]);

    const unsubscribe = invokeRaw(renderer.ipcRenderer, {
      method: "unsubscribe",
      args: ["size"],
    });
    await hub.settled();
    expect(transport.commands()).toEqual([wire, "refresh-client -B 'size'"]);
    transport.answer();
    await expect(unsubscribe).resolves.toMatchObject({ status: "ok" });
  });
});

// ---------------------------------------------------------------------------
// C3 — prototype-chain lookups must not resolve
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — C3 prototype pollution", () => {
  it("rejects method='constructor' / '__proto__' / 'toString' as UNKNOWN_METHOD", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);

    for (const evil of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ]) {
      await expect(
        invokeRaw(renderer.ipcRenderer, { method: evil, args: [] }),
      ).resolves.toMatchObject({
        status: "bridge-error",
        error: { code: "BRIDGE_UNKNOWN_METHOD" },
      });
    }
    expect(t.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// C4 — backpressure preserved across IPC
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — C4 backpressure", () => {
  it("reports a failed presence check for a pane still paused after its byte backlog drains", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const resourceErrors: BridgeError[] = [];
    const resumeFailures: number[] = [];
    const bridge = createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      onResourceError: (error) => resourceErrors.push(error),
      onResumeFailure: ({ paneId }) => resumeFailures.push(paneId),
    });
    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();

    const pause = refreshClientPaneAction(7, PaneAction.Pause);
    const resume = refreshClientPaneAction(7, PaneAction.Continue);
    t.feed(`%output %7 ${"x".repeat(100)}\n`);
    await hub.settled();
    expect(t.commands()).toEqual([pause]);
    t.answer(["%pause %7"]);
    renderer.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 7, bytes: 100 });
    await hub.settled();
    t.answer(["resume denied"], "error");
    await hub.settled();
    t.answer(["resume denied again"], "error");
    await hub.settled();
    expect(resumeFailures).toEqual([7, 7]);
    expect(t.commands()).toEqual([pause, resume, resume]);

    t.feed("%window-close @2\n");
    await hub.settled();
    expect(t.commands()).toEqual([pause, resume, resume, listPaneTopology()]);
    t.answer(["unreadable"]);
    await hub.settled();
    expect(resourceErrors).toEqual([
      expect.objectContaining({
        code: "BRIDGE_PROTOCOL_ERROR",
        cause: expect.any(TmuxReplyFormatError),
      }),
    ]);

    t.feed("%output %7 x\n");
    await hub.settled();
    expect(t.commands().at(-1)).toBe(resume);
    t.answer(["%continue %7"]);
    await hub.settled();
    bridge.dispose();
    client.close();
  });

  it("emits setPaneAction(Pause) once per-pane outstanding crosses the high watermark", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    // Tiny watermarks: 100B high, 25B low. Renderer ackBatchBytes set high so
    // the renderer never acks during this test — we want main to observe
    // unbounded outstanding bytes.
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const renderer = hub.createRenderer();
    createRendererBridge(renderer.ipcRenderer, { ackBatchBytes: 1 << 30 });
    await hub.settled();

    // 5 chunks of 30 bytes = 150 bytes outstanding > 100 → pause emitted once.
    for (let i = 0; i < 5; i++) {
      t.feed(`%output %2 ${"x".repeat(30)}\n`);
    }

    const pauseCmds = t.sent.filter(
      (c) => c.includes("refresh-client") && c.includes("%2:pause"),
    );
    expect(pauseCmds).toHaveLength(1);
  });

  it("waits for Pause acceptance when an IPC ack drains the pane", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    // No proxy — register manually so the test owns ack timing. The proxy's
    // auto-ack is a real-IPC convenience; here we want deterministic control.
    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();

    for (let i = 0; i < 5; i++) {
      t.feed(`%output %3 ${"x".repeat(30)}\n`);
    }
    // 5×30 = 150 outstanding, > high=100 → one pause fired.
    expect(t.sent.filter((c) => c.includes("%3:pause"))).toHaveLength(1);
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(0);

    // The ack drains the pane to 20 bytes while Pause is still unanswered.
    renderer.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 3, bytes: 130 });
    await hub.settled();
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(0);

    t.feed(replyTo(t.sent[0], [], "end", 1));
    await hub.settled();
    expect(t.sent.filter((c) => c.includes("%3:continue"))).toHaveLength(1);
  });

  it("does not re-pause on every chunk while already paused", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();

    for (let i = 0; i < 20; i++) {
      t.feed(`%output %7 ${"x".repeat(30)}\n`);
    }
    expect(t.sent.filter((c) => c.includes("%7:pause"))).toHaveLength(1);
  });

  it("counts outstanding bytes per renderer separately (the slowest renderer drives pause)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    // Two raw subscribers; neither auto-acks.
    const r1 = hub.createRenderer();
    const r2 = hub.createRenderer();
    r1.ipcRenderer.send(IPC.register, RAW_PROXY);
    r2.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();

    // Each chunk fans out to BOTH renderers, 30 bytes to each. Three chunks
    // put 180 in flight but only 90 at either renderer → no pause.
    for (let i = 0; i < 3; i++) t.feed(`%output %9 ${"x".repeat(30)}\n`);
    expect(t.sent.filter((c) => c.includes("%9:pause"))).toHaveLength(0);

    // r1 keeps up; r2 does not. A fourth chunk puts r2 at 120 ≥ 100 → pause.
    r1.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 9, bytes: 90 });
    await hub.settled();
    t.feed(`%output %9 ${"x".repeat(30)}\n`);
    expect(t.sent.filter((c) => c.includes("%9:pause"))).toHaveLength(1);

    t.feed(replyTo(t.sent[0], [], "end", 1));
    await hub.settled();
    // Drop r2 → its 120 bytes evaporate → r1's 30 > low=25 → no resume.
    r2.destroy();
    expect(t.sent.filter((c) => c.includes("%9:continue"))).toHaveLength(0);

    // Ack the rest from r1 → outstanding = 0 → resume.
    r1.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 9, bytes: 30 });
    await hub.settled();
    expect(t.sent.filter((c) => c.includes("%9:continue"))).toHaveLength(1);
  });

  it("invalidates this renderer's outstanding bytes when WebContents is destroyed (resume fires)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const renderer = hub.createRenderer();
    // High ack batch so renderer never acks before destruction.
    createRendererBridge(renderer.ipcRenderer, { ackBatchBytes: 1 << 30 });
    await hub.settled();

    for (let i = 0; i < 5; i++) {
      t.feed(`%output %4 ${"x".repeat(30)}\n`);
    }
    expect(t.sent.filter((c) => c.includes("%4:pause"))).toHaveLength(1);

    renderer.destroy();
    expect(t.sent.filter((c) => c.includes("%4:continue"))).toHaveLength(0);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await hub.settled();
    expect(t.sent.filter((c) => c.includes("%4:continue"))).toHaveLength(1);
  });

  it("dispose resumes any panes the bridge had paused", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });

    const renderer = hub.createRenderer();
    createRendererBridge(renderer.ipcRenderer, { ackBatchBytes: 1 << 30 });
    await hub.settled();

    for (let i = 0; i < 5; i++) {
      t.feed(`%output %5 ${"x".repeat(30)}\n`);
    }
    handle.dispose();
    expect(t.sent.filter((c) => c.includes("%5:continue"))).toHaveLength(0);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await hub.settled();
    expect(t.sent.filter((c) => c.includes("%5:continue"))).toHaveLength(1);
  });

  it("keeps an accepted Pause for a replacement bridge until its peer reaches its own low watermark", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const oldBridge = createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });
    const oldRenderer = hub.createRenderer();
    oldRenderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();
    t.feed(`%output %7 ${"x".repeat(100)}\n`);
    expect(t.commands()).toEqual(["refresh-client -A '%7:pause'"]);
    oldBridge.dispose();

    const replacement = createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 200,
      outputLowWatermark: 75,
    });
    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();
    t.feed(`%output %8 ${"x".repeat(199)}\n`);
    t.feed(`%output %7 ${"x".repeat(200)}\n`);
    t.answer();
    await hub.settled();
    const initial = ["refresh-client -A '%7:pause'"];
    expect(t.commands()).toEqual(initial);

    renderer.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 7, bytes: 124 });
    await hub.settled();
    expect(t.commands()).toEqual(initial);
    renderer.ipcRenderer.send(IPC.ack, RAW_PROXY, { paneId: 7, bytes: 1 });
    await hub.settled();
    expect(t.commands()).toEqual([
      ...initial,
      "refresh-client -A '%7:continue'",
    ]);
    t.answer();
    await hub.settled();
    replacement.dispose();
  });

  it("rejects invalid watermark configuration", () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    expect(() =>
      createMainBridge(client, hub.ipcMain, {
        outputHighWatermark: 10,
        outputLowWatermark: 50,
      }),
    ).toThrow(/INVALID_ARG/);
  });

  it("reports a refused Pause to the main process and retries on new output", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const errors: BridgeError[] = [];
    createMainBridge(client, hub.ipcMain, {
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      onResourceError: (error) => errors.push(error),
    });
    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    await hub.settled();

    t.feed(`%output %5 ${"x".repeat(100)}\n`);
    t.answer(["pause refused"], "error");
    await hub.settled();
    expect(errors).toEqual([
      expect.objectContaining({
        code: "TMUX_ERROR",
        message: expect.stringContaining("pause refused"),
      }),
    ]);
    t.feed("%output %5 x\n");
    expect(t.sent.filter((c) => c.includes("%5:pause"))).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Event forwarding
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — event forwarding", () => {
  it("forwards tmux events in order after earlier main listeners throw", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const namedFault = new Error("main named listener");
    const wildcardFault = new Error("main wildcard listener");
    client.on("window-add", () => {
      throw namedFault;
    });
    client.on("*", (event) => {
      if (event.type === "window-add") throw wildcardFault;
    });
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const typed: TmuxMessage[] = [];
    const wildcard: TmuxMessage[] = [];
    proxy.on("window-add", (ev) => typed.push(ev));
    // Filter to parsed-tmux events so the synthetic connection-state snapshot
    // that main sends on register doesn't perturb the count.
    // [LAW:single-enforcer] use the same discriminator as runtime filtering
    // (src/emitter.ts:isTmuxMessage); inline copies drift when the synthetic
    // event set grows.
    proxy.on("*", (ev) => {
      if (isTmuxMessage(ev)) {
        wildcard.push(ev);
      }
    });

    const errors = captureHostErrors(() => {
      t.feed("%window-add @5\n%session-renamed $1 my-session\n");
    });
    await hub.settled();

    expect(typed).toEqual([{ type: "window-add", windowId: 5 }]);
    expect(wildcard).toHaveLength(2);
    expect(wildcard[0]?.type).toBe("window-add");
    expect(wildcard[1]?.type).toBe("session-renamed");
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(namedFault);
    expect(errors[1]).toBe(wildcardFault);
  });

  it("does NOT forward the main client's topology-error to renderers (each client owns its own bootstrap)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING); // main reaches ready
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const rendererTopoErrors: unknown[] = [];
    proxy.on("topology-error", (ev) => rendererTopoErrors.push(ev));

    // Make the MAIN client topology-dependent so its own router bootstraps
    // (already ready → bootstrap fires immediately) and issues `list-panes -a`.
    client.attachBytesSink(
      { write() {}, end() {} },
      { scope: sessionScope(1) },
    );
    expect(t.sent.some((c) => c.includes("list-panes -a"))).toBe(true);

    // Reject that bootstrap → the MAIN client emits topology-error locally.
    t.answer([], "error");
    await hub.settled();

    // The renderer proxy has its own router and reports its own failures; the
    // main client's per-instance topology-error must not cross the bridge.
    expect(rendererTopoErrors).toHaveLength(0);
  });

  it("surfaces the renderer proxy's OWN bootstrap failure to proxy consumers via topology-error", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING); // main reaches ready
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    // Let the register-time connection-state snapshot reach the proxy so its
    // router is ready before we attach a topology-dependent sink.
    await hub.settled();

    // Event-driven: resolve when the proxy surfaces the failure, so the test
    // waits exactly as long as the real IPC round-trip needs — no fixed
    // microtask-depth flush, and a broken path fails by timeout, not vacuously.
    const topologyError = new Promise<TopologyError>((resolve) => {
      proxy.on("topology-error", (ev) => resolve(ev.error));
    });

    // A session-scoped sink on the PROXY drives its own router to bootstrap:
    // execute("list-panes -a") → IPC → main client → transport.
    proxy.attachBytesSink({ write() {}, end() {} }, { scope: sessionScope(1) });
    await hub.settled();
    expect(t.sent.some((c) => c.includes("list-panes -a"))).toBe(true);

    // Reject that bootstrap invoke with an %error guard block. The rejection
    // round-trips over IPC back to the proxy's router, which reports it.
    t.answer([], "error");

    const err = await topologyError;
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({
      kind: "bootstrap",
      cause: expect.any(TmuxCommandError),
    });
  });

  it("fails a call whose invoke returns no InvokeReturn, rather than hang", async () => {
    // A main of an older version returns the bare envelope.
    const ipc: IpcRendererLike = {
      on: () => undefined,
      removeListener: () => undefined,
      send: () => undefined,
      invoke: () =>
        Promise.resolve({
          status: "ok",
          response: { output: [] },
        } as unknown as InvokeReturn),
    };
    const proxy = createRendererBridge(ipc);
    await expect(proxy.execute("list-windows")).rejects.toMatchObject({
      code: "BRIDGE_PROTOCOL_ERROR",
    });
  });

  it("settles empty input locally and rejects a null execute reply", async () => {
    const channels: string[] = [];
    const ipc: IpcRendererLike = {
      on: () => undefined,
      removeListener: () => undefined,
      send: () => undefined,
      invoke: (channel) => {
        channels.push(channel);
        return Promise.resolve({
          via: "invoke",
          result: { status: "ok", response: null },
        } satisfies InvokeReturn);
      },
    };
    const proxy = createRendererBridge(ipc);
    await expect(proxy.sendKeys(0, "")).resolves.toBeNull();
    expect(() => proxy.sendKeys(-1, "")).toThrow(RangeError);
    expect(channels).toEqual([]);
    await expect(proxy.execute("list-windows")).rejects.toMatchObject({
      code: "BRIDGE_PROTOCOL_ERROR",
    });
    expect(channels).toEqual([IPC.invoke]);
  });

  it("retries scoped routing after a live send refusal and ends both sinks on main's close", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const send = t.transport.send;
    t.transport.send = (line) => {
      t.transport.send = send;
      expect(line.split("\n")[0]).toBe(listPaneTopology());
      return { ok: false, reason: "upstream send refused", closing: false };
    };
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);
    const proxy = createRendererBridge(hub.createRenderer().ipcRenderer);
    await hub.settled();

    const errors: TopologyError[] = [];
    proxy.on("topology-error", ({ error }) => errors.push(error));
    const events: string[] = [];
    const attach = (name: string) =>
      proxy.attachBytesSink(
        {
          write: ({ data }) =>
            events.push(`${name}: ${Buffer.from(data).toString()}`),
          end: () => events.push(`${name}: end`),
        },
        { scope: sessionScope(1) },
      );
    attach("first");
    await hub.settled();

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "bootstrap",
        cause: expect.objectContaining({ code: "BRIDGE_CLOSED" }),
      }),
    ]);
    expect(proxy.connectionState).toEqual({ status: "ready" });
    expect(events).toEqual([]);

    attach("second");
    await hub.settled();
    expect(t.commands()).toEqual([listPaneTopology()]);
    t.answer(["%7 @5 $1"]);
    await hub.settled();
    t.feed("%output %7 recovered\n");
    await hub.settled();
    expect(events).toEqual(["first: recovered", "second: recovered"]);

    t.fireClose({
      kind: "error",
      operation: "write",
      cause: new Error("EPIPE"),
    });
    await hub.settled();
    expect(proxy.connectionState.status).toBe("closed");
    expect(events).toEqual([
      "first: recovered",
      "second: recovered",
      "first: end",
      "second: end",
    ]);
    expect(errors).toHaveLength(1);
  });

  it("a listener that closes on main's closed hears one closed{disposed}, after it", () => {
    let listener: IpcRendererOnListener | undefined;
    let address: ProxyId | undefined;
    const ipc: IpcRendererLike = {
      on: (_c, l) => {
        listener = l;
      },
      removeListener: () => undefined,
      send: (_c: unknown, proxy: ProxyId) => {
        address = proxy;
      },
      invoke: () => new Promise(() => {}),
    };
    const proxy = createRendererBridge(ipc);
    const heard: string[] = [];
    proxy.on("connection-state", (ev) => {
      if (ev.state.status !== "closed") return;
      heard.push(ev.state.reason);
      proxy.close();
    });
    listener!(
      {},
      {
        to: address!,
        msg: {
          type: "connection-state",
          state: { status: "closed", reason: "exit" },
        },
      },
    );
    expect(heard).toEqual(["exit", "disposed"]);
  });

  it("preserves Uint8Array contents through OutputMessage round-trip", async () => {
    // Electron IPC uses structured clone, which preserves Uint8Array natively.
    // The hub now mirrors that with `cloneArgs` (structuredClone per arg) so
    // a regression that depends on shared identity — or stringifies anywhere
    // along the path — fails here the same way it would in production.
    //
    // Pane bytes flow through `attachBytesSink`, not the emitter — the
    // proxy's `on('output', …)` is a TS error because `TmuxEventMap` does
    // not contain `'output'`.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const received: Uint8Array[] = [];
    proxy.attachBytesSink(
      {
        write(msg) {
          // BytesSink contract: msg.data is read-only, copy before retention.
          received.push(msg.data.slice());
        },
        end() {},
      },
      { scope: paneScope(2) },
    );

    t.feed("%output %2 hello\n");
    await hub.settled();

    expect(received).toHaveLength(1);
    expect(received[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(received[0]!)).toEqual(
      Array.from(new TextEncoder().encode("hello")),
    );
  });

  it("fans events out to multiple registered renderers", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);
    const pb = createRendererBridge(b.ipcRenderer);
    await hub.settled();

    const receivedA: number[] = [];
    const receivedB: number[] = [];
    pa.on("window-add", (ev) => receivedA.push(ev.windowId));
    pb.on("window-add", (ev) => receivedB.push(ev.windowId));

    t.feed("%window-add @7\n");
    await hub.settled();

    expect(receivedA).toEqual([7]);
    expect(receivedB).toEqual([7]);
  });

  it("stops forwarding to a renderer once its WebContents is destroyed", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const received: number[] = [];
    proxy.on("window-add", (ev) => received.push(ev.windowId));

    t.feed("%window-add @1\n");
    await hub.settled();
    renderer.destroy();
    t.feed("%window-add @2\n");
    await hub.settled();

    expect(received).toEqual([1]);
  });

  it("proxy.close unsubscribes from further events", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const received: number[] = [];
    proxy.on("window-add", (ev) => received.push(ev.windowId));

    t.feed("%window-add @1\n");
    await hub.settled();
    proxy.close();
    t.feed("%window-add @2\n");
    await hub.settled();

    expect(received).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// Method dispatch
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — method dispatch", () => {
  it("proxy.execute routes through main and resolves with CommandResponse", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.execute("list-windows");
    await hub.settled();
    expect(t.sent).toEqual([`list-windows\n${sentinelOf(t.sent[0])}\n`]);
    expect(lineNumberOf(t.sent[0])).toBe(1);

    t.answer(["@0 zsh 1 -"]);

    const response = await pending;
    expect(response.success).toBe(true);
    expect(response.output).toEqual(["@0 zsh 1 -"]);
  });

  it.each(["%0", 0])("sendKeys targets pane zero with %j", async (target) => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.sendKeys(target, "hello");
    await hub.settled();
    expect(t.sent[0]).toContain("send-keys");
    expect(t.sent[0]).toContain("%0");
    // Keys are sent as raw UTF-8 hex bytes (`send -H`): "hello".
    expect(t.sent[0]).toContain("68 65 6c 6c 6f");

    t.answer(["accepted"]);
    await expect(pending).resolves.toEqual({
      commandNumber: 1,
      timestamp: 1,
      output: ["accepted"],
      success: true,
    });
    await expect(proxy.sendKeys(target, "")).resolves.toBeNull();
    expect(t.sent).toHaveLength(1);
  });

  it.each(["%0", 0])(
    "splitWindow targets pane zero with %j",
    async (target) => {
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const renderer = hub.createRenderer();
      const proxy = createRendererBridge(renderer.ipcRenderer);

      const pending = proxy.splitWindow({ vertical: true, target });
      await hub.settled();
      expect(t.sent[0]).toContain("split-window");
      expect(t.sent[0]).toContain("-v");
      expect(t.sent[0]).toContain("%0");

      t.answer();
      await pending;
    },
  );

  it("setFlags forwards a readonly string array", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.setFlags(["pause-after=2", "no-output"]);
    await hub.settled();
    expect(t.sent[0]).toContain("refresh-client");
    expect(t.sent[0]).toContain("pause-after=2");
    expect(t.sent[0]).toContain("no-output");

    t.answer();
    await pending;
  });

  it("requestReport passes paneId and escape-sequence payload", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();

    // [LAW:no-ambient-temporal-coupling] requestReport now probes the tmux
    // version (refresh-client -r needs 3.5+) before sending the report, so the
    // bridge path makes two round-trips. Drive ordering with the real promise
    // chain — not microtask polling — via an auto-responding transport: each
    // command is answered as it is sent (version probe → "3.6a", everything
    // else → empty success). The test then awaits requestReport to full
    // resolution and inspects t.sent at the end.
    const record = t.transport.send.bind(t.transport);
    t.transport.send = (cmd: string) => {
      const result = record(cmd);
      const output = cmd.includes("#{version}") ? ["3.6a"] : [];
      t.answer(output);
      return result;
    };

    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const report = "\u001b]10;rgb:1818/1818/1818\u001b\\";
    await proxy.requestReport(3, report);

    const reportCmd = t.sent.find((c) => c.includes("refresh-client -r"));
    expect(reportCmd).toBeDefined();
    expect(reportCmd).toContain("%3");
  });

  it("detach is NOT exposed on the proxy (admin-only) and renderer attempts are rejected", async () => {
    // H2: detach tears down the tmux client for every renderer sharing the
    // bridge — it is an admin operation owned by the main process, not any
    // single window. A renderer that crafts a raw {method:'detach'} request
    // is rejected at the trust boundary with UNKNOWN_METHOD; tmux never sees
    // the LF detach signal (so no other windows get torn down).
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    const proxy = createRendererBridge(renderer.ipcRenderer);

    // Compile-time: TmuxClientProxy must not expose detach.
    expect((proxy as unknown as { detach?: unknown }).detach).toBeUndefined();

    // Runtime trust-boundary: bypassing the proxy and crafting a raw IPC
    // payload still gets rejected with BRIDGE_UNKNOWN_METHOD.
    await expect(
      invokeRaw(renderer.ipcRenderer, { method: "detach", args: [] }),
    ).resolves.toMatchObject({
      status: "bridge-error",
      error: { code: "BRIDGE_UNKNOWN_METHOD" },
    });
    expect(t.sent).toEqual([]);
  });

  it("wraps unexpected dispatch errors with method context (H3)", async () => {
    // H3: when the dispatcher's call into TmuxClient throws an unexpected
    // sync error (here: an encoder failure simulated by a transport that
    // rejects send), the bridge re-wraps the error with method context and
    // the cause stack. The renderer must NOT see a bare opaque "send failed"
    // message because that gives no signal about which call broke.
    const hub = createIpcHub();
    const t = createFakeTransport();
    // Make `send` throw — TmuxClient.execute calls transport.send synchronously.
    (t.transport as { send: (cmd: string) => void }).send = () => {
      throw new Error("transport offline");
    };
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    await expect(proxy.execute("list-windows")).rejects.toThrow(
      /BRIDGE_INTERNAL.*method=execute.*transport offline/,
    );
  });

  it("classifies a transport send refusal as BRIDGE_CLOSED carrying the reason", async () => {
    // The DESIGNED refusal path (vs H3's contract-violating throw): a
    // transport not yet open refuses with a typed {ok:false}, TmuxClient.execute
    // rejects with TransportSendError, and the bridge reports it as the
    // operational BRIDGE_CLOSED (never BRIDGE_INTERNAL, which means "bug"),
    // with the refusal reason intact — a swallowed reason would leave the
    // renderer with an unactionable "something failed". [LAW:no-silent-failure]
    const hub = createIpcHub();
    const t = createFakeTransport();
    t.transport.send = () => ({
      ok: false,
      reason: "websocket not open (readyState 0)",
      closing: false,
    });
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    await expect(proxy.execute("list-windows")).rejects.toMatchObject({
      code: "BRIDGE_CLOSED",
      message:
        "[BRIDGE_CLOSED] command not sent: websocket not open (readyState 0)",
    });
  });

  it("classifies a mid-command transport close as BRIDGE_CLOSED, not BRIDGE_INTERNAL", async () => {
    // The OTHER dead-transport path: send() accepted the command (ok:true),
    // but the transport dies before %end/%error arrives. TmuxClient.execute
    // rejects with TransportClosedError — a distinct class from
    // TransportSendError above — and it must classify the same operational
    // way, not fall through to the catch-all BRIDGE_INTERNAL (meant for bugs).
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const callPromise = proxy.execute("list-windows");
    t.fireClose({
      kind: "error",
      operation: "write",
      cause: new Error("EPIPE"),
    });

    await expect(callPromise).rejects.toMatchObject({
      code: "BRIDGE_CLOSED",
    });
  });

  it.each([["new-window -c '/tmp/a\nb'"], ["new-window -e 'A=x\0y'"]])(
    "refuses the unsendable command %j renderer-side with the same TmuxInvalidCommandError a local TmuxClient throws",
    async (bad) => {
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const renderer = hub.createRenderer();
      const proxy = createRendererBridge(renderer.ipcRenderer);

      await expect(proxy.execute(bad)).rejects.toBeInstanceOf(
        TmuxInvalidCommandError,
      );
    },
  );

  it("rejects invalid named subscriptions before invoking IPC", async () => {
    const invoke = vi.fn(() => Promise.reject(new Error("unexpected invoke")));
    const proxy = createRendererBridge({
      invoke,
      on: () => undefined,
      removeListener: () => undefined,
      send: () => undefined,
    });

    const attempts = [
      proxy.subscribeRaw("a:b", "%3", "#{pane_width}"),
      proxy.subscribeRaw("width", "%3\0", "#{pane_width}"),
      proxy.subscribeRaw("width", "%3:other", "#{pane_width}"),
      proxy.subscribeRaw("width", "%3", "secret\0suffix"),
      proxy.unsubscribe("a\0b"),
    ];
    await Promise.all(
      attempts.map((attempt) =>
        expect(attempt).rejects.toBeInstanceOf(TmuxInvalidCommandError),
      ),
    );
    expect(invoke).not.toHaveBeenCalled();
    proxy.close();
  });

  it.each([
    ["", "it is empty"],
    ["# note\nkill-server", "it holds a newline or NUL"],
    ["new-window -e 'TOKEN=s3cr3t\0' -- cmd", "it holds a newline or NUL"],
  ])(
    "classifies the unsendable command %j from a raw RPC peer as BRIDGE_INVALID_ARG, sends nothing, and says only why: %s",
    async (bad, fault) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);

      const bridge = createBridgeConnection({
        client,
        forwardsLifecycle: true,
        reportResumeFailure: () => {},
        reportCoverageReleaseFailure: () => {},
      });
      const outcome = await dispatchBridgeRequest(
        bridge,
        client,
        bridge.registerPeer(),
        { method: "execute", args: [bad] },
      );
      expect(outcome).toMatchObject({
        kind: "bridge-error",
        error: { code: "BRIDGE_INVALID_ARG" },
      });
      expect(t.sent).toEqual([]);
      if (outcome.kind !== "bridge-error") throw new Error("not refused");
      expect(outcome.error.toPayload().message).toBe(
        `command refused: ${fault}`,
      );
    },
  );

  it("rejects the renderer promise when main-side execute fails", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.execute("bogus-cmd");
    await hub.settled();
    t.answer(["unknown command"], "error");

    await expect(pending).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(pending).rejects.toMatchObject({
      response: { success: false, output: ["unknown command"] },
    });
  });
});

// ---------------------------------------------------------------------------
// L1 — every TmuxMessage variant survives structuredClone
//
// Real Electron IPC payloads cross a structured-clone boundary. The bridge
// works today because every TmuxMessage variant is plain data (primitives +
// Uint8Array). Adding a Date / Map / Function / getter to a variant would
// silently break IPC in production while passing every other test. This
// table-driven check freezes the contract: every variant in the union must
// remain structuredClone-safe.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — L1 structuredClone parity", () => {
  // [LAW:one-source-of-truth] One sample per discriminator. The mapped-type
  // signature forces every variant of the TmuxMessage union to appear;
  // adding a new event variant without updating the sample table is a
  // compile error, not a silent skip.
  const SAMPLES: {
    readonly [K in TmuxMessage["type"]]: Extract<TmuxMessage, { type: K }>;
  } = {
    begin: { type: "begin", timestamp: 1, commandNumber: 2, flags: 0 },
    end: { type: "end", timestamp: 1, commandNumber: 2, flags: 0 },
    error: { type: "error", timestamp: 1, commandNumber: 2, flags: 0 },
    output: {
      type: "output",
      paneId: 1,
      data: new Uint8Array([0xde, 0xad]),
    },
    "extended-output": {
      type: "extended-output",
      paneId: 1,
      age: 5,
      data: new Uint8Array([0xbe, 0xef]),
    },
    pause: { type: "pause", paneId: 7 },
    continue: { type: "continue", paneId: 7 },
    "pane-mode-changed": { type: "pane-mode-changed", paneId: 7 },
    "window-add": { type: "window-add", windowId: 11 },
    "window-close": { type: "window-close", windowId: 11 },
    "window-renamed": {
      type: "window-renamed",
      windowId: 11,
      name: "main",
    },
    "window-pane-changed": {
      type: "window-pane-changed",
      windowId: 11,
      paneId: 22,
    },
    "unlinked-window-add": { type: "unlinked-window-add", windowId: 13 },
    "unlinked-window-close": { type: "unlinked-window-close", windowId: 13 },
    "unlinked-window-renamed": {
      type: "unlinked-window-renamed",
      windowId: 13,
      name: "side",
    },
    "layout-change": {
      type: "layout-change",
      windowId: 11,
      ...windowLayoutFields("a", "b", "c"),
    },
    "session-changed": { type: "session-changed", sessionId: 1, name: "s" },
    "session-renamed": { type: "session-renamed", sessionId: 1, name: "s2" },
    "sessions-changed": { type: "sessions-changed" },
    "session-window-changed": {
      type: "session-window-changed",
      sessionId: 1,
      windowId: 11,
    },
    "client-session-changed": {
      type: "client-session-changed",
      clientName: "c",
      sessionId: 1,
      name: "s",
    },
    "client-detached": { type: "client-detached", clientName: "c" },
    "paste-buffer-changed": { type: "paste-buffer-changed", name: "buf" },
    "paste-buffer-deleted": { type: "paste-buffer-deleted", name: "buf" },
    "subscription-changed": {
      type: "subscription-changed",
      name: "n",
      sessionId: 1,
      windowId: null,
      windowIndex: null,
      paneId: null,
      value: "v",
    },
    message: { type: "message", message: "hi" },
    "config-error": { type: "config-error", error: "bad" },
    exit: { type: "exit", reason: "bye" },
  };

  it("every TmuxMessage variant round-trips through structuredClone", () => {
    for (const [variantName, sample] of Object.entries(SAMPLES)) {
      // structuredClone throws DataCloneError on functions / getters / Maps
      // holding un-cloneable values — exactly the failure mode the audit
      // worried about (a future variant silently breaking IPC).
      const cloned = structuredClone(sample);
      expect(
        cloned,
        `variant "${variantName}" did not survive structuredClone deeply`,
      ).toEqual(sample);
      expect(
        cloned,
        `variant "${variantName}" returned the same identity from clone`,
      ).not.toBe(sample);
    }
  });

  it("Uint8Array payloads keep byte content but get fresh identity", () => {
    // Spot-check the only field shape with non-trivial structuredClone
    // semantics. A regression that swaps Uint8Array → ArrayBufferView /
    // DataView would still toEqual but would not satisfy this assertion.
    const sample = SAMPLES.output;
    const cloned = structuredClone(sample);
    expect(cloned.data).toBeInstanceOf(Uint8Array);
    expect(cloned.data).not.toBe(sample.data);
    expect([...cloned.data]).toEqual([...sample.data]);
  });
});

// ---------------------------------------------------------------------------
// L5 — MainBridgeHandle.drain awaits in-flight invoke dispatches
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — L5 drain", () => {
  it("drain resolves immediately when no invokes are in flight", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);
    await handle.drain();
    handle.dispose();
  });

  it("drain awaits every in-flight invoke after dispose (aborted dispatches resolve)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.execute("list-windows").catch((err: unknown) => err);
    await hub.settled();

    // dispose marks every in-flight dispatch aborted but doesn't await them.
    handle.dispose();
    let drainResolved = false;
    const drainPromise = handle.drain().then(() => {
      drainResolved = true;
    });

    // Drain hasn't completed yet — the underlying client.execute is still
    // awaiting its FIFO entry (no tmux response yet).
    await hub.settled();
    expect(drainResolved).toBe(false);

    t.answer();
    await drainPromise;
    expect(drainResolved).toBe(true);

    // The renderer-side promise rejected with ABORTED as expected.
    const err = await pending;
    expect((err as Error).message).toMatch(/ABORTED/);
  });

  it("drain honors timeoutMs and returns even when invokes don't settle", async () => {
    // No fake transport response is fed → the in-flight invoke never settles.
    // drain(25) must return after the timeout regardless.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    // Swallow rejection so vitest doesn't flag it; the handler is still
    // pending until we feed a response (which we never will here).
    void proxy.execute("hangs-forever").catch(() => undefined);
    await hub.settled();

    const start = Date.now();
    await handle.drain(25);
    const elapsed = Date.now() - start;

    // Allow generous slack for CI scheduler — the assertion is "drain
    // returned in roughly 25ms, not seconds".
    expect(elapsed).toBeLessThan(500);
    expect(elapsed).toBeGreaterThanOrEqual(20);

    // Clean up: dispose removes the IPC handlers installed by the bridge.
    // The orphaned in-flight invoke stays pending in the TmuxClient FIFO,
    // but the fake transport holds no real handles (no sockets/timers), so
    // there is nothing for vitest to flag as leaked.
    handle.dispose();
  });
});

// ---------------------------------------------------------------------------
// MainBridgeHandle.dispose
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — dispose", () => {
  it("removes all ipcMain handlers and stops forwarding events", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();

    const received: number[] = [];
    proxy.on("window-add", (ev) => received.push(ev.windowId));

    t.feed("%window-add @1\n");
    await hub.settled();
    handle.dispose();
    t.feed("%window-add @2\n");
    await hub.settled();

    expect(received).toEqual([1]);
  });

  it("after dispose, renderer invoke throws because the handler is gone", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    handle.dispose();

    await expect(proxy.execute("list-windows")).rejects.toThrow(
      /No handler registered/,
    );
  });
});

// ---------------------------------------------------------------------------
// Type surface — TmuxClientProxy mirrors TmuxClient at compile time.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — proxy parity (M6)", () => {
  // [M6] The previous type-surface test only asserted `instanceof
  // TmuxClientProxy`, which proves nothing about parity with TmuxClient or
  // the wire union. The `class TmuxClientProxy implements RpcProxyApi`
  // declaration in renderer.ts already gives us the compile-time guarantee
  // that the proxy mirrors the wire union; the runtime check below proves
  // that every name in RPC_METHOD_NAMES (the sole source of truth for
  // bridged methods) is actually a callable function on the proxy
  // prototype. A regression that adds a wire variant and forgets the
  // proxy method now fails this test rather than silently shipping.
  it("every RPC method name is a callable function on TmuxClientProxy", () => {
    const hub = createIpcHub();
    const r = hub.createRenderer();
    const proxy = createRendererBridge(r.ipcRenderer);
    for (const name of RPC_METHOD_NAMES) {
      const publicName = name === "sizeClaim" ? "claimSize" : name;
      const fn = (proxy as unknown as Record<string, unknown>)[publicName];
      expect(
        typeof fn,
        `proxy is missing method "${publicName}" for the wire method "${name}"`,
      ).toBe("function");
      // Smoke-call: every method should accept its declared argument count.
      // We don't assert the result here (the dispatcher needs a live client)
      // — only that referring to the method does not throw.
      expect(() => fn, `proxy.${name} reference threw on access`).not.toThrow();
    }
  });

  it("Uint8Array %output payloads round-trip across the IPC structuredClone boundary", async () => {
    // [M6] The previous fake hub passed args by reference, hiding bugs that
    // would surface in real Electron when payloads cross structuredClone.
    // The hub now clones every IPC payload; this test pins that contract.
    //
    // Bytes flow through `attachBytesSink`, not the emitter.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);
    await hub.settled();
    const received: Uint8Array[] = [];
    proxy.attachBytesSink(
      {
        write(msg) {
          // BytesSink contract: msg.data is read-only, copy before retention.
          received.push(msg.data.slice());
        },
        end() {},
      },
      { scope: paneScope(1) },
    );

    // Synthesize a %output frame end-to-end through the parser.
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    t.feed(`%output %1 \\336\\255\\276\\357\n`);

    await hub.settled();

    expect(received).toHaveLength(1);
    const bytes = received[0]!;
    expect([...bytes]).toEqual([...payload]);
    // The renderer's copy is a fresh Uint8Array, NOT the main-side identity.
    // (We cannot probe main-side identity directly — but a structuredClone
    // round-trip guarantees the buffers are different objects.)
    expect(bytes).toBeInstanceOf(Uint8Array);
  });
});

// ---------------------------------------------------------------------------
// M1 — forward() must not perturb iteration when teardownSender mutates the
// senders Map mid-loop (a destroyed wc detected during forwarding).
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — M1 forward iteration safety", () => {
  it("delivers to surviving renderers when one is destroyed mid-broadcast", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const c = hub.createRenderer();

    const proxyA = createRendererBridge(a.ipcRenderer);
    const proxyB = createRendererBridge(b.ipcRenderer);
    const proxyC = createRendererBridge(c.ipcRenderer);
    await hub.settled();

    const got: ("a" | "c")[] = [];
    proxyA.attachBytesSink(
      {
        write() {
          got.push("a");
        },
        end() {},
      },
      { scope: paneScope(42) },
    );
    proxyC.attachBytesSink(
      {
        write() {
          got.push("c");
        },
        end() {},
      },
      { scope: paneScope(42) },
    );
    // proxyB receives nothing — destroyed before broadcast.

    // Destroy B's wc directly (real Electron: webContents went away during
    // event delivery). Then drive a %output through main; main's byte
    // forwarder must visit A and C without skipping or double-tearing-down.
    b.destroy();
    void proxyB; // keep reference so unused-variable lint is quiet

    t.feed(`%output %42 ok\n`);
    await hub.settled();

    expect(got.sort()).toEqual(["a", "c"]);
  });
});

// ---------------------------------------------------------------------------
// M2 — page-end listeners do not leak after a sender is torn down via
// unregister while its WebContents is still alive.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — M2 page-end-listener cleanup", () => {
  it("removes the page-end handlers when teardown is driven by unregister", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const r = hub.createRenderer();
    const proxy = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    expect(r.pageListenerCount()).toBe(4);

    proxy.close(); // sends tmux:unregister → main.teardownSender
    await hub.settled();
    expect(r.pageListenerCount()).toBe(0);
  });

  it("removes the page-end handlers when teardown is driven by dispose", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const r = hub.createRenderer();
    createRendererBridge(r.ipcRenderer);
    await hub.settled();
    expect(r.pageListenerCount()).toBe(4);

    handle.dispose();
    expect(r.pageListenerCount()).toBe(0);
  });

  it("duplicate tmux:unregister from a single proxy is a noop (L3)", async () => {
    // A misbehaving or double-firing renderer can resend tmux:unregister.
    // The bridge must not double-decrement refcounts or duplicate any
    // release side effect — release is idempotent by lookup.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const r = hub.createRenderer();
    r.ipcRenderer.send(IPC.register, RAW_PROXY);
    const sub = invokeRaw(r.ipcRenderer, {
      method: "subscribeRaw",
      args: ["focus", "", "#{pane_id}"],
    });
    await hub.settled();
    t.answer();
    await sub;

    // First unregister: refcount 1 → 0 → tmux unsubscribe fires.
    r.ipcRenderer.send(IPC.unregister, RAW_PROXY);
    await hub.settled();
    expect(
      t.commands().filter((c) => c === "refresh-client -B 'focus'"),
    ).toHaveLength(1);

    // Second unregister: noop, no additional unsubscribe.
    r.ipcRenderer.send(IPC.unregister, RAW_PROXY);
    await hub.settled();
    expect(
      t.commands().filter((c) => c === "refresh-client -B 'focus'"),
    ).toHaveLength(1);
  });

  it("late destroy after unregister is a no-op (no double teardown, no error)", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const r = hub.createRenderer();
    const proxy = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    expect(r.pageListenerCount()).toBe(4);
    proxy.close();
    await hub.settled();
    expect(r.pageListenerCount()).toBe(0);

    // Firing destroy now should not throw — no page-end handler is attached.
    expect(() => r.destroy()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// M8 — invokeTimeoutMs.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — M8 invoke timeout", () => {
  it("rejects with BridgeError(TIMEOUT) when the IPC call does not settle in time", async () => {
    // Fake renderer that lets us control settle timing of a single in-flight
    // invoke. We bypass the real ipcMain handler so the call simply hangs.
    let resolveStuck: (v: InvokeReturn) => void = () => {};
    const stuckIpc: IpcRendererLike = {
      invoke: () =>
        new Promise((resolve) => {
          resolveStuck = resolve;
        }),
      send: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    };
    const proxy = new TmuxClientProxy(stuckIpc, { invokeTimeoutMs: 25 });

    const err = await proxy.execute("anything").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("BRIDGE_TIMEOUT");

    // Late settlement must not throw an unhandled rejection (the timer
    // already rejected the renderer-side promise; the resolution is just
    // discarded). vitest will fail the test if an unhandled rejection
    // propagates, so the absence of a failure here is the assertion.
    resolveStuck({
      via: "invoke",
      result: {
        status: "bridge-error",
        error: new BridgeError("BRIDGE_CLOSED", "late").toPayload(),
      },
    });
    await new Promise((r) => setTimeout(r, 5));
  });

  it("does not start a timer when invokeTimeoutMs is 0 (default)", async () => {
    // Nothing to assert beyond "the call resolves normally" — but we use
    // vitest's fake-timer escape: a real timer would never fire because the
    // call resolves first. We assert correctness of the result.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const r = hub.createRenderer();
    const proxy = new TmuxClientProxy(r.ipcRenderer); // no timeout option

    const p = proxy.listPanes();
    await hub.settled();
    t.answer();
    const resp = await p;
    expect(resp).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Import-graph smoke test: renderer must not transitively pull Node modules.
// ---------------------------------------------------------------------------

// Extract every RUNTIME module-graph edge from a TS source. An edge is a
// specifier that pulls its target into the renderer's runtime bundle — the
// thing a Node import would ride into the browser. Type-only forms are erased
// by tsc and create NO runtime edge, so they are deliberately excluded (the
// renderer legitimately imports TYPES from Node-only files, e.g. an
// `implements TmuxConnection` clause whose declaration lives in client.ts).
//
// The set of forms is grammar-defined by the TS parser rather than matched by
// a hand-rolled regex: a regex must enumerate syntactic shapes and silently
// misses every one it forgot (this gate previously missed `export ... from`
// re-exports and dynamic `import()` — a Node import smuggled through either
// slipped past the renderer/Node boundary check). The parser closes that
// enumeration gap by construction. [LAW:types-are-the-program] [LAW:no-silent-failure]
//
//   COLLECT (runtime edge)              │ SKIP (type-only, fully erased)
//   ────────────────────────────────────┼───────────────────────────────────
//   import d from "m"                    │ import type { X } from "m"
//   import { a } from "m"                │ export type { X } from "m"
//   import * as n from "m"               │ import { type X } from "m"  (all-type)
//   import "m"          (side-effect)    │ export { type X } from "m"  (all-type)
//   import d, { a } from "m"             │
//   export { a } from "m"    (re-export) │
//   export * from "m"        (re-export) │
//   export * as n from "m"   (re-export) │
//   import("m")         (dynamic literal)│
function collectModuleEdges(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specs: string[] = [];

  // `import { type A, type B } from "m"` with no default/namespace binding is
  // fully erased; if ANY binding is a value, a runtime edge remains. Note the
  // `length > 0` guard: `import {} from "m"` has zero specifiers, and an empty
  // `.every()` is vacuously true — but empty braces are a *side-effect* import
  // (the module still loads at runtime), so they must NOT be classified as
  // type-only, else a `import {} from "node:fs"` edge slips the gate.
  const importClauseIsTypeOnly = (clause: ts.ImportClause): boolean => {
    if (clause.isTypeOnly) return true; // `import type { ... }`
    if (clause.name !== undefined) return false; // default binding is a value
    const b = clause.namedBindings;
    if (b !== undefined && ts.isNamespaceImport(b)) return false; // `* as ns`
    if (b !== undefined && ts.isNamedImports(b)) {
      return b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly);
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      // No importClause → `import "m"`, a pure side-effect runtime edge.
      const typeOnly =
        node.importClause !== undefined &&
        importClauseIsTypeOnly(node.importClause);
      if (!typeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        specs.push(node.moduleSpecifier.text);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined
    ) {
      // `export ... from "m"`. isTypeOnly covers `export type { X } from`;
      // a fully-inline-type named re-export is erased too — mirror imports,
      // including the `length > 0` guard so `export {} from "m"` (a runtime
      // side-effect re-export) is not vacuously classified as type-only.
      const allInlineType =
        node.exportClause !== undefined &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((e) => e.isTypeOnly);
      if (
        !node.isTypeOnly &&
        !allInlineType &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specs.push(node.moduleSpecifier.text);
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      // Dynamic `import("m")` — always a runtime edge. A non-literal specifier
      // can't be resolved statically; surface it loudly rather than silently
      // dropping an unanalyzable edge past the gate. [LAW:no-silent-failure]
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg)) {
        specs.push(arg.text);
      } else {
        throw new Error(
          `[import-graph] non-literal dynamic import in ${fileName} — the ` +
            `renderer-purity gate cannot statically resolve its target; make ` +
            `the specifier a string literal so the edge stays analyzable.`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specs;
}

describe("Electron IPC bridge — renderer import graph", () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));

  const NODE_BUILTIN = new Set([
    "assert",
    "buffer",
    "child_process",
    "cluster",
    "crypto",
    "dgram",
    "dns",
    "events",
    "fs",
    "fs/promises",
    "http",
    "https",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "querystring",
    "readline",
    "stream",
    "tls",
    "url",
    "util",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
  ]);

  async function walk(entry: string): Promise<{
    files: Set<string>;
    allImports: { from: string; spec: string }[];
  }> {
    const files = new Set<string>();
    const allImports: { from: string; spec: string }[] = [];
    const queue: string[] = [entry];
    while (queue.length > 0) {
      const f = queue.shift()!;
      if (files.has(f)) continue;
      files.add(f);
      const src = await readFile(f, "utf-8");
      // Grammar-defined runtime edges only — see collectModuleEdges. Type-only
      // imports/re-exports are excluded there, so the walk never traverses into
      // Node-only files via a compile-time-erased edge.
      for (const spec of collectModuleEdges(src, f)) {
        allImports.push({ from: f, spec });
        if (spec.startsWith(".")) {
          const abs = resolve(dirname(f), spec.replace(/\.js$/, ".ts"));
          queue.push(abs);
        }
      }
    }
    return { files, allImports };
  }

  it("renderer.ts + transitive imports contain zero Node built-ins", async () => {
    const entry = resolve(
      __dirname,
      "../../src/connectors/electron/renderer.ts",
    );
    const { allImports } = await walk(entry);

    const forbidden = allImports.filter(({ spec }) => {
      const bare = spec.replace(/^node:/, "");
      return spec.startsWith("node:") || NODE_BUILTIN.has(bare);
    });
    expect(forbidden).toEqual([]);
  });

  it("renderer.ts + transitive imports never reach src/client or src/transport", async () => {
    const entry = resolve(
      __dirname,
      "../../src/connectors/electron/renderer.ts",
    );
    const { files } = await walk(entry);

    // [LAW:single-enforcer] The walk resolves every runtime edge to the file
    // it reaches, so the visited files are the one exact test: none may live
    // in src/transport/ or be src/client.ts.
    for (const f of files) {
      expect(f).not.toMatch(/\/src\/transport\//);
      expect(f).not.toMatch(/\/src\/client\.ts$/);
    }
  });

  // Negative test for the enumeration gap this gate previously had. The old
  // regex matched only `import` statements, so a Node import smuggled through
  // an `export ... from` re-export or a dynamic `import()` slipped past both
  // assertions above. Prove the parser-based extractor collects every runtime
  // edge form (so the gate would flag them) and still erases type-only forms
  // (so it doesn't false-positive on legitimate type imports from Node-only
  // files). [LAW:no-silent-failure]
  it("catches re-exports and dynamic imports; erases type-only edges", () => {
    const src = [
      `import { real } from "./local.js";`, // value import — edge
      `import type { T } from "../../src/client.js";`, // type-only stmt — NOT an edge
      `export { fs } from "node:fs";`, // re-export — edge (regex MISSED this)
      `export * from "child_process";`, // re-export-all — edge (regex MISSED this)
      `export * as net from "node:net";`, // re-export-ns — edge (regex MISSED this)
      `export type { U } from "../../src/transport/types.js";`, // type re-export — NOT an edge
      `async function load() { return import("os"); }`, // dynamic — edge (regex MISSED this)
      `import { type Only } from "node:crypto";`, // all-inline-type — NOT an edge
      `import {} from "node:dns";`, // empty-brace side-effect — edge (loads at runtime)
      `export {} from "node:tls";`, // empty-brace re-export — edge (runtime dependency)
    ].join("\n");

    const specs = collectModuleEdges(src, "/synthetic/renderer.ts");

    // Every runtime-edge form is collected — the smuggling routes are closed.
    // Empty-brace forms (node:dns, node:tls) must NOT be vacuously erased: they
    // are side-effect edges that still load the module at runtime.
    expect(specs).toEqual(
      expect.arrayContaining([
        "./local.js",
        "node:fs",
        "child_process",
        "node:net",
        "os",
        "node:dns",
        "node:tls",
      ]),
    );
    // Every type-only form is erased — no false positives on legit type imports.
    expect(specs).not.toContain("../../src/client.js");
    expect(specs).not.toContain("../../src/transport/types.js");
    expect(specs).not.toContain("node:crypto");

    // The smuggled Node imports are exactly what the "zero Node built-ins"
    // assertion flags — so a re-export or dynamic import of a Node module now
    // fails the gate instead of passing silently.
    const forbidden = specs.filter((spec) => {
      const bare = spec.replace(/^node:/, "");
      return spec.startsWith("node:") || NODE_BUILTIN.has(bare);
    });
    expect(forbidden).toEqual(
      expect.arrayContaining(["node:fs", "child_process", "node:net", "os"]),
    );
  });

  // The extractor must refuse to silently pass an edge it cannot analyze,
  // rather than dropping it. [LAW:no-silent-failure]
  it("throws on a non-literal dynamic import (unanalyzable edge)", () => {
    const src = `const mod = "os"; async function f() { return import(mod); }`;
    expect(() => collectModuleEdges(src, "/synthetic/x.ts")).toThrow(
      /non-literal dynamic import/,
    );
  });
});

// ---------------------------------------------------------------------------
// Two-renderer integration ("opens two windows") — proves the bridge survives
// a second window being created (real-Electron-style fake throws on duplicate
// handle()) and that subscribers fan-out correctly.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — two-window scenario", () => {
  it("creates a second renderer without re-installing the bridge", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    // Renderer 1 (window 1).
    const r1 = hub.createRenderer();
    const p1 = createRendererBridge(r1.ipcRenderer);
    const got1: number[] = [];
    p1.on("window-add", (ev) => got1.push(ev.windowId));

    // Renderer 2 (window 2) — would crash if the bridge re-registered the
    // ipcMain.handle for tmux:invoke. Real Electron throws, our fake throws,
    // and createMainBridge throws ALREADY_REGISTERED if you try to install
    // twice. The right shape is "createMainBridge once, many windows".
    const r2 = hub.createRenderer();
    const p2 = createRendererBridge(r2.ipcRenderer);
    const got2: number[] = [];
    p2.on("window-add", (ev) => got2.push(ev.windowId));

    await hub.settled();
    t.feed("%window-add @11\n");
    await hub.settled();
    expect(got1).toEqual([11]);
    expect(got2).toEqual([11]);

    // Both renderers can independently invoke commands through the single
    // shared handler.
    const p1Pending = p1.execute("list-windows");
    await hub.settled();
    t.answer();
    await p1Pending;

    const p2Pending = p2.execute("list-panes");
    await hub.settled();
    t.answer();
    await p2Pending;

    expect(t.commands()).toContain("list-windows");
    expect(t.commands()).toContain("list-panes");
  });

  it("regression — fake hub mirrors real Electron: second handle() throws", () => {
    const hub = createIpcHub();
    // Direct second registration on the same channel must throw.
    const hang = () => new Promise<never>(() => {});
    hub.ipcMain.handle("tmux:invoke", hang);
    expect(() => hub.ipcMain.handle("tmux:invoke", hang)).toThrow(
      /second handler/,
    );
  });
});

// ---------------------------------------------------------------------------
// H4 — Per-sender pending invoke tracking; abandonment on destroyed
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — H4 per-sender pending invokes", () => {
  it("aborts in-flight invoke when sender is destroyed; FIFO stays correlated", async () => {
    // Renderer A invokes; renderer A is destroyed BEFORE tmux replies;
    // renderer B subsequently invokes. The TmuxClient FIFO must NOT be
    // purged on A's death — A's pending entry stays in line, A's tmux
    // response pops A's entry (resolved into the void on the bridge side
    // because A is aborted), B's tmux response pops B's entry and lands.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);
    const pb = createRendererBridge(b.ipcRenderer);

    void pa.execute("list-windows");
    await hub.settled();
    // tmux has not yet replied — kill A.
    a.destroy();
    // Now B starts a request; tmux processes them in order.
    const bResult = pb.execute("list-panes");

    // Tmux replies to A's command first (still in FIFO), then B's.
    await hub.settled();
    t.answer(["@0 zsh 1 -"]);
    await hub.settled();
    t.answer(["%1 main 0 -"]);
    await hub.settled();

    // A's page is gone, so nothing hears main's answer; main still settles
    // A's invoke as aborted rather than holding it open.
    expect(a.unheardReplies).toMatchObject([
      {
        via: "invoke",
        result: {
          status: "bridge-error",
          error: {
            code: "BRIDGE_ABORTED",
            message: expect.stringMatching(/method=execute/),
          },
        },
      },
    ]);

    // B's invoke MUST receive its own response (correlation intact).
    const bResp = await bResult;
    expect(bResp.success).toBe(true);
    expect(bResp.output).toEqual(["%1 main 0 -"]);
  });

  it("settles an in-flight invoke as a gone connection when the proxy closes mid-request", async () => {
    // close() on the proxy sends IPC.unregister, and main tears the sender
    // down; the proxy no longer hears IPC.event, so it settles the call
    // itself rather than leave it orphaned.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.execute("list-windows").catch((err: unknown) => err);
    await hub.settled();
    proxy.close();
    await hub.settled();
    t.answer();

    expect(isConnectionGone(await pending)).toBe(true);
  });

  it("dispose aborts every in-flight invoke", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const pending = proxy.execute("list-windows").catch((err: unknown) => err);
    await hub.settled();
    handle.dispose();

    // After dispose, the IPC handler is gone. The pending invoke was already
    // awaiting on dispatchRpcRequest(client, ...) — feeding a response still
    // resolves the underlying promise, but the post-await branch sees
    // aborted and throws.
    await hub.settled();
    t.answer();

    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/ABORTED/);
  });
});

// ---------------------------------------------------------------------------
// H7 — Per-sender subscription scoping (ownership + refcount + auto-cleanup)
//
// Wire helpers: tmux's `refresh-client -B` is overloaded — `'name':'value':
// 'format'` is subscribe, bare `'name'` is unsubscribe. The encoder wraps
// every arg in single quotes (see src/protocol/encoder.ts tmuxEscape), so
// the wire shape is unambiguous on the test side.
// ---------------------------------------------------------------------------

function isUnsubscribeWire(line: string, name: string): boolean {
  return line === `refresh-client -B '${name}'\n${sentinelOf(line)}\n`;
}

function isSubscribeWire(line: string, name: string): boolean {
  return line.startsWith(`refresh-client -B '${name}':'`);
}

describe("Electron IPC bridge — H7 subscription scoping", () => {
  it("rejects unsubscribe of a name the sender does not own", async () => {
    // A subscribes "focus"; B tries to unsubscribe it. B's request fails
    // with UNKNOWN_SUBSCRIPTION; tmux unsubscribe is NOT called.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);
    const pb = createRendererBridge(b.ipcRenderer);

    // A subscribes — bridge forwards the subscribe to tmux.
    const aSub = pa.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    t.answer();
    await aSub;
    expect(t.sent.some((c) => isSubscribeWire(c, "focus"))).toBe(true);

    const sentBefore = t.sent.length;

    // B attempts to unsubscribe — bridge rejects at the trust boundary.
    await expect(pb.unsubscribe("focus")).rejects.toThrow(
      /UNKNOWN_SUBSCRIPTION/,
    );

    // Tmux must not have seen any unsubscribe attempt.
    expect(t.sent.slice(sentBefore)).toEqual([]);
  });

  it("refcounts subscriptions: tmux unsubscribe fires only after the last sender drops", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);
    const pb = createRendererBridge(b.ipcRenderer);

    const aSub = pa.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    t.answer();
    const actual = {
      commandNumber: 1,
      timestamp: 1,
      output: [],
      success: true,
    };
    await expect(aSub).resolves.toEqual(actual);
    const sentBefore = t.sent.length;
    await expect(
      pb.subscribeRaw("focus", "", "#{pane_id}"),
    ).resolves.toBeNull();
    await expect(pa.unsubscribe("focus")).resolves.toBeNull();
    expect(t.sent.slice(sentBefore)).toEqual([]);

    // B unsubscribes — refcount hits 0 → tmux call.
    const bUnsub = pb.unsubscribe("focus");
    await hub.settled();
    t.answer();
    await expect(bUnsub).resolves.toEqual(actual);
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "focus"))).toHaveLength(1);
  });

  it("auto-unsubscribes a sender's subscriptions when its WebContents is destroyed", async () => {
    // Single-owner case: A subscribes "focus" then dies → tmux unsubscribe
    // fires automatically as part of teardown (no leak).
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);

    const sub = pa.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    t.answer();
    await sub;

    a.destroy();

    // Refcount went 1 → 0; bridge issues tmux unsubscribe.
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "focus"))).toHaveLength(1);
  });

  it("auto-cleanup respects refcount: surviving sender keeps the subscription alive", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const b = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);
    const pb = createRendererBridge(b.ipcRenderer);

    const aSub = pa.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    t.answer();
    await aSub;
    // Same (what, format): the refcount bumps and tmux is not asked.
    const bSub = pb.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    await bSub;

    a.destroy();
    // B still owns "focus"; refcount = 1; no tmux unsubscribe yet.
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "focus"))).toEqual([]);

    // When B finally goes too, the unsubscribe fires.
    b.destroy();
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "focus"))).toHaveLength(1);
  });

  it("dispose clears every refcounted subscription with one tmux unsubscribe each", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const handle = createMainBridge(client, hub.ipcMain);

    const a = hub.createRenderer();
    const pa = createRendererBridge(a.ipcRenderer);

    const aSub1 = pa.subscribeRaw("focus", "", "#{pane_id}");
    await hub.settled();
    t.answer();
    await aSub1;
    const aSub2 = pa.subscribeRaw("layout", "", "#{window_id}");
    await hub.settled();
    t.answer();
    await aSub2;

    handle.dispose();

    // Bridge issues an unsubscribe per refcounted name on dispose.
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "focus"))).toHaveLength(1);
    expect(t.sent.filter((c) => isUnsubscribeWire(c, "layout"))).toHaveLength(
      1,
    );
  });

  // -------------------------------------------------------------------------
  // qz5.5 / C1 — divergent re-subscribe across senders.
  //
  // Pre-qz5.5 (electron/main.ts:316-331), `subscribeForSender` always
  // forwarded `client.subscribeRaw(name, what, format)` to tmux. When sender A
  // held name=foo with format='#{a}' and sender B subscribed name=foo with
  // format='#{b}', tmux's binding for "foo" was overwritten to '#{b}' but
  // A's per-sender record still claimed it owned "foo" — so A's events
  // arrived in B's format until A unsubscribed, at which point the refcount
  // hit 0 and B's binding was destroyed too. The audit (C1) called this out
  // as "either key on (name, what, format) or reject divergent re-subscribes
  // — document which".
  //
  // qz5.5 chose REJECTION via the shared BridgeConnection helper: a peer
  // claiming an existing name with a different (what, format) gets
  // BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT. To update the format, unsubscribe
  // first.
  // -------------------------------------------------------------------------
  describe("Electron IPC bridge — qz5.5 C1 divergent re-subscribe", () => {
    it("rejects a second sender re-subscribing the same name with a different (what, format)", async () => {
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const a = hub.createRenderer();
      const b = hub.createRenderer();
      const pa = createRendererBridge(a.ipcRenderer);
      const pb = createRendererBridge(b.ipcRenderer);

      // A claims (foo, '', '#{a}'); bridge forwards to tmux with '#{a}'.
      const aSub = pa.subscribeRaw("foo", "", "#{a}");
      await hub.settled();
      t.answer();
      await aSub;

      // B attempts to claim (foo, '', '#{b}') — different format.
      // Bridge MUST reject so A's binding is preserved.
      await expect(pb.subscribeRaw("foo", "", "#{b}")).rejects.toMatchObject({
        code: "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
      });

      // tmux must not have seen a second subscribe overwriting A's format.
      // (Electron's encoder produces `refresh-client -B 'foo':'':'#{...}'\n`.)
      const fooSubs = t.sent.filter((c) =>
        c.startsWith("refresh-client -B 'foo':"),
      );
      expect(fooSubs).toHaveLength(1);
      expect(fooSubs[0]).toContain("'#{a}'");
      expect(fooSubs[0]).not.toContain("'#{b}'");
    });

    it("accepts a second sender claiming the same name with the SAME (what, format) (refcount bumps; tmux not re-asked)", async () => {
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const a = hub.createRenderer();
      const b = hub.createRenderer();
      const pa = createRendererBridge(a.ipcRenderer);
      const pb = createRendererBridge(b.ipcRenderer);

      const aSub = pa.subscribeRaw("foo", "", "#{x}");
      await hub.settled();
      t.answer();
      await aSub;

      // B takes ownership of the installed binding without writing again.
      const sentBefore = t.sent.length;
      await expect(pb.subscribeRaw("foo", "", "#{x}")).resolves.toBeNull();
      expect(t.sent.slice(sentBefore)).toEqual([]);
    });

    it("rolls back the entire record (and every concurrent joiner) when tmux rejects the first subscribe", async () => {
      // Race the bloodhound caught in the qz5.5 review: the helper
      // optimistically installed a record before `client.subscribeRaw`
      // resolved, so a concurrent peer with the matching (what, format)
      // could short-circuit to a synthesized OK. If tmux then rejected the
      // first call, the second peer was left holding a phantom
      // subscription. The fix queues concurrent joiners on an `inflight`
      // promise; this test pins that they all reject together.
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const a = hub.createRenderer();
      const b = hub.createRenderer();
      const pa = createRendererBridge(a.ipcRenderer);
      const pb = createRendererBridge(b.ipcRenderer);

      // A initiates the subscribe; B races in with the same (what, format).
      const aSub = pa.subscribeRaw("foo", "", "#{x}");
      // A's subscribe reaches client.subscribeRaw before B's call, so B
      // observes the record and queues on inflight.
      await hub.settled();
      const bSub = pb.subscribeRaw("foo", "", "#{x}");
      await hub.settled();

      // tmux rejects A's subscribe. Both A and B must reject — B was
      // queued on the inflight promise, not optimistically resolved.
      t.answer(["nope"], "error");

      await expect(aSub).rejects.toBeInstanceOf(TmuxCommandError);
      await expect(bSub).rejects.toBeInstanceOf(TmuxCommandError);

      // Neither peer should still be carrying ownership — a follow-up
      // unsubscribe would surface BRIDGE_UNKNOWN_SUBSCRIPTION because the
      // rollback dropped both peers' state.subscriptions and deleted the
      // shared record.
      await expect(pa.unsubscribe("foo")).rejects.toMatchObject({
        code: "BRIDGE_UNKNOWN_SUBSCRIPTION",
      });
      await expect(pb.unsubscribe("foo")).rejects.toMatchObject({
        code: "BRIDGE_UNKNOWN_SUBSCRIPTION",
      });
    });

    it("allows a sender to update its OWN format after unsubscribing first", async () => {
      // The rejection rule says "to update format, unsubscribe first". This
      // pins that the workaround actually works — a single owner can
      // unsubscribe + re-subscribe with a new format and tmux sees both
      // calls in order.
      const hub = createIpcHub();
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      createMainBridge(client, hub.ipcMain);

      const a = hub.createRenderer();
      const pa = createRendererBridge(a.ipcRenderer);

      const sub1 = pa.subscribeRaw("foo", "", "#{a}");
      await hub.settled();
      t.answer();
      await sub1;

      const unsub = pa.unsubscribe("foo");
      await hub.settled();
      t.answer();
      await unsub;

      // Now re-subscribe with a different format — refcount is 0 again, so
      // the new (what, format) becomes the canonical record without a
      // conflict.
      const sub2 = pa.subscribeRaw("foo", "", "#{b}");
      await hub.settled();
      t.answer();
      const resp2 = await sub2;
      expect(resp2).toMatchObject({ success: true });
      const fooSubs = t.sent.filter((c) =>
        c.startsWith("refresh-client -B 'foo':"),
      );
      expect(fooSubs).toHaveLength(2);
      expect(fooSubs[0]).toContain("'#{a}'");
      expect(fooSubs[1]).toContain("'#{b}'");
    });
  });
});

// ---------------------------------------------------------------------------
// parseAckMessage — ack channel trust boundary validation
// ---------------------------------------------------------------------------

describe("parseAckMessage — trust boundary", () => {
  it("accepts valid ack", () => {
    const msg = parseAckMessage({ paneId: 3, bytes: 1024 });
    expect(msg).toEqual({ paneId: 3, bytes: 1024 });
  });

  it.each([
    ["non-object", "string"],
    ["null", null],
    ["array", [1, 2]],
  ])("rejects %s envelope", (_name, value) => {
    expect(() => parseAckMessage(value)).toThrow(/INVALID_ARG/);
  });

  it.each([
    ["negative paneId", { paneId: -1, bytes: 0 }],
    ["non-integer paneId", { paneId: 3.5, bytes: 0 }],
    ["NaN paneId", { paneId: Number.NaN, bytes: 0 }],
    ["negative bytes", { paneId: 0, bytes: -1 }],
    ["non-finite bytes", { paneId: 0, bytes: Infinity }],
    ["missing paneId", { bytes: 0 }],
    ["missing bytes", { paneId: 0 }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseAckMessage(value)).toThrow(/INVALID_ARG/);
  });
});

// ---------------------------------------------------------------------------
// qz5.2 — BridgeError round-trips with .code preserved across Electron IPC.
//
// Real Electron's `ipcMain.handle` rejection serializer drops subclass
// properties on Error instances, so a renderer reading `.code` directly off
// a thrown rejection will see `undefined`. The bridge solves this by
// returning a typed `InvokeResultEnvelope` and letting the renderer
// reconstruct via `BridgeError.fromPayload`. These tests prove that:
//
//   1. The renderer-side rejection IS a BridgeError instance.
//   2. The `.code` field survives the structured-clone hop.
//   3. The same class identity is shared with the WebSocket connector
//      (one `BridgeError` declaration in `src/connectors/errors.ts`).
// ---------------------------------------------------------------------------

describe("qz5.2 — BridgeError round-trips through Electron IPC", () => {
  it("renderer-side rejection is `instanceof BridgeError` with `.code` preserved (BRIDGE_INTERNAL)", async () => {
    // Drive a BRIDGE_INTERNAL rejection by making the synchronous send path
    // throw inside TmuxClient — the bridge wraps it via the envelope.
    const hub = createIpcHub();
    const t = createFakeTransport();
    (t.transport as { send: (cmd: string) => void }).send = () => {
      throw new Error("transport offline");
    };
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    const proxy = createRendererBridge(renderer.ipcRenderer);

    const err = await proxy.execute("list-windows").then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("BRIDGE_INTERNAL");
    expect((err as Error).message).toMatch(/method=execute/);
    // Stack preservation regression (qz5.2 PR feedback): the cause's stack
    // must propagate across IPC so renderer-side logs localize to the
    // function that actually threw, not just to the bridge wrapper. The
    // pre-envelope code did this via `wrapped.stack = own + "\nCaused by: " + cause.stack`;
    // the new payload-based path must give the renderer the same context.
    const stack = (err as Error).stack ?? "";
    expect(stack).toMatch(/Caused by:/);
    expect(stack).toMatch(/transport offline/);
  });

  it("renderer-side rejection carries BRIDGE_UNKNOWN_METHOD via the proxy", async () => {
    // Going through the proxy is the canonical reconstruction path. Calling
    // a method that fails parseRpcRequest must surface as a typed
    // BridgeError on the renderer side, not as a generic Error with the
    // code lost in serialization.
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);

    const renderer = hub.createRenderer();
    renderer.ipcRenderer.send(IPC.register, RAW_PROXY);
    // Skip the proxy and call ipc.invoke directly with a bogus method name.
    // The envelope shape was already verified in C2; here we focus on the
    // class identity by reconstructing manually — same code path the proxy
    // uses internally.
    const envelope = await invokeRaw(renderer.ipcRenderer, {
      method: "kill-server",
      args: [],
    });

    if (envelope.status !== "bridge-error") throw new Error("expected error");
    const reconstructed = BridgeError.fromPayload(envelope.error);
    expect(reconstructed).toBeInstanceOf(BridgeError);
    expect(reconstructed.code).toBe("BRIDGE_UNKNOWN_METHOD");
  });

  it("the BridgeError class is the SAME class as the websocket connector exposes", async () => {
    // [LAW:one-source-of-truth] Both transports import BridgeError from
    // `src/connectors/errors.ts`. A constructor-identity check would trip
    // immediately if a future refactor reintroduced a parallel
    // declaration on either side.
    const wsModule = await import("../../src/connectors/websocket/protocol.js");
    expect(wsModule.BridgeError).toBe(BridgeError);
  });
});

describe("Electron IPC bridge — cross-session layout coverage", () => {
  it("delivers decoded events only to renderers that enabled them, and the relay's raw frames to none", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const enable = vi
      .spyOn(client, "enableCrossSessionLayoutChange")
      .mockResolvedValue(undefined);
    const disable = vi
      .spyOn(client, "disableCrossSessionLayoutChange")
      .mockResolvedValue(undefined);
    createMainBridge(client, hub.ipcMain);

    const on = createRendererBridge(hub.createRenderer().ipcRenderer);
    const off = createRendererBridge(hub.createRenderer().ipcRenderer);
    await expect(on.enableCrossSessionLayoutChange()).resolves.toBeUndefined();
    expect(enable).toHaveBeenCalledTimes(1);

    const seenOn: unknown[] = [];
    const seenOff: unknown[] = [];
    const rawOn: unknown[] = [];
    const rawOff: unknown[] = [];
    on.on("cross-session-layout-change", (ev) => seenOn.push(ev));
    off.on("cross-session-layout-change", (ev) => seenOff.push(ev));
    on.on("subscription-changed", (ev) => rawOn.push(ev));
    off.on("subscription-changed", (ev) => rawOff.push(ev));

    t.feed(
      "%subscription-changed ttcmjs-cross-session-layout $1 @0 0 %0 : 1:@7,\n",
    );
    const change = {
      type: "cross-session-layout-change",
      sessionId: 1,
      windowId: 7,
      windowLayout: "b25d,80x24,0,0,0",
      windowVisibleLayout: "b25d,80x24,0,0,0",
      windowFlags: "*",
    } as const;
    (client as unknown as { emitter: { emit(m: unknown): void } }).emitter.emit(
      change,
    );
    await hub.settled();

    expect(seenOn).toEqual([change]);
    expect(seenOff).toEqual([]);
    expect(rawOn).toEqual([]);
    expect(rawOff).toEqual([]);

    await expect(on.disableCrossSessionLayoutChange()).resolves.toBeUndefined();
    expect(disable).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 444.mvr — a renderer's peer lives one page. A reload or navigation keeps the
// WebContents but ends the page; the page's sizes, subscriptions and byte
// forwarder go with it, and messages the ended page still had in flight are
// refused.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — a peer lives one page (444.mvr)", () => {
  const INTO_SIZING = refreshClientClearFlags(["ignore-size"]);
  const OUT_OF_SIZING = refreshClientSetFlags(["ignore-size"]);

  // tmux answers every command with an empty success, as it is sent.
  function rig() {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const transport: TmuxTransport = {
      ...t.transport,
      send(cmd) {
        const result = t.transport.send(cmd);
        queueMicrotask(() => t.answer());
        return result;
      },
    };
    const client = new TmuxClient(transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);
    return { hub, t, r: hub.createRenderer() };
  }

  it("a reload withdraws the old page's window size; the new page declares through a fresh claim", async () => {
    const { t, r } = rig();
    await createRendererBridge(r.ipcRenderer).setWindowSize(3, 100, 30);
    t.sent.length = 0;

    await r.navigate();
    await vi.waitFor(() =>
      expect(t.commands()).toEqual([
        OUT_OF_SIZING,
        refreshClientClearWindowSize(3),
      ]),
    );

    t.sent.length = 0;
    await createRendererBridge(r.ipcRenderer).setWindowSize(3, 90, 20);
    // Back into window sizing: no claim of the old page is left.
    expect(t.commands()).toEqual([
      INTO_SIZING,
      refreshClientWindowSize(3, 90, 20),
    ]);
  });

  it("a reload releases the old page's subscriptions and byte forwarder", async () => {
    const { hub, t, r } = rig();
    await createRendererBridge(r.ipcRenderer).subscribeRaw(
      "focus",
      "",
      "#{pane_id}",
    );

    await r.navigate();
    expect(t.commands()).toContain(refreshClientUnsubscribe("focus"));

    // The new page has not registered: nothing is forwarded to it.
    const received: unknown[] = [];
    r.ipcRenderer.on(IPC.event, (_e, msg) => received.push(msg));
    t.feed("%output %1 hi\n");
    t.feed("%window-add @2\n");
    await hub.settled();
    expect(received).toEqual([]);
  });

  it("a message the old page sends after a navigation that swapped frame hosts is refused", async () => {
    const { hub, t, r } = rig();
    const old = r.ipcRenderer;
    createRendererBridge(old);
    await hub.settled();

    await r.navigate({ swapFrame: true });
    t.sent.length = 0;
    void invokeRaw(old, {
      method: "setWindowSize",
      args: [3, 100, 30],
    });
    await hub.settled();
    expect(r.unheardReplies).toMatchObject([
      {
        via: "invoke",
        result: { status: "bridge-error", error: { code: "BRIDGE_ABORTED" } },
      },
    ]);
    expect(t.sent).toEqual([]);
    // No peer was minted for the WebContents.
    expect(r.pageListenerCount()).toBe(0);

    // The old page's unregister leaves the new page's peer.
    const proxy = createRendererBridge(r.ipcRenderer);
    await proxy.setWindowSize(3, 90, 20);
    const windows: number[] = [];
    proxy.on("window-add", (ev) => windows.push(ev.windowId));
    t.sent.length = 0;
    old.send(IPC.unregister, RAW_PROXY);
    await hub.settled();
    t.feed("%window-add @2\n");
    await hub.settled();
    expect(t.sent).toEqual([]);
    expect(windows).toEqual([2]);
  });

  it("an invoke in flight when the page ends answers BRIDGE_ABORTED", async () => {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);
    const r = hub.createRenderer();
    r.ipcRenderer.send(IPC.register, RAW_PROXY);

    void invokeRaw(r.ipcRenderer, {
      method: "execute",
      args: ["list-windows"],
    });
    await r.navigate();
    t.answer();
    await hub.settled();
    expect(r.unheardReplies).toMatchObject([
      {
        via: "invoke",
        result: { status: "bridge-error", error: { code: "BRIDGE_ABORTED" } },
      },
    ]);
  });

  it("a renderer crash withdraws its page's window size", async () => {
    const { t, r } = rig();
    await createRendererBridge(r.ipcRenderer).setWindowSize(3, 100, 30);
    t.sent.length = 0;

    r.crash();
    await vi.waitFor(() =>
      expect(t.commands()).toEqual([
        OUT_OF_SIZING,
        refreshClientClearWindowSize(3),
      ]),
    );
  });

  it("a reload that fails into an error page withdraws the old page's window size", async () => {
    const { t, r } = rig();
    await createRendererBridge(r.ipcRenderer).setWindowSize(3, 100, 30);
    t.sent.length = 0;

    r.failLoad({ commitErrorPage: true });
    await vi.waitFor(() =>
      expect(t.commands()).toEqual([
        OUT_OF_SIZING,
        refreshClientClearWindowSize(3),
      ]),
    );
  });

  it("an invoke a crashed renderer had queued answers BRIDGE_ABORTED", async () => {
    const { hub, t, r } = rig();
    const dead = r.ipcRenderer;
    await createRendererBridge(dead).setWindowSize(3, 100, 30);

    r.crash();
    t.sent.length = 0;
    void invokeRaw(dead, {
      method: "setWindowSize",
      args: [3, 90, 20],
    });
    await hub.settled();
    expect(r.unheardReplies).toMatchObject([
      {
        via: "invoke",
        result: { status: "bridge-error", error: { code: "BRIDGE_ABORTED" } },
      },
    ]);
    expect(t.commands()).not.toContain(refreshClientWindowSize(3, 90, 20));
  });
});

// ---------------------------------------------------------------------------
// A reply follows the events main sent before it (lkg.350). The hub returns
// an invoke ahead of main's sends, as real Electron can.
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — a reply follows the events before it", () => {
  function rig() {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain);
    return { hub, t, r: hub.createRenderer() };
  }

  it("a command's begin reaches the proxy before its reply settles", async () => {
    const { hub, t, r } = rig();
    const proxy = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    const order: string[] = [];
    proxy.on("begin", () => order.push("begin"));

    const reply = proxy.execute("list-windows").then(() => {
      order.push("reply");
    });
    await hub.settled();
    t.answer();
    await reply;
    expect(order).toEqual(["begin", "reply"]);
  });

  it("two proxies on one page each settle only their own replies", async () => {
    const { hub, t, r } = rig();
    const a = createRendererBridge(r.ipcRenderer);
    const b = createRendererBridge(r.ipcRenderer);
    await hub.settled();

    const ra = a.execute("display-message -p a");
    const rb = b.execute("display-message -p b");
    await hub.settled();
    t.answer(["a"]);
    t.answer(["b"]);
    expect((await ra).output).toEqual(["a"]);
    expect((await rb).output).toEqual(["b"]);
  });

  it("close settles a call in flight as a gone connection, and a later call too", async () => {
    const { hub, r } = rig();
    const proxy = createRendererBridge(r.ipcRenderer);
    await hub.settled();

    const inFlight = proxy.execute("list-windows").catch((e: unknown) => e);
    proxy.close();
    const later = proxy.execute("list-windows").catch((e: unknown) => e);
    expect(isConnectionGone(await inFlight)).toBe(true);
    expect(isConnectionGone(await later)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Proxies on one page — each is its own peer (lkg.01g)
// ---------------------------------------------------------------------------

describe("Electron IPC bridge — each proxy on a page is its own peer", () => {
  // tmux answers every command with an empty success, as it is sent.
  function rig(options: MainBridgeOptions = {}) {
    const hub = createIpcHub();
    const t = createFakeTransport();
    const transport: TmuxTransport = {
      ...t.transport,
      send(cmd) {
        const result = t.transport.send(cmd);
        // A pane capture's line prints its state line last, as tmux does.
        const output = cmd.includes("display-message -p -t '%")
          ? [seedCaptureFooter()]
          : [];
        queueMicrotask(() => t.answer(output));
        return result;
      },
    };
    const client = new TmuxClient(transport);
    t.feed(STARTUP_GREETING);
    createMainBridge(client, hub.ipcMain, options);
    return { hub, t, r: hub.createRenderer() };
  }

  it("closing one proxy leaves the other hearing events, settling calls and seeding", async () => {
    const { hub, t, r } = rig();
    const a = createRendererBridge(r.ipcRenderer);
    const b = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    const windows: number[] = [];
    b.on("window-add", (ev) => windows.push(ev.windowId));

    const inFlight = b.execute("list-windows");
    a.close();
    await expect(inFlight).resolves.toMatchObject({ success: true });
    await hub.settled();
    t.feed("%window-add @2\n");
    await hub.settled();
    expect(windows).toEqual([2]);

    const stream = new PaneStream({ client: b, paneId: 1, historyLines: 0 });
    const seeds: Uint8Array[] = [];
    stream.attach({
      seed: (captured) => seeds.push(captured),
      write: () => undefined,
      resize: () => undefined,
      isVisible: () => true,
    });
    await vi.waitFor(() => expect(stream.state).toBe("live"));
    expect(seeds).toHaveLength(1);
    expect(stream.lastError).toBeNull();
    stream.dispose();
  });

  it("one proxy's unsubscribe leaves a subscription the other also holds", async () => {
    const { hub, t, r } = rig();
    const a = createRendererBridge(r.ipcRenderer);
    const b = createRendererBridge(r.ipcRenderer);
    await subscribeRaw(a, "focus", "", "#{pane_id}");
    await b.subscribeRaw("focus", "", "#{pane_id}");

    const seen: string[] = [];
    b.on("subscription-changed", (event) => seen.push(event.value));
    await unsubscribe(a, "focus");
    t.feed("%subscription-changed focus $1 @0 0 %0 : %7\n");
    await hub.settled();
    expect(seen).toEqual(["%7"]);
    await hub.settled();
    expect(t.commands()).not.toContain(refreshClientUnsubscribe("focus"));

    b.close();
    await vi.waitFor(() =>
      expect(t.commands()).toContain(refreshClientUnsubscribe("focus")),
    );
  });

  it("closing a proxy releases its size claim while the page's other proxy lives", async () => {
    const { hub, t, r } = rig();
    const a = createRendererBridge(r.ipcRenderer);
    const b = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    await a.setWindowSize(3, 90, 20);
    t.sent.length = 0;

    a.close();
    await vi.waitFor(() =>
      expect(t.commands()).toContain(refreshClientClearWindowSize(3)),
    );
    expect(b.connectionState.status).toBe("ready");
  });

  it("restores a surviving terminal's size when another claim on the same proxy releases", async () => {
    const { hub, t, r } = rig();
    const proxy = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    const first = proxy.claimSize();
    const second = proxy.claimSize();

    await first.setTerminalSize(3, 90, 20);
    await second.setTerminalSize(3, 100, 30);
    expect(t.commands()).toContain(refreshClientWindowSize(3, 100, 30));
    t.sent.length = 0;

    await second.release();
    expect(t.commands()).toContain(refreshClientWindowSize(3, 90, 20));
    expect(t.commands()).not.toContain(refreshClientClearWindowSize(3));
    await first.release();
    expect(t.commands()).toContain(refreshClientClearWindowSize(3));
  });

  it("a proxy joining the page tells the proxies already there nothing", async () => {
    const { hub, r } = rig();
    const a = createRendererBridge(r.ipcRenderer);
    await hub.settled();
    const heard: string[] = [];
    a.on("connection-state", (ev) => heard.push(ev.state.status));

    createRendererBridge(r.ipcRenderer);
    await hub.settled();
    expect(heard).toEqual([]);
  });

  it("each proxy is billed the bytes it receives: a fast one's acks do not resume a pane a slow one holds", async () => {
    const { hub, t, r } = rig({
      outputHighWatermark: 100,
      outputLowWatermark: 25,
    });
    // `fast` acks every byte; `slow` never reaches its ack batch.
    createRendererBridge(r.ipcRenderer, { ackBatchBytes: 1 });
    createRendererBridge(r.ipcRenderer, { ackBatchBytes: 1 << 20 });
    await hub.settled();

    t.feed(`%output %4 ${"x".repeat(60)}\n`);
    t.feed(`%output %4 ${"x".repeat(60)}\n`);
    await hub.settled();
    expect(t.commands().filter((c) => c.includes("%4:pause"))).toHaveLength(1);
    expect(t.commands().filter((c) => c.includes("%4:continue"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Renderer → main arguments — compile-time contract (checked by typecheck)
// ---------------------------------------------------------------------------

describe("IpcRendererLike", () => {
  it("takes each channel's own arguments, and invoke resolves to where the reply went", () => {
    // The @ts-expect-error lines are the assertions; `pnpm run typecheck`
    // fails if any of them compiles.
    const calls = (ipc: IpcRendererLike) => [
      () => ipc.send(IPC.register, 1),
      () => ipc.send(IPC.ack, 1, { paneId: 1, bytes: 1 }),
      // @ts-expect-error an ack carries its AckMessage
      () => ipc.send(IPC.ack, 1),
      // @ts-expect-error a send names the proxy sending
      () => ipc.send(IPC.register),
      // @ts-expect-error register carries only the proxy
      () => ipc.send(IPC.register, 1, { paneId: 1, bytes: 1 }),
      // @ts-expect-error a renderer sends main nothing on IPC.event
      () => ipc.send(IPC.event),
      // @ts-expect-error invoke is the one channel a renderer invokes on
      () => ipc.invoke(IPC.ack, { paneId: 1, bytes: 1 }),
      // @ts-expect-error an invoke names the id its reply carries
      () => ipc.invoke(IPC.invoke, { method: "listWindows", args: [] }),
      async (): Promise<InvokeReturn["via"]> =>
        (
          await ipc.invoke(IPC.invoke, {
            proxy: 1,
            id: 1,
            request: { method: "listWindows", args: [] },
          })
        ).via,
    ];
    expect(calls).toBeTypeOf("function");
  });
});

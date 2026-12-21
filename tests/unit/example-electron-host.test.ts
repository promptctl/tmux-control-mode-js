// tests/unit/example-electron-host.test.ts
//
// The Electron demo's main process, without Electron: its one tmux connection
// over mock tmux servers, the `demo:*` invoke handlers the page reaches, and
// the socket policy over a fake socket directory. Bridges, firehoses and the
// page are fakes that write to one log, so the order of what the host does
// across them is what the tests read.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockTmuxServer } from "../../src/mock/index.js";
// The demo resolves the package to dist/, so its clients come from there too.
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { ManualClock } from "../../src/chaos/index.js";
import * as control from "../../examples/web-multiplexer/server/control-client.js";
import { STARTUP_DEADLINE_MS } from "../../examples/web-multiplexer/server/control-client.js";
import type { CompleteChat } from "../../examples/web-multiplexer/server/copilot.js";
import type { FirehoseSink } from "../../examples/web-multiplexer/server/pane-firehose.js";
import {
  DemoHost,
  invokeHandlers,
  parseSocketName,
  type InvokeHandlers,
} from "../../examples/web-multiplexer/electron/demo-host.js";
import { demoAttachArgs } from "../../examples/web-multiplexer/server/tmux-target.js";
import type { HostConnection } from "../../examples/web-multiplexer/shared/demo-ipc-channels.js";
import { createIpcHub, type FakeRenderer } from "./_helpers/ipc-hub.js";

interface Attach {
  readonly socket: string;
  readonly server: MockTmuxServer;
  readonly client: TmuxClient;
}

/** The host's invoke handlers, as the document `page` shows now calls them. */
type Asked = {
  readonly [K in keyof InvokeHandlers]: (
    ...args: unknown[]
  ) => ReturnType<InvokeHandlers[K]>;
};

function askedBy(handlers: InvokeHandlers, page: FakeRenderer): Asked {
  return {
    listSockets: (...args) => handlers.listSockets(page.event, ...args),
    hostConnection: (...args) => handlers.hostConnection(page.event, ...args),
    switchSocket: (...args) => handlers.switchSocket(page.event, ...args),
    startFirehose: (...args) => handlers.startFirehose(page.event, ...args),
    stopFirehose: (...args) => handlers.stopFirehose(page.event, ...args),
    copilotSuggest: (...args) => handlers.copilotSuggest(page.event, ...args),
  };
}

interface HostRig {
  readonly host: DemoHost;
  /** The window's page, which asks through `handlers`; the test ends it. */
  readonly page: FakeRenderer;
  /** The host's own handlers, which take the IPC event. */
  readonly invoke: InvokeHandlers;
  readonly handlers: Asked;
  /** What the host did to bridges, firehoses and the page, in order. */
  readonly log: string[];
  /** Each connection the host pushed to the page, in order. */
  readonly pushed: HostConnection[];
  readonly attaches: Attach[];
  readonly sinks: FirehoseSink[];
  readonly clock: ManualClock;
}

const noLlm: CompleteChat = () =>
  Promise.reject(new Error("this test asks no LLM"));

/** A host attaching to the configured socket over a fake transport. */
function hostRig(
  opts: { isAlive?: (socket: string) => boolean; complete?: CompleteChat } = {},
): HostRig {
  const log: string[] = [];
  const pushed: HostConnection[] = [];
  const attaches: Attach[] = [];
  const sinks: FirehoseSink[] = [];
  const clock = new ManualClock();
  const socketOf = (client: TmuxClient): string => {
    const found = attaches.find((a) => a.client === client);
    if (found === undefined) throw new Error("a client the rig never made");
    return found.socket;
  };
  const host = new DemoHost({
    socketNames: () => ["default", "a", "b", "c"],
    isAlive: opts.isAlive ?? (() => true),
    attach: (socket) => {
      const server = new MockTmuxServer();
      const client = new TmuxClient(server);
      attaches.push({ socket, server, client });
      return client;
    },
    installBridge: (client) => {
      const socket = socketOf(client);
      log.push(`install ${socket}`);
      return { dispose: () => log.push(`dispose ${socket}`) };
    },
    startFirehose: (_execute, sink) => {
      sinks.push(sink);
      return {
        start: () => {
          log.push("firehose start");
          return Promise.resolve();
        },
        stop: () => log.push("firehose stop"),
      };
    },
    page: {
      firehoseBytes: (paneId, data) =>
        log.push(`bytes %${paneId} ${new TextDecoder().decode(data)}`),
      firehoseEnded: (reason) => log.push(`ended: ${reason}`),
      hostConnection: (connection) => pushed.push(connection),
    },
    complete: opts.complete ?? noLlm,
    clock,
  });
  const page = createIpcHub().createRenderer();
  const invoke = invokeHandlers(host);
  return {
    host,
    page,
    invoke,
    handlers: askedBy(invoke, page),
    log,
    pushed,
    attaches,
    sinks,
    clock,
  };
}

function attach(r: HostRig, n: number): Attach {
  const found = r.attaches[n];
  if (found === undefined) throw new Error(`no attach #${n}`);
  return found;
}

/** tmux ends the connection, as it does: `%exit` with its reason, then close. */
function exit(server: MockTmuxServer, reason: string): void {
  server.emit({ type: "exit", reason });
  server.close();
}

/** A host connected to socket `a`. */
async function connectedRig(
  opts: Parameters<typeof hostRig>[0] = {},
): Promise<HostRig> {
  const r = hostRig(opts);
  attach(r, 0).server.start();
  await r.host.started;
  return r;
}

let error: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv("TMUX_DEMO_SOCKET", "a");
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  error.mockRestore();
  warn.mockRestore();
});

describe("DemoHost: the first attach", () => {
  it("attaches to the user's default server even from inside another tmux", async () => {
    vi.stubEnv("TMUX_DEMO_SOCKET", undefined);
    vi.stubEnv("TMUX", "/tmp/tmux-501/other,123,0");
    const r = await connectedRig();
    expect(attach(r, 0).socket).toBe("default");
    expect(demoAttachArgs()).toEqual([
      "-N",
      "-L",
      "default",
      "attach-session",
      "-E",
    ]);
    expect(await r.handlers.hostConnection()).toEqual({
      kind: "connected",
      socket: "default",
    });
  });

  it("honors an explicitly supplied socket", async () => {
    const r = await connectedRig();
    expect(attach(r, 0).socket).toBe("a");
    expect(await r.handlers.hostConnection()).toEqual({
      kind: "connected",
      socket: "a",
    });
    expect(r.log).toEqual(["install a"]);
  });

  it("reads as connecting until tmux answers its startup", () => {
    const r = hostRig();
    expect(r.host.view()).toEqual({ kind: "connecting", socket: "a" });
  });

  it("refuses an exit between a successful attach and installing the bridge", async () => {
    // [LAW:verifiable-goals] Resolve the handoff before the exit without
    // depending on how many awaits the real handshake needs.
    const ready = vi
      .spyOn(control, "whenReady")
      .mockImplementationOnce((client) => Promise.resolve(client));
    const r = hostRig();
    ready.mockRestore();
    const { server } = attach(r, 0);
    server.start();
    server.emit({ type: "exit", reason: "detached" });
    await r.host.started;
    expect(r.host.view()).toMatchObject({
      kind: "disconnected",
      reason: expect.stringContaining("detached"),
    });
    expect(r.log).toEqual([]);
  });

  it("fails visibly, keeps answering the page, and a switch then connects", async () => {
    const r = hostRig();
    exit(attach(r, 0).server, "can't find session: main");
    await r.host.started;

    expect(await r.handlers.hostConnection()).toEqual({
      kind: "disconnected",
      socket: "a",
      reason: "tmux did not attach: can't find session: main",
    });
    expect(error).toHaveBeenCalledOnce();
    expect(r.log).toEqual([]);
    // The socket it failed on is still one the picker offers.
    expect(await r.handlers.listSockets()).toEqual(["default", "a", "b", "c"]);
    await expect(r.handlers.startFirehose()).rejects.toThrow(
      "can't find session: main",
    );

    const switched = r.handlers.switchSocket("b");
    attach(r, 1).server.start();
    await switched;
    expect(r.host.view()).toEqual({ kind: "connected", socket: "b" });
    expect(r.log).toEqual(["install b"]);
  });

  it("fails, rather than serve a dead client, when tmux ends it as it attaches", async () => {
    const r = hostRig();
    const { server } = attach(r, 0);
    server.start();
    exit(server, "can't find session: main");
    await r.host.started;

    expect(r.host.view()).toEqual({
      kind: "disconnected",
      socket: "a",
      reason: "tmux did not attach: can't find session: main",
    });
    expect(r.log).toEqual([]);
  });

  it("stays disconnected when default is missing, even with other live servers", async () => {
    vi.stubEnv("TMUX_DEMO_SOCKET", undefined);
    const r = hostRig({ isAlive: (socket) => socket !== "default" });
    exit(attach(r, 0).server, "no server running");
    await r.host.started;
    expect(r.host.view()).toEqual({
      kind: "disconnected",
      socket: "default",
      reason: "tmux did not attach: no server running",
    });
    expect(await r.handlers.listSockets()).toEqual(["a", "b", "c"]);
    expect(r.attaches).toHaveLength(1);
  });

  it("fails at the startup deadline when tmux never answers", async () => {
    const r = hostRig();
    r.clock.advance(STARTUP_DEADLINE_MS);
    await r.host.started;
    expect(r.host.view()).toMatchObject({
      kind: "disconnected",
      reason: expect.stringContaining(`within ${STARTUP_DEADLINE_MS / 1000}s`),
    });
    expect(attach(r, 0).client.connectionState.status).toBe("closed");
  });
});

describe("DemoHost.switchTo", () => {
  it("fails visibly when the new client ends, and a later switch connects", async () => {
    const r = await connectedRig();

    const failing = r.host.switchTo("b");
    exit(attach(r, 1).server, "server exited unexpectedly");
    await expect(failing).rejects.toThrow("server exited unexpectedly");
    expect(r.host.view()).toEqual({
      kind: "disconnected",
      socket: "b",
      reason: expect.stringContaining("server exited unexpectedly"),
    });
    expect(r.log).toEqual(["install a", "dispose a"]);
    expect(attach(r, 0).client.connectionState.status).toBe("closed");

    const next = r.host.switchTo("c");
    attach(r, 2).server.start();
    await next;
    expect(r.host.view()).toEqual({ kind: "connected", socket: "c" });
    expect(r.log).toEqual(["install a", "dispose a", "install c"]);
  });

  it("attaches only to the selected live server and lets tmux choose the session", async () => {
    const r = await connectedRig();
    const switched = r.host.switchTo("b");
    attach(r, 1).server.start();
    await switched;
    expect(attach(r, 1).socket).toBe("b");
    expect(demoAttachArgs(attach(r, 1).socket)).toEqual([
      "-N",
      "-L",
      "b",
      "attach-session",
      "-E",
    ]);
  });

  it("refuses a socket with no live server, and leaves the connection be", async () => {
    const r = await connectedRig({
      isAlive: (socket) => socket !== "gone",
    });
    await expect(r.host.switchTo("gone")).rejects.toThrow(
      'tmux server on socket "gone" is not alive',
    );
    expect(r.host.view()).toEqual({ kind: "connected", socket: "a" });
    expect(r.log).toEqual(["install a"]);
  });

  it("refuses while an attach is in flight", async () => {
    const r = hostRig();
    await expect(r.host.switchTo("b")).rejects.toThrow(
      'still connecting to socket "a"',
    );
    expect(r.attaches).toHaveLength(1);
  });

  it("refuses a socket name that is a path, before tmux sees it", async () => {
    const r = await connectedRig();
    // ipcMain.handle answers a handler that throws with a rejected invoke.
    await expect(
      Promise.resolve().then(() => r.handlers.switchSocket("../a")),
    ).rejects.toThrow("socket file name");
    expect(r.attaches).toHaveLength(1);
  });
});

describe("DemoHost: the firehose across a switch", () => {
  it("tells the page its taps ended only once the new client is installed", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    const switched = r.host.switchTo("b");
    // The old taps and bridge are down, and the new client has not answered:
    // the page has heard nothing yet.
    expect(r.log).toEqual([
      "install a",
      "firehose start",
      "firehose stop",
      "dispose a",
    ]);
    attach(r, 1).server.start();
    await switched;
    expect(r.log.slice(4)).toEqual([
      "install b",
      "ended: switched to socket b",
    ]);

    // The page's reopen meets the new client.
    await r.handlers.startFirehose();
    expect(r.log.at(-1)).toBe("firehose start");
  });

  it("tells the page its taps ended once the switch has failed, with why", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    const failing = r.host.switchTo("b");
    expect(r.log.at(-1)).toBe("dispose a");
    exit(attach(r, 1).server, "lost server");
    await expect(failing).rejects.toThrow("lost server");
    expect(r.log.at(-1)).toMatch(/^ended: switch to socket b: .*lost server/);
  });

  it("says nothing to a page that was not tapping", async () => {
    const r = await connectedRig();
    const switched = r.host.switchTo("b");
    attach(r, 1).server.start();
    await switched;
    expect(r.log).toEqual(["install a", "dispose a", "install b"]);
  });

  it("pushes the bytes it taps to the page", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();
    r.sinks[0]?.(3, new TextEncoder().encode("hi"));
    expect(r.log.at(-1)).toBe("bytes %3 hi");
  });

  it("untaps without telling the page, as the page asked", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();
    await r.handlers.stopFirehose();
    expect(r.log.slice(1)).toEqual(["firehose start", "firehose stop"]);
  });
});

describe("DemoHost: the taps and the page that asked", () => {
  it("untaps when the page that asked ends, with nobody to tell", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    await r.page.navigate();

    expect(r.log.slice(1)).toEqual(["firehose start", "firehose stop"]);
    expect(r.host.view()).toEqual({ kind: "connected", socket: "a" });

    await r.handlers.startFirehose();
    expect(r.sinks).toHaveLength(2);
  });

  it("stops watching the page once the page asks to untap", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    await r.handlers.stopFirehose();
    await r.page.navigate();

    expect(r.page.pageListenerCount()).toBe(0);
    expect(r.log.slice(1)).toEqual(["firehose start", "firehose stop"]);
  });

  it("stops watching the page once tmux ends the client", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    exit(attach(r, 0).server, "server exited");

    expect(r.page.pageListenerCount()).toBe(0);
  });

  it("refuses a request from a page that has ended, and taps nothing for it", async () => {
    const r = await connectedRig();
    const ended = r.page.event;
    await r.page.navigate({ swapFrame: true });

    expect(() => r.invoke.startFirehose(ended)).toThrow(
      "demo:firehose-start: the page that sent it has ended",
    );
    expect(r.sinks).toHaveLength(0);
  });
});

describe("DemoHost: tmux ending a connected client", () => {
  it("disconnects visibly, ends the taps, and keeps the bridge until the next switch", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    exit(attach(r, 0).server, "server exited");
    expect(r.host.view()).toEqual({
      kind: "disconnected",
      socket: "a",
      reason: "tmux connection ended: server exited",
    });
    expect(r.log.slice(1)).toEqual([
      "firehose start",
      "firehose stop",
      "ended: tmux connection ended: server exited",
    ]);

    const switched = r.host.switchTo("b");
    attach(r, 1).server.start();
    await switched;
    expect(r.log.slice(4)).toEqual(["dispose a", "install b"]);
  });
});

describe("DemoHost.shutdown", () => {
  it("lets the connection go and refuses a switch after", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();
    r.host.shutdown();
    expect(r.log.slice(2)).toEqual(["firehose stop", "dispose a"]);
    expect(attach(r, 0).client.connectionState.status).toBe("closed");
    expect(r.host.view()).toEqual({
      kind: "disconnected",
      socket: "a",
      reason: "the app is quitting",
    });
    await expect(r.host.switchTo("b")).rejects.toThrow("the app is quitting");
  });

  it("leaves an attach in flight uninstalled", async () => {
    const r = hostRig();
    r.host.shutdown();
    await r.host.started;
    expect(r.log).toEqual([]);
    expect(r.host.view()).toMatchObject({ reason: "the app is quitting" });
  });
});

describe("DemoHost: the page's view of the connection", () => {
  it("pushes each move the page can see, as the host makes it", async () => {
    const r = await connectedRig();
    await r.handlers.startFirehose();

    const switched = r.host.switchTo("b");
    attach(r, 1).server.start();
    await switched;
    exit(attach(r, 1).server, "server exited");
    r.host.shutdown();

    expect(r.pushed).toEqual([
      { kind: "connected", socket: "a" },
      { kind: "connecting", socket: "b" },
      { kind: "connected", socket: "b" },
      {
        kind: "disconnected",
        socket: "b",
        reason: "tmux connection ended: server exited",
      },
      { kind: "disconnected", socket: "b", reason: "the app is quitting" },
    ]);
  });

  it("pushes a failed attach with why", async () => {
    const r = hostRig();
    exit(attach(r, 0).server, "can't find session: main");
    await r.host.started;

    expect(r.pushed).toEqual([
      {
        kind: "disconnected",
        socket: "a",
        reason: "tmux did not attach: can't find session: main",
      },
    ]);
  });
});

describe("DemoHost: the co-pilot relay", () => {
  const request = (text: string): Uint8Array =>
    new TextEncoder().encode(
      JSON.stringify({ messages: [{ role: "user", content: text }] }),
    );

  it("answers a request's bytes with the completion", async () => {
    const complete = vi.fn<CompleteChat>(() => Promise.resolve("ls -la"));
    const r = await connectedRig({ complete });
    expect(await r.handlers.copilotSuggest(request("list files"))).toEqual({
      ok: true,
      content: "ls -la",
    });
    expect(complete.mock.calls[0]?.[0]).toEqual([
      { role: "user", content: "list files" },
    ]);
  });

  it("refuses a payload that is not bytes, naming its type", async () => {
    const complete = vi.fn<CompleteChat>(() => Promise.resolve("ls"));
    const r = await connectedRig({ complete });
    expect(
      await r.handlers.copilotSuggest(JSON.stringify({ messages: [] })),
    ).toEqual({
      ok: false,
      error:
        "malformed copilot request: expected the request's bytes, got string",
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it("answers an LLM failure as a failed reply", async () => {
    const r = await connectedRig();
    expect(await r.handlers.copilotSuggest(request("x"))).toEqual({
      ok: false,
      error: "this test asks no LLM",
    });
  });
});

describe("parseSocketName", () => {
  it.each(["", ".", "..", "a/b", "/tmp/x", 7, null])("refuses %j", (name) => {
    expect(() => parseSocketName(name)).toThrow("socket file name");
  });

  it("takes a file name", () => {
    expect(parseSocketName("work-2")).toBe("work-2");
  });
});

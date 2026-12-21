// tests/unit/example-control-client.test.ts
//
// A tmux client the demo server spawns is handed out once tmux has answered
// its startup, let go if tmux ends it or never answers, and replaced after
// the respawn delay. Clients end here the way `spawnTmux` ends them: after
// they are handed over, with tmux's `%exit` reason, then the transport close.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockTmuxServer } from "../../src/mock/index.js";
// The demo resolves the package to dist/, so its clients come from there too.
import {
  TmuxClient,
  TransportClosedError,
} from "@promptctl/tmux-control-mode-js/protocol";
import {
  DedicatedControlClient,
  STARTUP_DEADLINE_MS,
  whenReady,
} from "../../examples/web-multiplexer/server/control-client.js";
import { ManualClock } from "../../src/chaos/index.js";

interface Rig {
  readonly client: TmuxClient;
  readonly server: MockTmuxServer;
}

function rig(): Rig {
  const server = new MockTmuxServer();
  return { client: new TmuxClient(server), server };
}

/** tmux ends the connection, as it does: `%exit` with its reason, then close. */
function exit(server: MockTmuxServer, reason: string): void {
  server.emit({ type: "exit", reason });
  server.close();
}

/** A client tmux ends before it answers its startup, once it is handed over. */
function refusedClient(reason: string): TmuxClient {
  const { client, server } = rig();
  queueMicrotask(() => exit(server, reason));
  return client;
}

/** A client tmux has started and that has not ended. */
function liveClient(): Rig {
  const r = rig();
  r.server.start();
  return r;
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe("whenReady", () => {
  it("hands over a client once tmux has answered its startup", async () => {
    const { client, server } = rig();
    const ready = whenReady(client, new ManualClock());
    server.start();
    await expect(ready).resolves.toBe(client);
    client.close();
  });

  it("hands over a client that is already ready", async () => {
    const { client } = liveClient();
    await expect(whenReady(client, new ManualClock())).resolves.toBe(client);
    client.close();
  });

  it.each(["before", "during"] as const)(
    "rejects %%exit %s handoff even before transport close",
    async (timing) => {
      const { client, server } = rig();
      const end = () => server.emit({ type: "exit", reason: "detached" });
      if (timing === "before") {
        server.start();
        end();
      }
      const attached = whenReady(client, new ManualClock());
      if (timing === "during") {
        server.start();
        queueMicrotask(end);
      }
      await expect(attached).rejects.toThrow("tmux did not attach: detached");
    },
  );

  it("refuses a mismatched startup guard without waiting for exit", async () => {
    const { client, server } = rig();
    const clock = new ManualClock();
    const attached = whenReady(client, clock);
    server.emit({ type: "begin", timestamp: 1, commandNumber: 1, flags: 0 });
    server.emit({ type: "end", timestamp: 1, commandNumber: 2, flags: 0 });
    await expect(attached).rejects.toThrow("malformed guard terminator");
    expect(clock.pending).toBe(0);
  });

  it("refuses a client tmux ends as it attaches, before the caller resumes, with tmux's reason", async () => {
    const { client, server } = rig();
    const attached = whenReady(client, new ManualClock());
    server.start();
    exit(server, "can't find session: main");
    await expect(attached).rejects.toThrow(
      /^tmux did not attach: can't find session: main$/,
    );
  });

  it.each(["before", "after"] as const)(
    "refuses a failed startup block observed %s whenReady starts without waiting for exit",
    async (timing) => {
      const { client, server } = rig();
      const rejectAttach = () => {
        const guard = { timestamp: 1, commandNumber: 1, flags: 0 } as const;
        server.emit({ type: "begin", ...guard });
        server.emit({ type: "error", ...guard });
      };
      if (timing === "before") rejectAttach();
      const ready = whenReady(client, new ManualClock());
      if (timing === "after") rejectAttach();
      await expect(ready).rejects.toThrow(
        "tmux did not attach: tmux command failed (%error)",
      );
      expect(client.connectionState.status).toBe("closed");
    },
  );

  it("refuses a client tmux ends first, with tmux's reason", async () => {
    await expect(
      whenReady(refusedClient("can't find session: main"), new ManualClock()),
    ).rejects.toThrow(/^tmux did not attach: can't find session: main$/);
  });

  it("refuses a client tmux never answers once the startup deadline passes, closes it, and keeps no timer after", async () => {
    const clock = new ManualClock();
    const { client } = rig();
    const ready = whenReady(client, clock);

    clock.advance(STARTUP_DEADLINE_MS - 1);
    let settled = false;
    void ready.then(
      () => (settled = true),
      () => (settled = true),
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    clock.advance(1);
    await expect(ready).rejects.toThrow(
      `tmux did not attach: tmux did not answer its startup within ${STARTUP_DEADLINE_MS / 1000}s`,
    );
    expect(clock.pending).toBe(0);
    // No caller has to close what whenReady let go.
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
  });

  it("cancels its deadline once the client is ready", async () => {
    const clock = new ManualClock();
    const { client } = liveClient();
    await whenReady(client, clock);
    expect(clock.pending).toBe(0);
    client.close();
  });
});

describe("DedicatedControlClient", () => {
  it("keeps the same malformed startup diagnostic through exit and the respawn delay", async () => {
    const { client, server } = rig();
    const owner = new DedicatedControlClient(
      "[test]",
      vi.fn(),
      () => client,
      new ManualClock(),
    );
    const ready = owner.ready();
    server.emit({ type: "begin", timestamp: 1, commandNumber: 1, flags: 0 });
    server.emit({ type: "end", timestamp: 1, commandNumber: 2, flags: 0 });
    server.emit({ type: "exit" });
    const reason = expect.stringContaining("malformed guard terminator");
    await expect(ready).rejects.toMatchObject({ reason });
    await expect(owner.ready()).rejects.toMatchObject({ reason });
    expect(warn).toHaveBeenCalledExactlyOnceWith(reason);
    owner.close();
  });
  it("lets go of a client tmux ends at startup, once, refuses within the respawn delay, then spawns afresh", async () => {
    const clock = new ManualClock();
    const spawns: TmuxClient[] = [];
    const lost = vi.fn();
    const owner = new DedicatedControlClient(
      "[test]",
      lost,
      () => {
        const client =
          spawns.length === 0
            ? refusedClient("server exited unexpectedly")
            : liveClient().client;
        spawns.push(client);
        return client;
      },
      clock,
    );
    try {
      const first = await owner.ready().catch((err: unknown) => err);
      expect((first as TransportClosedError).reason).toBe(
        "server exited unexpectedly",
      );
      // Startup and `exit` both hear the end; it is recorded once.
      expect(warn.mock.calls).toEqual([
        ["[test] tmux connection ended: server exited unexpectedly"],
      ]);
      expect(lost).toHaveBeenCalledTimes(1);

      // Within the delay, the ended connection answers without a spawn.
      clock.advance(999);
      await expect(owner.ready()).rejects.toMatchObject({
        reason: "server exited unexpectedly",
      });
      expect(spawns).toHaveLength(1);

      clock.advance(1);
      await expect(owner.ready()).resolves.toBe(spawns[1]);
      expect(spawns).toHaveLength(2);
    } finally {
      owner.close();
    }
  });

  it("tells its owner once when tmux ends a live client, and hands out a fresh one after the delay", async () => {
    const clock = new ManualClock();
    const rigs: Rig[] = [];
    const lost = vi.fn();
    const owner = new DedicatedControlClient(
      "[test]",
      lost,
      () => {
        const r = liveClient();
        rigs.push(r);
        return r.client;
      },
      clock,
    );
    try {
      const first = await owner.ready();
      exit(rigs[0].server, "detached");
      expect(lost).toHaveBeenCalledTimes(1);
      expect(owner.isLive(first)).toBe(false);
      await expect(owner.ready()).rejects.toBeInstanceOf(TransportClosedError);

      clock.advance(1000);
      const second = await owner.ready();
      expect(second).not.toBe(first);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      owner.close();
    }
  });

  it("closes a client whose startup passed the deadline", async () => {
    const clock = new ManualClock();
    const { client } = rig();
    const owner = new DedicatedControlClient(
      "[test]",
      () => undefined,
      () => client,
      clock,
    );
    const ready = owner.ready();
    clock.advance(STARTUP_DEADLINE_MS);
    await expect(ready).rejects.toBeInstanceOf(TransportClosedError);
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
    owner.close();
  });

  it("rejects, never throws, when the spawn itself throws", async () => {
    const owner = new DedicatedControlClient(
      "[test]",
      () => undefined,
      () => {
        throw new Error("spawn tmux ENOENT");
      },
      new ManualClock(),
    );
    const ready = owner.ready();
    await expect(ready).rejects.toBeInstanceOf(TransportClosedError);
    expect(warn.mock.calls).toEqual([
      ["[test] tmux did not start: spawn tmux ENOENT"],
    ]);
    owner.close();
  });

  it("once closed, closes its live client and refuses every later ready()", async () => {
    const { client } = liveClient();
    const owner = new DedicatedControlClient(
      "[test]",
      () => undefined,
      () => client,
      new ManualClock(),
    );
    await owner.ready();
    owner.close();
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
    await expect(owner.ready()).rejects.toMatchObject({
      reason: "the demo server closed it",
    });
    // Its own close is no ending to report.
    expect(warn).not.toHaveBeenCalled();
  });
});

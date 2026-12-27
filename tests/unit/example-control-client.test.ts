// tests/unit/example-control-client.test.ts
//
// A tmux client the demo server spawns is handed out once tmux has answered
// its startup, let go if tmux ends it, and replaced after the respawn delay.
// Clients end here the way `spawnTmux` ends them, with tmux's `%exit` reason
// followed by the transport close.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockTmuxServer } from "../../src/mock/index.js";
// The demo resolves the package to dist/, so its clients come from there too.
import {
  TmuxClient,
  TransportClosedError,
} from "@promptctl/tmux-control-mode-js/protocol";
import {
  DedicatedControlClient,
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
  vi.useRealTimers();
});

describe("whenReady", () => {
  it("hands over a client once tmux has answered its startup", async () => {
    const { client, server } = rig();
    const ready = whenReady(client);
    server.start();
    await expect(ready).resolves.toBe(client);
    client.close();
  });

  it("hands over a client that is already ready", async () => {
    const { client } = liveClient();
    await expect(whenReady(client)).resolves.toBe(client);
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
      const attached = whenReady(client);
      if (timing === "during") {
        server.start();
        queueMicrotask(end);
      }
      await expect(attached).rejects.toThrow("tmux did not attach: detached");
    },
  );

  it("refuses a client tmux ends as it attaches, before the caller resumes, with tmux's reason", async () => {
    const { client, server } = rig();
    const attached = whenReady(client);
    server.start();
    exit(server, "can't find session: main");
    await expect(attached).rejects.toThrow(
      /^tmux did not attach: can't find session: main$/,
    );
  });

  it("refuses a client tmux ends first, with tmux's reason", async () => {
    await expect(
      whenReady(refusedClient("can't find session: main")),
    ).rejects.toThrow(/^tmux did not attach: can't find session: main$/);
  });
});

describe("DedicatedControlClient", () => {
  it("reports a refusal delivered during spawn once and retains it through the respawn delay", async () => {
    vi.useFakeTimers();
    const reason = "can't find session: workshop";
    const server = new MockTmuxServer();
    // [LAW:no-ambient-temporal-coupling] Replay the refusal before the
    // owner can subscribe to the client's exit.
    server.onData = (receive) =>
      receive(`%begin 1 1 0\n${reason}\n%error 1 1 0\n%exit\n`);
    const lost = vi.fn();
    const owner = new DedicatedControlClient(
      "[test]",
      lost,
      () => new TmuxClient(server),
    );

    const first = owner.ready();
    expect(vi.getTimerCount()).toBe(0);
    await expect(first).rejects.toMatchObject({ reason });
    await expect(owner.ready()).rejects.toMatchObject({ reason });
    expect(lost).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `[test] tmux connection ended: ${reason}`,
    );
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

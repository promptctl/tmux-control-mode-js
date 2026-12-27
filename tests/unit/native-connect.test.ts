import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, TmuxStartupTimeoutError } from "../../src/index.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import * as launcher from "../../src/transport/spawn.js";

describe("native attach", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("times out a silent server and releases the transport without a caller signal", async () => {
    vi.useFakeTimers();
    const server = new MockTmuxServer();
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const closed = vi.fn();
    server.onClose(closed);

    const pending = connect();
    vi.advanceTimersByTime(TmuxStartupTimeoutError.timeoutMs);
    await expect(pending).rejects.toBeInstanceOf(TmuxStartupTimeoutError);
    expect(closed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not launch a process for an already canceled request", async () => {
    const launch = vi.spyOn(launcher, "spawnTmuxIn").mockImplementation(() => {
      throw new Error("unexpected launch");
    });
    const reason = new Error("picker dismissed");
    await expect(connect({ signal: AbortSignal.abort(reason) })).rejects.toBe(
      reason,
    );
    expect(launch).not.toHaveBeenCalled();
  });

  it("releases the pending connection even if a reply follows cancellation", async () => {
    const server = new MockTmuxServer();
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const closed = vi.fn();
    server.onClose(closed);
    const controller = new AbortController();
    const pending = connect({ signal: controller.signal });

    // [LAW:no-ambient-temporal-coupling] Both events happen before the
    // caller gets a turn. A late greeting cannot hand off a canceled client.
    const reason = new Error("switched projects");
    controller.abort(reason);
    server.start();
    await expect(pending).rejects.toBe(reason);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("leaves a connected client under the caller's control", async () => {
    const server = new MockTmuxServer();
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const controller = new AbortController();
    const pending = connect({ signal: controller.signal });
    server.start();
    const client = await pending;
    try {
      controller.abort();
      await expect(client.exec("list-sessions")).resolves.toEqual([]);
    } finally {
      client.close();
    }
  });
});

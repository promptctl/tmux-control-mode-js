import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  connect,
  PaneLaunchError,
  TmuxReplyFormatError,
  TmuxStartupTimeoutError,
} from "../../src/index.js";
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

  it("keeps tmux's disconnect reason on operations saved before the exit", async () => {
    const server = new MockTmuxServer({
      respond(command) {
        if (command.startsWith("list-panes"))
          return {
            kind: "ok",
            output: ["\t$0\t@0\t0\t%0\t/work\tnode\t0\t34\t\t\t"],
          };
      },
    });
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const pending = connect();
    server.start();
    const client = await pending;
    try {
      const [pane] = await client.panes();
      server.emit({ type: "exit", reason: "session destroyed" });
      const ended = {
        name: "TransportClosedError",
        reason: "session destroyed",
      };
      await expect(client.panes()).rejects.toMatchObject(ended);
      await expect(pane.waitForPaneExit()).rejects.toMatchObject(ended);
      await expect(pane.readText()).rejects.toMatchObject(ended);
      await expect(pane.sendOnly("answer")).rejects.toMatchObject(ended);
      await expect(
        pane.launch({ directory: "/", command: ["true"] }),
      ).rejects.toMatchObject(ended);
    } finally {
      client.close();
    }
  });

  it("distinguishes running, empty and dead panes even before an exit is available", async () => {
    const server = new MockTmuxServer({
      respond(command) {
        if (command.startsWith("list-panes"))
          return {
            kind: "ok",
            output: [
              "\t$0\t@0\t0\t%0\t/work\t\t0\t34\t\t\t",
              "\t$0\t@0\t0\t%1\t\t\t0\t0\t\t\t",
              "\t$0\t@0\t0\t%2\t\t\t1\t65\t\t\t",
              "\t$0\t@0\t0\t%3\t\t\t1\t66\t0\t\t",
            ].map((row) => row + "\t0\t"),
          };
      },
    });
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const pending = connect();
    server.start();
    const client = await pending;
    try {
      const results = await client.panes(undefined, { empty: "", zero: "0" });
      expect(results.map(({ process, exit }) => [process, exit])).toEqual([
        [{ state: "running", pid: 34 }, undefined],
        [{ state: "empty" }, undefined],
        [{ state: "dead" }, undefined],
        [{ state: "dead" }, { kind: "status", status: 0 }],
      ]);
      expect(results[0].pane_current_path).toBe("/work");
      expect(results[0].pane_current_command).toBe("");
      expect(results[1].pane_current_path).toBeUndefined();
      expect(results[1].pane_current_command).toBe("");
      expectTypeOf(results[0].fields).toEqualTypeOf<{
        readonly empty: string;
        readonly zero: string;
      }>();
      expect(results[0].fields).toEqual({ empty: "", zero: "0" });
      expect(server.sentCommands).toEqual(
        expect.arrayContaining([expect.stringMatching(/^list-panes -a /)]),
      );
    } finally {
      client.close();
    }
  });

  it.each([
    ["3.8", "new-window", "%7", ["new-window"]],
    ["3.6", "split-window", "%8", ["new-window", "set-option", "split-window"]],
  ] as const)(
    "reports the public launch address when tmux %s returns a damaged %s receipt",
    async (version, operation, paneId, setup) => {
      const output = [`@3\t${paneId}\t`, "diagnostic"];
      const server = new MockTmuxServer({
        respond(command) {
          const verb = command.split(" ", 1)[0];
          if (verb === "list-windows")
            return { kind: "ok", output: ["\t$4\t"] };
          if (verb === "display-message")
            return { kind: "ok", output: [version] };
          if (verb === operation) return { kind: "ok", output };
          if (verb === "new-window")
            return { kind: "ok", output: ["@3\t%7\t"] };
        },
      });
      vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
      const pending = connect();
      server.start();
      const client = await pending;
      try {
        const attempt = client.launch({
          session: "work",
          directory: "/",
          command: ["tool", "secret-arg"],
        });
        await expect(attempt).rejects.toBeInstanceOf(PaneLaunchError);
        await expect(attempt).rejects.toMatchObject({
          created: { session_id: "$4", window_id: "@3", pane_id: paneId },
          cause: expect.any(TmuxReplyFormatError),
        });
        await expect(attempt).rejects.toMatchObject({
          cause: { command: operation, output },
        });
        await expect(attempt).rejects.not.toThrow("secret-arg");
        expect(
          server.sentCommands.map((command) => command.split(" ", 1)[0]),
        ).toEqual(["list-windows", "display-message", ...setup]);
      } finally {
        client.close();
      }
    },
  );

  it("refuses to issue checked operations on a copy of the connected client", async () => {
    const server = new MockTmuxServer();
    vi.spyOn(launcher, "spawnTmuxIn").mockReturnValue(server);
    const pending = connect();
    server.start();
    const client = await pending;
    try {
      const copy = { ...client, panes: client.panes, launch: client.launch };
      const sent = [...server.sentCommands];
      // @ts-expect-error Checked methods require the issued client as receiver.
      await expect(copy.panes()).rejects.toThrow(TypeError);
      await expect(
        // @ts-expect-error Copying an operation cannot issue a pane launch.
        copy.launch({ session: "$0", directory: "/", command: ["true"] }),
      ).rejects.toThrow(TypeError);
      expect(server.sentCommands).toEqual(sent);
      await expect(client.panes()).resolves.toEqual([]);
    } finally {
      client.close();
    }
  });
});

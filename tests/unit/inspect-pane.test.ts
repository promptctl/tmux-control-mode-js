import { afterEach, expect, it, vi } from "vitest";
import { inspectPane, waitForPaneExit } from "../../dist/commands/index.js";
import { type CommandResponse } from "@promptctl/tmux-control-mode-js/protocol";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";
import { deferred } from "../helpers/deferred.js";

afterEach(() => {
  vi.useRealTimers();
});
function processReply(fields: string, pending = "0"): CommandResponse {
  return {
    success: true,
    timestamp: 0,
    commandNumber: 1,
    output: ["%0\t" + pending + "\t" + fields + "\t"],
  };
}
function waitingClient() {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const first = deferred<CommandResponse>();
  const execute = vi
    .spyOn(client, "execute")
    .mockReturnValueOnce(first.promise);
  return { client, first, execute };
}

it.each(["1\t42\t\t", "0\t\t\t"])(
  "waits through terminal EOF before waitpid (%j)",
  async (fields) => {
    vi.useFakeTimers();
    const { client, first, execute } = waitingClient();
    const done = waitForPaneExit(client, 0);
    execute.mockResolvedValue(processReply("1\t\t23\t"));
    first.resolve(processReply(fields, "1"));
    await vi.advanceTimersToNextTimerAsync();
    await expect(done).resolves.toEqual({ kind: "status", status: 23 });
    expect(client.held().listeners).toEqual([]);
  },
);

it("picks up a retained signal after a running reply overtaken by exit", async () => {
  vi.useFakeTimers();
  const { client, first, execute } = waitingClient();
  const done = waitForPaneExit(client, 0);
  execute.mockResolvedValue(processReply("1\t\t\tterm"));
  first.resolve(processReply("0\t42\t\t"));
  await vi.advanceTimersToNextTimerAsync();
  await expect(done).resolves.toEqual({ kind: "signal", signal: "term" });
  expect(client.held().listeners).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["abort", "disconnect"])(
  "stops on %s during a read, before a late reply",
  async (reason) => {
    vi.useFakeTimers();
    const { client, first, execute } = waitingClient();
    const controller = new AbortController();
    const done = waitForPaneExit(client, 0, { signal: controller.signal });
    if (reason === "abort") controller.abort(new Error("aborted"));
    else client.setConnectionState({ status: "reconnecting", attempt: 1 });
    await expect(done).rejects.toThrow(
      reason === "abort" ? "aborted" : "Connection",
    );
    expect(client.held().listeners).toEqual([]);
    first.resolve(processReply("0\t42\t\t"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("cancels the scheduled inspection between reads", async () => {
  vi.useFakeTimers();
  const { client, first, execute } = waitingClient();
  const controller = new AbortController();
  const done = waitForPaneExit(client, 0, { signal: controller.signal });
  first.resolve(processReply("0\t42\t\t"));
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  await expect(done).rejects.toBe(controller.signal.reason);
  await vi.runAllTimersAsync();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(client.held().listeners).toEqual([]);
});

it("refuses a pre-canceled wait and never invents a missing exit", async () => {
  const { client, first, execute } = waitingClient();
  await expect(
    waitForPaneExit(client, 0, { signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  first.resolve(processReply("1\t\t\t"));
  await expect(waitForPaneExit(client, 0)).rejects.toThrow(
    "without an available exit",
  );
  expect(client.held().listeners).toEqual([]);
});
it("distinguishes a retained zero, a signal and an unavailable outcome", async () => {
  const inspect = (...fields: string[]) =>
    inspectPane(
      {
        async execute() {
          return {
            success: true,
            commandNumber: 1,
            timestamp: 0,
            output: [[fields[0], "0", ...fields.slice(1)].join("\t") + "\t"],
          };
        },
      },
      0,
    );
  expect(await inspect("%0", "1", "34", "0", "")).toEqual({
    status: { state: "dead" },
    exit: { kind: "status", status: 0 },
  });
  expect((await inspect("%0", "1", "", "", "term")).exit).toEqual({
    kind: "signal",
    signal: "term",
  });
  expect((await inspect("%0", "1", "", "", "")).exit).toBeNull();
  expect((await inspect("%0", "0", "0", "", "")).status.state).toBe("empty");
  expect((await inspect("%0", "0", "34", "", "")).status).toEqual({
    state: "running",
    pid: 34,
  });
  await expect(inspect("%1", "1", "", "0", "")).rejects.toThrow();
  await expect(inspect("%0", "1", "bad-pid", "0", "")).rejects.toThrow();
  await expect(inspect("%0", "1", "", "0", "term")).rejects.toThrow();
});

it("distinguishes a vanished pane from a malformed process reply", async () => {
  const read = (output: string[]) =>
    inspectPane(
      {
        async execute() {
          return { success: true, commandNumber: 1, timestamp: 0, output };
        },
      },
      7,
    );
  await expect(read([])).rejects.toThrow("tmux could not resolve pane %7");
  await expect(read(["\t\t\t\t\t"])).rejects.toThrow(
    "tmux could not resolve pane %7",
  );
  await expect(read(["%7\tbad\t"])).rejects.toMatchObject({
    name: "TmuxReplyFormatError",
  });
});

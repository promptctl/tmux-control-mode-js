import { afterEach, expect, it, vi } from "vitest";
import { inspectPane, waitForPaneExit } from "../../dist/commands/index.js";
import {
  TmuxClient,
  type CommandResponse,
  type LineRequests,
  type TmuxRequest,
} from "@promptctl/tmux-control-mode-js/protocol";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { replyTo } from "./_helpers/wire.js";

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
  const requests: TmuxRequest[] = [];
  const client = Object.assign(new FakeTmuxClient(), {
    request(line: LineRequests) {
      requests.push(...line);
    },
  });
  client.setConnectionState({ status: "ready" });
  let next = 0;
  function answer(fields: string, pending = "0") {
    requests[next++].settle({
      kind: "answered",
      replies: [processReply(fields, pending)],
    });
  }
  return { client, answer, requests };
}

it.each([
  { first: "reply", when: "during send" },
  { first: "disconnect", when: "during send" },
  { first: "reply", when: "after send" },
  { first: "disconnect", when: "after send" },
  { first: "command error", when: "after send" },
])(
  "$first wins when a reply and disconnect share one read $when",
  async ({ first, when }) => {
    let receive!: (chunk: string) => void;
    let sent!: string;
    function feed(line: string) {
      const answer =
        first === "command error"
          ? replyTo(line, ["can't find pane: %7"], "error")
          : replyTo(line, ["$0:@1.%7\t0\t1\t88\t23\t\t"]);
      const disconnect = "%exit client detached\n";
      // Both records reach the real parser before any promise continuation.
      receive(
        first === "disconnect" ? disconnect + answer : answer + disconnect,
      );
    }
    const client = new TmuxClient({
      onData(callback) {
        receive = callback;
      },
      onClose() {},
      send(line) {
        sent = line;
        if (when === "during send") feed(line);
        return { ok: true };
      },
      close() {},
    });
    receive(STARTUP_GREETING);
    const pending = waitForPaneExit(client, {
      sessionId: 0,
      windowId: 1,
      paneId: 7,
    });
    if (when === "after send") feed(sent);
    if (first === "reply")
      await expect(pending).resolves.toEqual({ kind: "status", status: 23 });
    else if (first === "command error")
      await expect(pending).rejects.toMatchObject({
        name: "TmuxCommandError",
        output: ["can't find pane: %7"],
      });
    else
      await expect(pending).rejects.toMatchObject({
        name: "TransportClosedError",
        reason: "client detached",
      });
    client.close();
  },
);

it("rejects an exit from a different pane before a subsequent disconnect", async () => {
  const { client, answer } = waitingClient();
  const done = waitForPaneExit(client, 7);
  answer("1\t\t23\t");
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  await expect(done).rejects.toMatchObject({
    name: "PaneActionError",
    reason: "unresolved",
    message: "tmux could not resolve pane %7",
  });
  expect(client.held().listeners).toEqual([]);
});

it("never polls a replacement server after receiving a running report", async () => {
  vi.useFakeTimers();
  const { client, answer, requests } = waitingClient();
  const pending = waitForPaneExit(client, 0);
  answer("0\t42\t\t");
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  client.setConnectionState({ status: "ready" });
  await expect(pending).rejects.toMatchObject({
    name: "TransportClosedError",
    reason: undefined,
  });
  expect(requests).toHaveLength(1);
  expect(client.held().listeners).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["1\t42\t\t", "0\t\t\t"])(
  "waits through terminal EOF before waitpid (%j)",
  async (fields) => {
    vi.useFakeTimers();
    const { client, answer } = waitingClient();
    const done = waitForPaneExit(client, 0);
    answer(fields, "1");
    await vi.advanceTimersToNextTimerAsync();
    answer("1\t\t23\t");
    await expect(done).resolves.toEqual({ kind: "status", status: 23 });
    expect(client.held().listeners).toEqual([]);
  },
);

it("picks up a retained signal after a running reply overtaken by exit", async () => {
  vi.useFakeTimers();
  const { client, answer } = waitingClient();
  const done = waitForPaneExit(client, 0);
  answer("0\t42\t\t");
  await vi.advanceTimersToNextTimerAsync();
  answer("1\t\t\tterm");
  await expect(done).resolves.toEqual({ kind: "signal", signal: "term" });
  expect(client.held().listeners).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["abort", "disconnect"])(
  "stops on %s during a read, before a late reply",
  async (reason) => {
    vi.useFakeTimers();
    const { client, answer, requests } = waitingClient();
    const controller = new AbortController();
    const done = waitForPaneExit(client, 0, { signal: controller.signal });
    if (reason === "abort") controller.abort(new Error("aborted"));
    else client.setConnectionState({ status: "reconnecting", attempt: 1 });
    if (reason === "abort") await expect(done).rejects.toThrow("aborted");
    else
      await expect(done).rejects.toMatchObject({
        name: "TransportClosedError",
      });
    expect(client.held().listeners).toEqual([]);
    answer("0\t42\t\t");
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("cancels the scheduled inspection between reads", async () => {
  vi.useFakeTimers();
  const { client, answer, requests } = waitingClient();
  const controller = new AbortController();
  const done = waitForPaneExit(client, 0, { signal: controller.signal });
  answer("0\t42\t\t");
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  await expect(done).rejects.toBe(controller.signal.reason);
  await vi.runAllTimersAsync();
  expect(requests).toHaveLength(1);
  expect(client.held().listeners).toEqual([]);
});

it("refuses a pre-canceled wait and never invents a missing exit", async () => {
  const { client, answer, requests } = waitingClient();
  await expect(
    waitForPaneExit(client, 0, { signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(requests).toHaveLength(0);
  const done = waitForPaneExit(client, 0);
  answer("1\t\t\t");
  await expect(done).rejects.toMatchObject({
    name: "PaneActionError",
    reason: "exit-unavailable",
  });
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

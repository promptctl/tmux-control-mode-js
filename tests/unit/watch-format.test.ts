import { it, expect, vi, afterEach } from "vitest";
import {
  paneScope,
  windowScope,
  TransportSendError,
} from "@promptctl/tmux-control-mode-js/protocol";
import {
  sendKeyBytes,
  watchFormat,
  readFormat,
} from "@promptctl/tmux-control-mode-js/browser";
import {
  pressKey,
  sendKeys,
  splitWindow,
  subscribeRaw,
  unsubscribe,
} from "../../dist/commands/index.js";
import { readFormats, type FormatState } from "../../dist/watch-format.js";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";
import { deferred } from "../helpers/deferred.js";
import { BridgeError } from "../../src/bridge-error.js";
import { TransportSendError as RefusedSend } from "../../src/errors.js";
import { watchReports } from "../../src/watch-format.js";

const title = { what: "%3", format: "#{pane_title}" };
afterEach(() => {
  vi.useRealTimers();
});

it("follows a title across reconnects without reviving a stopped watch", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  const values: string[] = [];
  const states: string[] = [];
  const record = (state: FormatState) => {
    states.push(state.status);
    if (state.status === "value") values.push(state.value);
  };
  const live = watchFormat(client, title, record);
  client.setConnectionState({ status: "ready" });
  const first = client.subscriptionNamed("%3");
  const retired = watchFormat(client, title, record);
  const other = client.subscriptionNamed("%3");
  expect(other).not.toEqual(first);
  client.injectSubscriptionChanged(first, 3, "editor\t");
  const stop = retired.dispose();
  await vi.runAllTimersAsync();
  await stop;
  expect(states).toEqual(["waiting", "loading", "loading", "value"]);
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  const current = client.subscriptionNamed("%3");
  client.injectSubscriptionChanged(other, 3, "disposed");
  client.injectSubscriptionChanged(first, 3, "stale");
  client.injectSubscriptionChanged(current, 3, "shell\t");
  const done = live.dispose();
  client.injectSubscriptionChanged(current, 3, "late");
  await vi.runAllTimersAsync();
  await done;
  expect(states).toEqual([
    "waiting",
    "loading",
    "loading",
    "value",
    "waiting",
    "loading",
    "ready",
    "value",
  ]);
  expect(values).toEqual(["editor", "shell"]);
  expect(client.held().listeners).toEqual([]);
});

it("owns one registration when the loading listener reconnects synchronously", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  let reconnect = true;
  const watch = watchFormat(client, title, (state) => {
    if (state.status !== "loading" || !reconnect) return;
    reconnect = false;
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
  });
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  expect(client.held().subscriptions).toHaveLength(1);
  const stopped = watch.dispose();
  await vi.runAllTimersAsync();
  await stopped;
  expect(client.held().subscriptions).toEqual([]);
});

it("distinguishes a missing pane from an empty value after it returns", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const states: FormatState[] = [];
  const execute = client.execute.bind(client);
  let present = false;
  vi.spyOn(client, "execute").mockImplementation(async (cmd) =>
    cmd.startsWith("list-panes")
      ? {
          success: true,
          output: present ? ["%0", "%0"] : [],
          timestamp: 0,
          commandNumber: 1,
        }
      : execute(cmd),
  );
  const watch = watchFormat(
    client,
    { target: "%0", format: "#{pane_title}" },
    (s) => states.push(s),
  );
  await vi.runAllTimersAsync();
  expect(states.at(-1)?.status).toBe("unavailable");
  present = true;
  client.injectNotification({
    type: "session-changed",
    sessionId: 1,
    name: "back",
  });
  await vi.runAllTimersAsync();
  expect(states.at(-1)?.status).toBe("ready");
  client.injectSubscriptionChanged(client.subscriptionNamed("%0"), 0, "\t");
  expect(states.at(-1)).toMatchObject({ status: "value", value: "" });
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("retires target lookups and reports on switches, connection loss and disposal", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const commands = client.execute.bind(client);
  const replies: (() => void)[] = [];
  vi.spyOn(client, "execute").mockImplementation((cmd) =>
    cmd.startsWith("list-panes")
      ? new Promise((resolve) =>
          replies.push(() =>
            resolve({
              success: true,
              output: [],
              timestamp: 0,
              commandNumber: 0,
            }),
          ),
        )
      : commands(cmd),
  );
  const seen: string[] = [];
  const watch = watchFormat(client, { target: "%0", format: "#{}" }, (s) =>
    seen.push(s.status),
  );
  await vi.runAllTimersAsync();
  const old = client.subscriptionNamed("%0");
  client.injectNotification({
    type: "session-changed",
    sessionId: 1,
    name: "other",
  });
  await vi.runAllTimersAsync();
  client.injectSubscriptionChanged(old, 0, "late\t");
  replies.shift()!();
  await vi.runAllTimersAsync();
  expect(seen).toEqual(["loading", "loading"]);
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  replies.shift()!();
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  const done = watch.dispose();
  replies.shift()!();
  await vi.runAllTimersAsync();
  await done;
  expect(seen).toEqual(["loading", "loading", "waiting", "loading"]);
  expect(client.held().listeners).toEqual([]);
});
it("reports registration and cleanup failures through their own channels", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const refusal = new Error("refused");
  client.setExecuteFailure(() => refusal);
  let failed!: (error: Error) => void;
  const failure = new Promise<Error>((resolve) => {
    failed = resolve;
  });
  const watch = watchFormat(client, title, (state) => {
    if (state.status === "error") failed(state.error);
  });

  expect(await failure).toBe(refusal);
  await expect(watch.dispose()).rejects.toBe(refusal);
});

it("supports adapters whose methods delegate to the raw helpers", async () => {
  class Adapter extends FakeTmuxClient {
    override subscribeRaw(name: string, what: string, format: string) {
      return subscribeRaw(this, name, what, format);
    }
    override unsubscribe(name: string) {
      return unsubscribe(this, name);
    }
  }
  const adapter = new Adapter();
  await adapter.subscribeRaw("x", "%3", "#{pane_title}");
  await adapter.unsubscribe("x");
  expect(adapter.commands()).toHaveLength(2);
});

it("rejects disposal when a live transport refuses removal", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const watch = watchFormat(client, title, () => {});
  const refusal = new TransportSendError("not sent");
  client.setExecuteFailure(() => refusal);
  await expect(watch.dispose()).rejects.toBe(refusal);
});

it.each([
  new RefusedSend("not sent"),
  new BridgeError("BRIDGE_CLOSED", "upstream send refused"),
  new BridgeError("BRIDGE_RATE_LIMITED", "bridge did not dispatch"),
])(
  "releases an older registration at disposal after a live %s",
  async (refusal) => {
    vi.useFakeTimers();
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const watch = watchReports(client, title.what, title.format, () => {});
    const older = client.subscriptionNamed(title.what);
    const remove = vi
      .spyOn(client, "unsubscribe")
      .mockRejectedValueOnce(refusal);

    watch.rearm("%*");
    await vi.runAllTimersAsync();
    expect(client.held().subscriptions).toContain(older);
    const disposed = watch.dispose();
    expect(watch.dispose()).toBe(disposed);
    await vi.runAllTimersAsync();
    await disposed;
    expect(client.held().subscriptions).toEqual([]);
    expect(remove.mock.calls.filter(([name]) => name === older)).toHaveLength(
      2,
    );
  },
);

it("retains both cleanup causes when two owned registrations cannot be removed", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const watch = watchReports(client, title.what, title.format, () => {});
  const failures = [
    new Error("retirement failed"),
    new Error("removal failed"),
  ];
  vi.spyOn(client, "unsubscribe")
    .mockRejectedValueOnce(failures[0])
    .mockRejectedValueOnce(failures[1]);
  watch.rearm("%*");
  await vi.runAllTimersAsync();
  const disposed = expect(watch.dispose()).rejects.toMatchObject({
    errors: failures,
  });
  await vi.runAllTimersAsync();
  await disposed;
});

it("waits for a retirement that synchronously reenters disposal", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const watch = watchReports(client, title.what, title.format, () => {});
  const retirement = deferred<Awaited<ReturnType<typeof client.unsubscribe>>>();
  const disposed = vi.fn();
  vi.spyOn(client, "unsubscribe").mockImplementationOnce(() => {
    void watch.dispose().then(disposed, disposed);
    return retirement.promise;
  });
  watch.rearm("%*");
  await vi.runAllTimersAsync();
  expect(disposed).not.toHaveBeenCalled();
  const refusal = new Error("retired registration could not be removed");
  retirement.reject(refusal);
  await vi.runAllTimersAsync();
  expect(disposed).toHaveBeenCalledExactlyOnceWith(refusal);
});

it("ignores a late refusal from the fallback while the requested watch registers", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const former = deferred<Awaited<ReturnType<typeof client.subscribeRaw>>>();
  vi.spyOn(client, "subscribeRaw").mockReturnValueOnce(former.promise);
  const failures = vi.fn();
  const samples = vi.fn();
  const watch = watchReports(client, title.what, title.format, (state) => {
    if (state.status === "error") failures(state.cause);
    if (state.status === "value") samples(state.report.value, state.requested);
  });
  watch.rearm("%*");
  former.reject(new Error("earlier scope refused"));
  await vi.runAllTimersAsync();
  client.injectSubscriptionChanged(
    client.subscriptionNamed("%*"),
    3,
    "current report",
  );
  expect(samples).toHaveBeenCalledWith("current report", true);
  expect(failures).not.toHaveBeenCalled();
  const disposed = watch.dispose();
  await vi.runAllTimersAsync();
  await disposed;
});

it("keeps a working pane report after a replacement scope is refused", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const refusal = { reason: "wildcard subscriptions refused" };
  const rejected = vi.fn();
  const observed = vi.fn();
  const watch = watchReports(client, title.what, title.format, (state) => {
    if (state.status === "error") rejected(state.cause);
    if (state.status === "value") observed(state.report.value, state.requested);
  });
  await vi.runAllTimersAsync();
  const first = client.subscriptionNamed(title.what);
  vi.spyOn(client, "subscribeRaw").mockRejectedValueOnce(refusal);
  watch.rearm("%*");
  await vi.runAllTimersAsync();

  expect(rejected.mock.calls[0]?.[0]).toBe(refusal);
  expect(client.held().subscriptions).toEqual([first]);
  client.injectSubscriptionChanged(first, 3, "still live");
  expect(observed).toHaveBeenCalledWith("still live", false);
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  client.injectSubscriptionChanged(
    client.subscriptionNamed("%*"),
    3,
    "recovered",
  );
  expect(observed).toHaveBeenCalledWith("recovered", true);
  const stopped = watch.dispose();
  await vi.runAllTimersAsync();
  await stopped;
});

it("keeps pane and window zero distinct across input and subscriptions", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  await pressKey(client, 0, "Escape");
  await sendKeys(client, 0, "a");
  await sendKeyBytes(client, "%0", new Uint8Array([0xff]));
  await splitWindow(client, { target: 0 });
  expect(client.commands()).toEqual([
    "send-keys -t '%0' Escape",
    "send-keys -H -t '%0' 61",
    "send-keys -H -t '%0' ff",
    "split-window -h -t '%0'",
  ]);
  const values: string[] = [];
  const watch = (target: string) =>
    watchFormat(client, { target, format: "#{pane_title}" }, (state) => {
      if (state.status === "value") values.push(target + " " + state.value);
    });
  const pane = watch("%0");
  const win = watch("@0");
  client.injectSubscriptionChanged(
    client.subscriptionNamed("@0"),
    1,
    "active\t",
    { windowId: 0 },
  );
  client.injectSubscriptionChanged(
    client.subscriptionNamed("%0"),
    0,
    "original\t",
  );
  expect(values).toEqual(["@0 active", "%0 original"]);
  await Promise.all([win.dispose(), pane.dispose()]);
});

it("does not silently read the active pane for a raw subscription selector", async () => {
  const client = new FakeTmuxClient();
  // @ts-expect-error JavaScript caller reuses a raw subscription.
  await expect(readFormat(client, title)).rejects.toThrow(/target/);
  await expect(
    // @ts-expect-error JavaScript caller reuses a raw subscription.
    readFormats(client, { ...title, fields: { title: title.format } }),
  ).rejects.toThrow(/target/);
  expect(client.commands()).toEqual([]);
});

it("refuses invalid ids before issuing a command", () => {
  const client = new FakeTmuxClient();
  for (const id of [-1, NaN, 1.5, 2 ** 32, 2 ** 53]) {
    expect(() => paneScope(id)).toThrow(RangeError);
    expect(() => sendKeys(client, id, "text")).toThrow(RangeError);
    expect(() => windowScope(id)).toThrow(RangeError);
  }
  expect(client.commands()).toEqual([]);
});

it.each(["%00", "@01", "%4294967296", "@4294967296"])(
  "rejects ambiguous or overflowing %s before subscribing",
  async (target) => {
    const client = new FakeTmuxClient();
    const query = { target, format: "#{pane_title}" };
    expect(() => watchFormat(client, query, () => {})).toThrow(RangeError);
    await expect(readFormat(client, query)).rejects.toThrow(RangeError);
    expect(client.held().subscriptions).toHaveLength(0);
    expect(client.commands()).toEqual([]);
  },
);

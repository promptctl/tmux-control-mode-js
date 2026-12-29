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

const title = { target: "%3", format: "#{pane_title}" };
afterEach(() => {
  vi.useRealTimers();
});

it("follows a title across reconnects without reviving a stopped watch", async () => {
  vi.useFakeTimers();
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("list-panes") ? title.target : "",
  );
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

it("keeps checking the original pane when it is missing and returns", async () => {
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
  const query: { target?: string; format: string } = {
    target: "%0",
    format: "#{pane_title}",
  };
  const watch = watchFormat(client, query, (s) => states.push(s));
  delete query.target;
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
    const watch = watchReports(client, title.target, title.format, () => {});
    const older = client.subscriptionNamed(title.target);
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
  const watch = watchReports(client, title.target, title.format, () => {});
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
  const watch = watchReports(client, title.target, title.format, () => {});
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
  const watch = watchReports(client, title.target, title.format, (state) => {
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
  const watch = watchReports(client, title.target, title.format, (state) => {
    if (state.status === "error") rejected(state.cause);
    if (state.status === "value") observed(state.report.value, state.requested);
  });
  await vi.runAllTimersAsync();
  const first = client.subscriptionNamed(title.target);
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

it("uses the active context when the target is omitted", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const values = vi.fn();
  const watch = watchFormat(client, { format: title.format }, (state) => {
    if (state.status === "value") values(state.value);
  });
  client.injectSubscriptionChanged(
    client.subscriptionNamed(""),
    null,
    "active\t",
  );
  expect(values).toHaveBeenCalledExactlyOnceWith("active");
  await watch.dispose();
});

it("reports malformed UTF-8 and then delivers the next sample on the same subscription", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const observed: FormatState[] = [];
  const watch = watchFormat(
    client,
    { format: "#{pane_current_path}" },
    (state) => {
      if (state.status === "error" || state.status === "value")
        observed.push(state);
    },
  );
  const name = client.subscriptionNamed("");
  client.injectSubscriptionChanged(name, null, "/a\xff\t");
  client.injectSubscriptionChanged(name, null, "/caf\xc3\xa9\t");

  expect(observed).toMatchObject([
    {
      status: "error",
      error: { name: "TmuxReplyFormatError", output: ["/a�\t"] },
    },
    { status: "value", value: "/café", report: { value: "/caf\xc3\xa9" } },
  ]);
  expect(client.commands()).toHaveLength(1);
  expect(client.held().subscriptions).toEqual([name]);
  await watch.dispose();
});

it.each([
  { target: "%*", paneIds: [3, 4] },
  { target: "@*", paneIds: [null, null] },
])(
  "delivers each $target report from one native subscription",
  async ({ target, paneIds }) => {
    vi.useFakeTimers();
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const observations: (string | [number | null, string])[] = [];
    const watch = watchFormat(
      client,
      { target, format: title.format },
      (state) => {
        if (state.status !== "value") {
          observations.push(state.status);
          return;
        }
        const { paneId, windowId } = state.report;
        observations.push([target === "%*" ? paneId : windowId, state.value]);
      },
    );
    const name = client.subscriptionNamed(target);
    await vi.runAllTimersAsync();
    expect(observations).toEqual(["loading", "ready"]);

    const first = { sessionId: 1, windowId: 2 };
    const added = { sessionId: 1, windowId: 5 };
    client.injectSubscriptionChanged(name, paneIds[0], "wide\t", first);
    client.injectNotification({ type: "window-add", windowId: added.windowId });
    client.injectSubscriptionChanged(name, paneIds[1], "new\t", added);
    client.injectSubscriptionChanged(name, paneIds[0], "narrow\t", first);
    client.injectSubscriptionChanged(name, paneIds[0], "wide\t", first);
    const [firstId, addedId] =
      target === "%*" ? paneIds : [first.windowId, added.windowId];
    expect(observations.slice(2)).toEqual([
      [firstId, "wide"],
      [addedId, "new"],
      [firstId, "narrow"],
      [firstId, "wide"],
    ]);
    await vi.runAllTimersAsync();
    expect(client.held().subscriptions).toEqual([name]);
    expect(client.commands()).toHaveLength(1);
    const done = watch.dispose();
    await vi.runAllTimersAsync();
    await done;
  },
);

it.each([{ what: "%3" }, { what: "" }, { what: "@*", target: "%3" }])(
  "rejects a removed selector before subscribing or reading ($what)",
  async (selector) => {
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const query = { ...selector, format: title.format };
    const listener = vi.fn();
    // @ts-expect-error JavaScript caller sends the removed selector.
    expect(() => watchFormat(client, query, listener)).toThrow(/Use target/);
    // @ts-expect-error JavaScript caller sends the removed selector.
    await expect(readFormat(client, query)).rejects.toThrow(/Use target/);
    await expect(
      // @ts-expect-error JavaScript caller sends the removed selector.
      readFormats(client, { ...selector, fields: { title: title.format } }),
    ).rejects.toThrow(/Use target/);
    expect(listener).not.toHaveBeenCalled();
    expect(client.held().listeners).toEqual([]);
    expect(client.commands()).toEqual([]);
  },
);

it.each(["%*", "@*"])("rejects %s before a one-time read", async (target) => {
  const client = new FakeTmuxClient();
  await expect(readFormat(client, { ...title, target })).rejects.toThrow(
    RangeError,
  );
  await expect(
    readFormats(client, { target, fields: { title: title.format } }),
  ).rejects.toThrow(RangeError);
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

it.each(["", "editor:0", "%00", "@01", "%4294967296", "@4294967296"])(
  "rejects invalid format target %j before subscribing or reading",
  async (target) => {
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const query = { target, format: "#{pane_title}" };
    expect(() => watchFormat(client, query, () => {})).toThrow(RangeError);
    await expect(readFormat(client, query)).rejects.toThrow(RangeError);
    await expect(
      readFormats(client, { target, fields: { title: query.format } }),
    ).rejects.toThrow(RangeError);
    expect(client.held().subscriptions).toHaveLength(0);
    expect(client.commands()).toEqual([]);
  },
);

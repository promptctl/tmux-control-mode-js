import { it, expect, vi, afterEach } from "vitest";
import {
  TransportSendError,
  watchFormat,
  subscribeRaw,
  unsubscribe,
  type FormatState,
} from "@promptctl/tmux-control-mode-js/browser";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";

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
  client.injectSubscriptionChanged(first, 3, "editor");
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
  client.injectSubscriptionChanged(current, 3, "shell");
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

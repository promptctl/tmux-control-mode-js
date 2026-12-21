import { it, expect, vi, afterEach } from "vitest";
import {
  currentLocation,
  uniquePanes,
  paneLocations,
  readServer,
  type ServerState,
  type ServerSnapshot,
} from "../../dist/server-tree.js";
import { watchServer } from "@promptctl/tmux-control-mode-js/browser";
import type { CommandResponse } from "@promptctl/tmux-control-mode-js/protocol";
import { deferred } from "../helpers/deferred.js";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";

const row = (...fields: (string | number)[]) => fields.join("\t") + "\t";
const pane = (id: number) => row("P", id, 1, 0, 80, 24, "a\\tb|cafÃ©");
function listing(name: string, moved = false, clients = 2) {
  const shared = row("W", 5, 0, 1, name, 0) + pane(1);
  return (
    row(2, "S", 1, "one", 0) +
    shared +
    (moved ? "" : row("W", 7, 1, 0, "source", 0) + pane(3)) +
    row("S", 2, "two", clients, "W", 5, 3, 0, name, 0) +
    pane(1) +
    row("W", 9, 5, 1, "target", 1) +
    pane(2) +
    (moved ? row("P", 3, 0, 1, 40, 24, "moved") : "") +
    row("end")
  );
}
function ok(value: string): CommandResponse {
  return { output: [value], timestamp: 0, commandNumber: 1, success: true };
}
class Connection extends FakeTmuxClient {
  readonly seeds: ((value: CommandResponse) => void)[] = [];
  override execute(command: string): Promise<CommandResponse> {
    if (!command.startsWith("display-message")) return super.execute(command);
    return new Promise((resolve) => this.seeds.push(resolve));
  }
}
afterEach(() => {
  vi.useRealTimers();
});

it("reads the same linked tree without holding resources or accepting a partial reply", async () => {
  const client = new Connection();
  const read = readServer(client);
  client.seeds.shift()!(ok(listing("A")));
  const result = await read;
  expect(result.sessions).toMatchObject([
    { attached: false, clientCount: 0, otherClientCount: 0 },
    { attached: true, clientCount: 2, otherClientCount: 1 },
  ]);
  const saved: ServerSnapshot = {
    ...result,
    sessions: result.sessions.map(({ id, name, attached, windows }) => ({
      id,
      name,
      attached,
      windows,
    })),
  };
  expect(currentLocation(saved)).toEqual(currentLocation(result));
  expect(uniquePanes(saved)).toEqual(uniquePanes(result));
  expect(paneLocations(saved, 1)).toEqual(paneLocations(result, 1));
  expect(
    currentLocation({
      ...result,
      sessions: result.sessions.map((s) => ({ ...s, attached: true })),
    }),
  ).toEqual({ sessionId: 2, windowId: 9, paneId: 2 });
  expect(uniquePanes(result).map((p) => p.id)).toEqual([1, 3, 2]);
  expect(paneLocations(result, 1)).toEqual([
    { sessionId: 1, windowId: 5, paneId: 1 },
    { sessionId: 2, windowId: 5, paneId: 1 },
  ]);
  expect(paneLocations(result, 99)).toEqual([]);
  expect(currentLocation({ ...result, sessionId: 99 })).toBeUndefined();
  expect(client.held()).toMatchObject({ listeners: [], subscriptions: [] });
  const bad = readServer(client);
  client.seeds.shift()!(ok(listing("A").slice(0, -1)));
  await expect(bad).rejects.toThrow();
  const truncated = readServer(client);
  client.seeds.shift()!(ok(listing("A", true).split("P\t3\t")[0]));
  await expect(truncated).rejects.toThrow();
  const refused = readServer(client);
  client.seeds.shift()!({ ...ok(listing("A")), success: false });
  await expect(refused).rejects.toThrow();
  vi.spyOn(client, "execute").mockRejectedValueOnce(new Error("disconnected"));
  await expect(readServer(client)).rejects.toThrow("disconnected");
  vi.useFakeTimers();
  client.setConnectionState({ status: "ready" });
  const states: ServerState[] = [];
  const watch = watchServer(client, (s) => states.push(s));
  await vi.runAllTimersAsync();
  client.seeds.shift()!(ok(listing("A")));
  await vi.runAllTimersAsync();
  expect(states.at(-1)).toEqual(result);
  const report = (count: number) =>
    client.injectSubscriptionChanged(
      client.subscriptionNamed(""),
      -1,
      listing("A", false, count),
    );
  report(1);
  expect(states.at(-1)).toMatchObject({
    sessions: [{}, { attached: true, clientCount: 1, otherClientCount: 0 }],
  });
  report(0);
  expect(states.at(-1)?.status).toBe("error");
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("retires delayed reads across a move and a reconnect, then releases just the watch", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const states: ServerState[] = [];
  const watch = watchServer(client, (state) => states.push(state));
  await vi.runAllTimersAsync();
  const original = client.subscriptionNamed("");
  client.injectNotification({
    type: "window-renamed",
    windowId: 5,
    name: "new",
  });
  await vi.runAllTimersAsync();
  const next = client.subscriptionNamed("");
  expect(next).not.toBe(original);
  client.injectSubscriptionChanged(next, -1, listing("new", true));
  const latest = states.at(-1);
  expect(latest?.status).toBe("current");
  if (latest?.status !== "current") throw new Error("missing tree");
  expect(latest.sessionId).toBe(2);
  const [a, b] = latest.sessions;
  expect(a.windows).toHaveLength(1);
  expect(a.windows[0]).toMatchObject({
    id: 5,
    index: 0,
    active: true,
    name: "new",
    panes: [{ id: 1, title: "a\tb|café" }],
  });
  expect(b.windows[0]).toMatchObject({
    id: 5,
    index: 3,
    active: false,
    panes: [{ id: 1 }],
  });
  expect(b.windows[1]).toMatchObject({
    id: 9,
    active: true,
    zoomed: true,
    panes: [{ id: 2 }, { id: 3, width: 40 }],
  });
  client.seeds[1](ok(listing("obsolete")));
  await vi.runAllTimersAsync();
  expect(states.at(-1)).toBe(latest);
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  expect(states.at(-1)?.status).toBe("waiting");
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  client.seeds[2](ok(listing("current")));
  await vi.runAllTimersAsync();
  const fresh = states.at(-1);
  expect(fresh).toMatchObject({
    status: "current",
    sessions: [{ windows: [{ name: "current" }, {}] }, {}],
  });
  client.seeds[0](ok(listing("old")));
  client.injectSubscriptionChanged(original, -1, listing("late"));
  await vi.runAllTimersAsync();
  expect(states.at(-1)).toBe(fresh);
  const stopped = watch.dispose();
  const command = client.execute("list-windows");
  await vi.runAllTimersAsync();
  await stopped;
  expect((await command).success).toBe(true);
  expect(client.held().listeners).toEqual([]);
  expect(client.held().subscriptions).not.toContain(
    client.subscriptionNamed(""),
  );
});

it("rejects a partial listing and accepts a complete later report", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const states: ServerState[] = [];
  const watch = watchServer(client, (s) => states.push(s));
  await vi.runAllTimersAsync();
  client.seeds[0](ok(listing("A").slice(0, -1)));
  await vi.runAllTimersAsync();
  expect(states.at(-1)?.status).toBe("error");
  client.injectSubscriptionChanged(
    client.subscriptionNamed(""),
    -1,
    listing("A"),
  );
  expect(states.at(-1)?.status).toBe("current");
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
  expect(client.held().subscriptions).toEqual([]);
});

it("invalidates immediately and carries a retired cleanup failure only to disposal", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const removed = deferred<CommandResponse>();
  vi.spyOn(client, "unsubscribe").mockReturnValueOnce(removed.promise);
  const states: ServerState[] = [];
  const watch = watchServer(client, (s) => states.push(s));
  await vi.runAllTimersAsync();
  client.seeds[0](ok(listing("A")));
  await vi.runAllTimersAsync();
  expect(states.at(-1)?.status).toBe("current");
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "B" });
  expect(states.at(-1)?.status).toBe("loading");
  await vi.runAllTimersAsync();
  client.seeds[1](ok(listing("B")));
  await vi.runAllTimersAsync();
  const view = states.at(-1);
  expect(view?.status).toBe("current");
  const settled = vi.fn();
  const done = watch.dispose().then(settled);
  await vi.runAllTimersAsync();
  expect(settled).not.toHaveBeenCalled();
  removed.reject(new Error("refused"));
  await expect(done).rejects.toThrow("refused");
  expect(states.at(-1)).toBe(view);
});

it("does not hide connection loss or register twice when reconnect overtakes a queued read", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const states: string[] = [];
  const watch = watchServer(client, (s) => states.push(s.status));
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "B" });
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  client.setConnectionState({ status: "ready" });
  await vi.runAllTimersAsync();
  expect(states.slice(-2)).toEqual(["waiting", "loading"]);
  expect(client.commands().filter((c) => c.includes("':'"))).toHaveLength(2);
  expect(client.seeds).toHaveLength(1);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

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
import {
  TmuxClient,
  type CommandResponse,
} from "@promptctl/tmux-control-mode-js/protocol";
import { MockTmuxServer } from "@promptctl/tmux-control-mode-js/mock";
import { bindOrigin, selectedClient } from "../../dist/pane-origin.js";
import { layoutString, TWO_PANES, ZOOMED_0 } from "../helpers/layout.js";
import { deferred } from "../helpers/deferred.js";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";

const row = (...fields: (string | number)[]) => fields.join("\t") + "\t";
const pane = (id: number) => row("P", id, 1, 0, 80, 24, "a\\tb|cafÃ©");
const single = (id: number) => layoutString(`80x24,0,0,${id}`);
function listing(name: string, moved = false, clients = 2) {
  const shared = row("W", 5, 0, 1, name, 0, single(1), "") + pane(1);
  return (
    row(2, "S", 1, "one", 0) +
    shared +
    (moved ? "" : row("W", 7, 1, 0, "source", 0, single(3), "") + pane(3)) +
    row("S", 2, "two", clients, "W", 5, 3, 0, name, 0, single(1), "") +
    pane(1) +
    row(
      "W",
      9,
      5,
      1,
      "target",
      1,
      moved ? layoutString("80x24,0,0{39x24,0,0,2,40x24,40,0,3}") : single(2),
      single(2),
    ) +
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
  expect(states.at(-1)).toMatchObject({
    status: "refreshing",
    error: expect.any(Error),
  });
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
  client.injectNotification({ type: "sessions-changed" });
  expect(states.at(-1)?.status).toBe("refreshing");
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

const split = (index: number) =>
  row("W", 5, index, 1, "A", 0, TWO_PANES, "") +
  row("P", 0, 1, 0, 40, 23, "left", "P", 1, 0, 1, 39, 23, "right");
const linked =
  row(1, "S", 1, "work", 1) +
  split(0) +
  row("S", 2, "other", 1) +
  split(8) +
  row("end");
const resized = layoutString("80x24,0,0{31x24,0,0,0,48x24,32,0,1}");

it.each(["together", "separately", "fragmented"])(
  "publishes every linked change before any follow-up when messages arrive %s",
  async (cut) => {
    const server = new MockTmuxServer({
      respond: (command) =>
        command.startsWith("display-message")
          ? { kind: "ok", output: [linked] }
          : undefined,
    });
    let feed!: (input: string) => void;
    const client = new TmuxClient({
      send: (command) => server.send(command),
      onData: (receive) => {
        feed = receive;
        server.onData(receive);
      },
      onClose: (callback) => server.onClose(callback),
      close: () => server.close(),
    });
    const watcher = bindOrigin(client, {
      requireOrigin: () => client,
      open: async () => client,
    });
    const snapshots: ServerSnapshot[] = [];
    const selected: TmuxClient[] = [];
    const startup = deferred<ServerSnapshot>();
    const watch = watchServer(watcher, (state) => {
      if (state.status !== "current") return;
      snapshots.push(state);
      selected.push(selectedClient(currentLocation(state)!));
      startup.resolve(state);
    });
    server.start();
    await startup.promise;
    const commands = server.sentCommands.length;
    const messages = [
      "%window-renamed @5 cafÃ©",
      "%window-renamed @5 A",
      "%window-pane-changed @5 %1",
      "%window-pane-changed @5 %0",
      `%layout-change @5 ${TWO_PANES} ${ZOOMED_0} *Z`,
      `%layout-change @5 ${TWO_PANES} ${ZOOMED_0} *Z`,
      `%layout-change @5 ${TWO_PANES} ${TWO_PANES} *`,
      `%layout-change @5 ${resized} ${resized} *`,
    ].map((s) => s + "\n");
    const bytes = messages.join("");
    const chunks =
      cut === "together"
        ? [bytes]
        : cut === "separately"
          ? messages
          : [...bytes];
    for (const chunk of chunks) feed(chunk);

    // [LAW:behavior-not-structure] Verify both links from the saved
    // snapshots. Mutating an earlier result would erase these transitions.
    for (const link of [0, 1]) {
      const sequence = snapshots.map(({ sessions }) => {
        const window = sessions[link].windows[0];
        const [left, right] = window.panes;
        return [
          window.index,
          window.name,
          left.active,
          right.active,
          window.zoomed,
          left.visibleBounds?.cols,
          right.visibleBounds?.x,
          left.height,
        ];
      });
      const index = link === 0 ? 0 : 8;
      expect(sequence).toEqual([
        [index, "A", true, false, false, 40, 41, 23],
        [index, "café", true, false, false, 40, 41, 23],
        [index, "A", true, false, false, 40, 41, 23],
        [index, "A", false, true, false, 40, 41, 23],
        [index, "A", true, false, false, 40, 41, 23],
        [index, "A", true, false, true, 80, undefined, undefined],
        [index, "A", true, false, false, 40, 41, undefined],
        [index, "A", true, false, false, 31, 32, undefined],
      ]);
    }
    expect(selected).toHaveLength(snapshots.length);
    expect(selected.every((source) => source === client)).toBe(true);
    expect(server.sentCommands).toHaveLength(commands);
    await watch.dispose();
    client.close();
  },
);

it("shares one sample and isolates each observer through switches and disposal", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const first = watchServer(client, (state) => {
    if (state.status === "current") state.sessions.splice(0);
  });
  await vi.runAllTimersAsync();
  client.seeds[0](ok(listing("A")));
  await vi.runAllTimersAsync();
  client.injectNotification({
    type: "unlinked-window-renamed",
    windowId: 7,
    name: "new",
  });
  const seen: unknown[] = [];
  const second = watchServer(client, (state, change) => {
    if (state.status !== "current") return;
    const [a, b] = state.sessions;
    seen.push([
      change?.type,
      currentLocation(state)?.paneId,
      a.name,
      a.windows[1].name,
      a.attached,
      a.clientCount,
      b.clientCount,
      b.otherClientCount,
    ]);
  });
  await first.dispose();
  for (const name of ["renamed", "one"])
    client.injectNotification({ type: "session-renamed", sessionId: 1, name });
  for (const windowId of [5, 9])
    client.injectNotification({
      type: "session-window-changed",
      sessionId: 2,
      windowId,
    });
  client.injectNotification({
    type: "session-changed",
    sessionId: 1,
    name: "one",
  });
  client.injectNotification({
    type: "session-changed",
    sessionId: 2,
    name: "two",
  });
  await vi.runAllTimersAsync();
  expect(seen).toEqual([
    [undefined, 2, "one", "new", false, 0, 2, 1],
    ["session-renamed", 2, "renamed", "new", false, 0, 2, 1],
    ["session-renamed", 2, "one", "new", false, 0, 2, 1],
    ["session-window-changed", 1, "one", "new", false, 0, 2, 1],
    ["session-window-changed", 2, "one", "new", false, 0, 2, 1],
    ["session-changed", 1, "one", "new", true, 1, 1, 1],
    ["session-changed", 2, "one", "new", false, 0, 2, 1],
  ]);
  expect(client.seeds).toHaveLength(1);
  expect(client.commands()).toHaveLength(1);
  const done = second.dispose();
  expect(second.dispose()).toBe(done);
  client.injectNotification({
    type: "window-renamed",
    windowId: 5,
    name: "late",
  });
  await vi.runAllTimersAsync();
  await done;
  expect(seen).toHaveLength(7);
  expect(client.held()).toMatchObject({ listeners: [], subscriptions: [] });
});

it("fills in only the current layout's terminal size, preserving newer names through late replies", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const seen: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (state.status !== "current") return;
    const window = state.sessions[0].windows[0];
    const pane = window.panes[0];
    seen.push([
      window.name,
      pane.visibleBounds?.cols,
      pane.width,
      pane.height,
      !!pane.sizeError,
    ]);
  });
  await vi.runAllTimersAsync();
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
  await vi.runAllTimersAsync();
  client.injectLayoutChange(5, TWO_PANES, TWO_PANES, "");
  client.injectLayoutChange(5, resized, resized, "");
  await vi.runAllTimersAsync();
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "B" });
  expect(client.seeds).toHaveLength(3);
  client.seeds[0](ok(listing("stale")));
  client.seeds[1](ok(row(5, 0, 80, 24, 1, 39, 23, "end")));
  client.seeds[2](ok(row(5, 0, 31, 23, 1, 48, 23, "end")));
  await vi.runAllTimersAsync();
  client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
  await vi.runAllTimersAsync();
  client.seeds[3]({ ...ok("refused"), success: false });
  await vi.runAllTimersAsync();
  expect(seen).toEqual([
    ["A", 40, 40, 23, false],
    ["A", 80, undefined, undefined, false],
    ["A", 40, undefined, undefined, false],
    ["A", 31, undefined, undefined, false],
    ["B", 31, undefined, undefined, false],
    ["B", 31, 31, 23, false],
    ["B", 80, undefined, undefined, false],
    ["B", 80, undefined, undefined, true],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("publishes each membership notice and waits for missing rows without reviving an obsolete listing", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  const seen: unknown[] = [];
  const watch = watchServer(client, (state, change) =>
    seen.push([state.status, change?.type]),
  );
  client.setConnectionState({ status: "ready" });
  const old = client.subscriptionNamed("");
  client.injectSubscriptionChanged(old, -1, linked);
  client.injectNotification({
    type: "window-pane-changed",
    windowId: 5,
    paneId: 999,
  });
  client.injectNotification({ type: "sessions-changed" });
  client.injectNotification({ type: "sessions-changed" });
  client.injectSubscriptionChanged(old, -1, listing("stale"));
  await vi.runAllTimersAsync();
  const next = client.subscriptionNamed("");
  expect(next).not.toBe(old);
  client.injectSubscriptionChanged(next, -1, linked);
  expect(seen).toEqual([
    ["waiting", undefined],
    ["loading", undefined],
    ["current", undefined],
    ["refreshing", "window-pane-changed"],
    ["refreshing", "sessions-changed"],
    ["refreshing", "sessions-changed"],
    ["current", undefined],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("keeps peers in order when an observer disconnects during a direct change", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const first = watchServer(client, (_, change) => {
    if (change?.type === "window-renamed")
      client.setConnectionState({ status: "reconnecting", attempt: 1 });
  });
  const seen: string[] = [];
  const second = watchServer(client, (state) =>
    seen.push(
      state.status === "current"
        ? state.sessions[0].windows[0].name
        : state.status,
    ),
  );
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "B" });
  expect(seen).toEqual(["loading", "A", "B", "waiting"]);
  await first.dispose();
  await second.dispose();
  expect(client.held()).toMatchObject({ listeners: [], subscriptions: [] });
});

it("delivers attachment changes before the first listing and through a pending membership refresh", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const frames: unknown[] = [];
  const watch = watchServer(client, (state, change) => {
    if (!("sessions" in state)) return;
    frames.push([
      state.status,
      change?.type,
      state.sessionId,
      state.sessions.map(({ id, clientCount, attached }) => [
        id,
        clientCount,
        attached,
      ]),
    ]);
  });
  const attach = (sessionId: number, name: string) =>
    client.injectNotification({ type: "session-changed", sessionId, name });
  await vi.runAllTimersAsync();
  expect(client.seeds).toHaveLength(1);
  attach(1, "work");
  expect(frames).toEqual([["refreshing", "session-changed", 1, []]]);
  await vi.runAllTimersAsync();
  expect(client.seeds).toHaveLength(2);
  client.seeds[0](ok(listing("obsolete")));
  await vi.runAllTimersAsync();
  expect(frames).toHaveLength(1);
  client.seeds[1](ok(linked));
  await vi.runAllTimersAsync();

  attach(3, "new");
  await vi.runAllTimersAsync();
  expect(client.seeds).toHaveLength(3);
  attach(1, "work");
  const attachedToWork = [
    [1, 1, true],
    [2, 1, true],
  ];
  const attachedElsewhere = [
    [1, 0, false],
    [2, 1, true],
  ];
  expect(frames.slice(1)).toEqual([
    ["current", undefined, 1, attachedToWork],
    ["refreshing", "session-changed", 3, attachedElsewhere],
    ["refreshing", "session-changed", 1, attachedToWork],
  ]);

  const beforeReturn = linked
    .replace(row(1, "S", 1, "work", 1), row(3, "S", 1, "work", 0))
    .replace(
      row("end"),
      row("S", 3, "new", 1, "W", 7, 0, 1, "new", 0, single(2), "") +
        pane(2) +
        row("end"),
    );
  client.seeds[2](ok(beforeReturn));
  await vi.runAllTimersAsync();
  expect(frames.at(-1)).toEqual([
    "current",
    undefined,
    1,
    [...attachedToWork, [3, 0, false]],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("keeps delivering known rows through a membership refresh and merges the older listing", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const seen: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (!("sessions" in state)) return;
    const window = state.sessions[0].windows[0];
    const left = window.panes[0];
    seen.push([
      state.status,
      state.sessions.length,
      window.name,
      window.zoomed,
      left.visibleBounds?.cols,
      left.height,
    ]);
  });
  await vi.runAllTimersAsync();
  client.seeds[0](ok(linked));
  await vi.runAllTimersAsync();
  client.injectNotification({ type: "sessions-changed" });
  await vi.runAllTimersAsync();
  expect(client.seeds).toHaveLength(2);
  for (const zoomed of [true, false, true, false]) {
    client.injectLayoutChange(
      5,
      TWO_PANES,
      zoomed ? ZOOMED_0 : TWO_PANES,
      zoomed ? "Z" : "",
    );
    await vi.runAllTimersAsync();
  }
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "B" });
  client.injectLayoutChange(5, resized, resized, "");
  await vi.runAllTimersAsync();
  expect(seen).toEqual([
    ["current", 2, "A", false, 40, 23],
    ["refreshing", 2, "A", false, 40, 23],
    ["refreshing", 2, "A", true, 80, undefined],
    ["refreshing", 2, "A", false, 40, undefined],
    ["refreshing", 2, "A", true, 80, undefined],
    ["refreshing", 2, "A", false, 40, undefined],
    ["refreshing", 2, "B", false, 40, undefined],
    ["refreshing", 2, "B", false, 31, undefined],
  ]);
  expect(client.commands().filter((c) => c.includes("':'"))).toHaveLength(2);
  const sample = linked.replace(
    row("end"),
    row("S", 3, "new", 0, "W", 7, 0, 1, "other", 0, single(2), "") +
      pane(2) +
      row("end"),
  );
  client.seeds.at(-1)!(ok(row(5, 0, 31, 22, 1, 48, 22, "end")));
  await vi.runAllTimersAsync();
  client.seeds[1](ok(sample));
  await vi.runAllTimersAsync();
  expect(seen.slice(8)).toEqual([
    ["refreshing", 2, "B", false, 31, 22],
    ["current", 3, "B", false, 31, 22],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
  expect(client.held()).toMatchObject({ listeners: [], subscriptions: [] });
});

it("separates floating panes from tiled panes hidden by zoom across every link", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const floating = row("P", 2, 0, 2, 18, 9, "floating");
  const listing = linked
    .replace(row("S", 2), floating + row("S", 2))
    .replace(row("end"), floating + row("end"));
  const frames: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (state.status !== "current") return;
    frames.push(
      state.sessions.map((s) =>
        s.windows[0].panes.map((p) => [
          p.tiled,
          p.visibleBounds?.cols,
          p.width,
        ]),
      ),
    );
  });
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, listing);
  client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
  client.injectLayoutChange(5, resized, resized, "");
  await vi.runAllTimersAsync();
  expect(client.commands()).toHaveLength(1);
  expect(client.seeds).toHaveLength(1);
  client.seeds[0](ok(row(5, 0, 31, 23, 1, 48, 23, 2, 18, 9, "end")));
  await vi.runAllTimersAsync();
  const both = (left: number, right?: number, measured = false) => {
    const panes = [
      [true, left, measured ? left : undefined],
      [true, right, measured ? right : undefined],
      [false, undefined, 18],
    ];
    return [panes, panes];
  };
  expect(frames).toEqual([
    both(40, 39, true),
    both(80),
    both(31, 48),
    both(31, 48, true),
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("keeps a direct fact that matches the cache when the outstanding sample disagrees", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const seen: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (state.status !== "current") return;
    const window = state.sessions[0].windows[0];
    seen.push([
      window.name,
      window.panes[0].visibleBounds?.cols,
      window.panes[0].width,
    ]);
  });
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  client.injectNotification({ type: "sessions-changed" });
  await vi.runAllTimersAsync();
  client.injectNotification({ type: "window-renamed", windowId: 5, name: "A" });
  client.injectLayoutChange(5, TWO_PANES, TWO_PANES, "");
  client.seeds[0](
    ok(linked.replaceAll(row("A", 0, TWO_PANES), row("B", 0, resized))),
  );
  await vi.runAllTimersAsync();
  client.seeds[1](ok(row(5, 0, 40, 23, 1, 39, 23, "end")));
  await vi.runAllTimersAsync();
  expect(seen).toEqual([
    ["A", 40, 40],
    ["A", 40, undefined],
    ["A", 40, 40],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it("keeps direct layouts and a failed membership read visible together until recovery", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const frames: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (!("sessions" in state)) return;
    const pane = state.sessions[0].windows[0].panes[0];
    frames.push([
      state.status,
      pane.visibleBounds?.cols,
      "error" in state && !!state.error,
    ]);
  });
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  client.injectNotification({ type: "sessions-changed" });
  await vi.runAllTimersAsync();
  client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
  client.seeds[0]({ ...ok("listing unavailable"), success: false });
  await vi.runAllTimersAsync();
  client.injectLayoutChange(5, TWO_PANES, TWO_PANES, "");
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  expect(frames).toEqual([
    ["current", 40, false],
    ["refreshing", 40, false],
    ["refreshing", 80, false],
    ["refreshing", 80, true],
    ["refreshing", 40, true],
    ["current", 40, false],
  ]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

it.each(["before", "after"])(
  "retires a size reply arriving %s a newer listing completes",
  async (when) => {
    vi.useFakeTimers();
    const client = new Connection();
    client.setConnectionState({ status: "ready" });
    const heights: unknown[] = [];
    const watch = watchServer(client, (state) => {
      if ("sessions" in state)
        heights.push([
          state.status,
          state.sessions[0].windows[0].panes[0].height,
        ]);
    });
    client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
    client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
    await vi.runAllTimersAsync();
    client.injectNotification({ type: "sessions-changed" });
    await vi.runAllTimersAsync();
    const older = () =>
      client.seeds[0](ok(row(5, 0, 80, 23, 1, 39, 23, "end")));
    const zoomed = linked
      .replaceAll(row("A", 0, TWO_PANES, ""), row("A", 1, TWO_PANES, ZOOMED_0))
      .replaceAll(row(40, 23, "left"), row(80, 22, "left"));
    if (when === "before") older();
    await vi.runAllTimersAsync();
    client.seeds[1](ok(zoomed));
    await vi.runAllTimersAsync();
    if (when === "after") older();
    await vi.runAllTimersAsync();
    expect(heights).toEqual([
      ["current", 23],
      ["current", undefined],
      ["refreshing", undefined],
      ["current", 22],
    ]);
    const done = watch.dispose();
    await vi.runAllTimersAsync();
    await done;
  },
);

it("delivers the changed split and successive zooms before a new pane has a listing row", async () => {
  vi.useFakeTimers();
  const client = new Connection();
  client.setConnectionState({ status: "ready" });
  const frames: unknown[] = [];
  const watch = watchServer(client, (state) => {
    if (!("sessions" in state)) return;
    const windows = state.sessions.map((s) => s.windows[0]);
    frames.push([
      state.status,
      windows[0].panes.length,
      ...windows.map((w) => w.panes[0].visibleBounds?.cols),
    ]);
  });
  client.injectSubscriptionChanged(client.subscriptionNamed(""), -1, linked);
  const three = layoutString(
    "80x24,0,0{31x24,0,0,0,48x24,32,0[48x11,32,0,1,48x12,32,12,3]}",
  );
  for (const zoomed of [false, true, false, true, false]) {
    client.injectLayoutChange(
      5,
      three,
      zoomed ? ZOOMED_0 : three,
      zoomed ? "Z" : "",
    );
    await vi.runAllTimersAsync();
  }
  expect(frames).toEqual([
    ["current", 2, 40, 40],
    ["refreshing", 2, 31, 31],
    ["refreshing", 2, 80, 80],
    ["refreshing", 2, 31, 31],
    ["refreshing", 2, 80, 80],
    ["refreshing", 2, 31, 31],
  ]);
  expect(client.commands().filter((c) => c.includes("':'"))).toHaveLength(2);
  const listing = linked
    .replaceAll(TWO_PANES, three)
    .replaceAll(row(40, 23, "left"), row(31, 23, "left"))
    .replaceAll(
      row(39, 23, "right"),
      row(48, 10, "right", "P", 3, 0, 2, 48, 11, "new"),
    );
  client.seeds[0](ok(listing));
  await vi.runAllTimersAsync();
  expect(frames.at(-1)).toEqual(["current", 3, 31, 31]);
  const done = watch.dispose();
  await vi.runAllTimersAsync();
  await done;
});

// tests/unit/mobx/screen.test.ts
// What a pane's screen shows and lists as failed, from what its stream
// reports — tmux-reactive-51u.s60.

import { autorun, computed, runInAction, when } from "mobx";
import { expect, it } from "vitest";
import { TmuxCommandError } from "../../../src/errors.js";
import type { Cell } from "../../../src/mobx/placement.js";
import { PaneScreen } from "../../../src/mobx/screen.js";
import { PaneAction, type TopologyError } from "../../../src/protocol.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { paneReport, seedCaptureFooter } from "../../helpers/seed-state.js";

const refused = new TmuxCommandError({
  commandNumber: 1,
  timestamp: 0,
  output: ["refused"],
  success: false,
});

const ticks = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

function screenOver(client: FakeTmuxClient): PaneScreen {
  client.setConnectionState({ status: "ready" });
  const screen: PaneScreen = new PaneScreen(0, {
    connectionFor: () => client,
    schedule: () => queueMicrotask(() => runInAction(() => screen.reconcile())),
  });
  return screen;
}

it("draws the capture, and still lists the size subscription tmux refused", async () => {
  const client = new FakeTmuxClient();
  // The subscribe form, `-B 'name':'what':'format'`; the bare name unsubscribes.
  client.setExecuteFailure((command) =>
    /^refresh-client -B '[^']*':/.test(command) ? refused : null,
  );
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello",
  );
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  await ticks();

  expect(screen.rows?.[0]?.trimEnd()).toBe("hello");
  expect(screen.failure).toBe(refused);
  stop();
});

it("lists a pane report it cannot read until tmux sends a readable one", async () => {
  const client = new FakeTmuxClient();
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  await ticks();
  const name = client.subscriptionNamed("%0");

  client.injectSubscriptionChanged(name, 0, "not a report");
  await ticks();
  expect(screen.failure?.name).toBe("TmuxReplyFormatError");
  // The pane is still at the captured size, so nothing is captured again.
  client.injectSubscriptionChanged(name, 0, paneReport(80, 24));
  await ticks();
  expect(screen.failure).toBeUndefined();
  expect(screen.rows).toHaveLength(24);
  stop();
});

it("shows nothing once a capture fails, and lists why until one draws", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteFailure((command) =>
    command.includes("capture-pane") ? refused : null,
  );
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  await ticks();

  expect(screen.rows).toBeUndefined();
  expect(screen.failure).toBe(refused);
  stop();
});

it("keeps a drawn screen through a pane lookup failure and withdraws it on a flow failure", async () => {
  const client = new FakeTmuxClient();
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  try {
    await when(() => screen.rows !== undefined);
    const lookup: TopologyError = Object.assign(new Error("lookup refused"), {
      kind: "pane-lookup" as const,
      paneId: 0,
    });
    client.injectNotification({ type: "topology-error", error: lookup });
    expect(screen.failure).toBeUndefined();
    expect(screen.rows).toHaveLength(24);

    const flow: TopologyError = Object.assign(new Error("continue refused"), {
      kind: "flow" as const,
      paneId: 0,
      action: PaneAction.Continue,
    });
    client.injectNotification({ type: "topology-error", error: flow });
    expect(screen.failure).toBe(flow);
    expect(screen.rows).toBeUndefined();
  } finally {
    stop();
  }
});

it("finds text at the cell it is drawn in, after a blank inserted into a wide character", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "",
  );
  const screen = screenOver(client);
  const stop = autorun(() => void screen.find("b"));
  await ticks();

  // `中中b`, then a blank inserted at column 1, inside the first `中`: the
  // first leaves a cell of no width behind, and `b` moves to column 5.
  client.injectOutput(
    0,
    new TextEncoder().encode("\x1b[H中中b\x1b[1;2H\x1b[@"),
  );
  await ticks();
  expect(screen.find("b")).toEqual([{ row: 0, column: 5 }]);
  expect(screen.find("中b")).toEqual([{ row: 0, column: 3 }]);
  stop();
});

it("finds text at the cell it is drawn in, after an astral wide character and after a combining mark", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "",
  );
  const screen = screenOver(client);
  const stop = autorun(() => void [screen.find("b"), screen.find("x")]);
  await ticks();

  // `😀` is two code units in two cells; `e` and a combining acute are two
  // code units in one.
  client.injectOutput(
    0,
    new TextEncoder().encode("\x1b[Ha😀b\x1b[2;1He\u0301x"),
  );
  await ticks();
  expect(screen.find("b")).toEqual([{ row: 0, column: 3 }]);
  expect(screen.find("x")).toEqual([{ row: 1, column: 1 }]);
  stop();
});

it("finds text on its first read, by a reaction new to it, outside any reaction, and in a computed no reaction tracks", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello world",
  );
  const screen = screenOver(client);
  const rows = autorun(() => void screen.rows);
  await ticks();
  const world = [{ row: 0, column: 6 }];

  const seen: (readonly Cell[] | undefined)[] = [];
  const answer = autorun(() => void seen.push(screen.find("world")));
  expect(seen).toEqual([world]);
  expect(screen.find("hello")).toEqual([{ row: 0, column: 0 }]);
  expect(runInAction(() => computed(() => screen.find("lo w")).get())).toEqual([
    { row: 0, column: 3 },
  ]);
  answer();
  rows();
});

it("knows its pane's cell from a layout heard before it drew, and takes nothing again for one that leaves the size alone", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello",
  );
  const screen = screenOver(client);
  const cell = { x: 0, y: 0, cols: 80, rows: 24 };
  runInAction(() => screen.laidOut(cell));
  const stop = autorun(() => void screen.rows);
  await ticks();
  const captures = () =>
    client.commands().filter((command) => command.includes("capture-pane"))
      .length;
  expect(captures()).toBe(1);

  runInAction(() => screen.laidOut({ ...cell, x: 41 }));
  await ticks();
  expect(captures()).toBe(1);
  stop();
});

it("takes its picture again when its cell changes size, and not when a layout leaves the size alone", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello",
  );
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  await ticks();
  const captures = () =>
    client.commands().filter((command) => command.includes("capture-pane"))
      .length;
  expect(captures()).toBe(1);

  const cell = { x: 0, y: 0, cols: 80, rows: 24 };
  // The first cell it hears of: the capture may predate it.
  runInAction(() => screen.laidOut(cell));
  await ticks();
  expect(captures()).toBe(2);
  runInAction(() => screen.laidOut({ ...cell, x: 41 }));
  await ticks();
  expect(captures()).toBe(2);
  runInAction(() => screen.laidOut({ ...cell, cols: 39 }));
  await ticks();
  expect(captures()).toBe(3);
  stop();
});

it("runs nothing that reads its rows again as a find starts or stops", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello",
  );
  const screen = screenOver(client);
  let runs = 0;
  const rows = autorun(() => {
    void screen.rows;
    runs += 1;
  });
  await ticks();
  const drawn = runs;

  const find = autorun(() => void screen.find("hello"));
  expect(screen.find("hello")).toEqual([{ row: 0, column: 0 }]);
  find();
  await ticks();
  expect(runs).toBe(drawn);
  rows();
});

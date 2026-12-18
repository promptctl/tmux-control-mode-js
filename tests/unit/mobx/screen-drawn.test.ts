// tests/unit/mobx/screen-drawn.test.ts
// Whether a screen's picture counts as drawn moves in its terminal's own
// write order — tmux-reactive-51u.s60.

import type * as Headless from "@xterm/headless";
import { autorun, runInAction } from "mobx";
import { expect, it, vi } from "vitest";
import { TmuxCommandError } from "../../../src/errors.js";
import { PaneScreen } from "../../../src/mobx/screen.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { paneReport, seedCaptureFooter } from "../../helpers/seed-state.js";

// The terminal's writes, held in order while `held` is set, as a terminal
// still parsing a large picture holds what is written after it.
const writes = vi.hoisted(() => ({
  held: undefined as (() => void)[] | undefined,
}));

vi.mock("@xterm/headless", async (importOriginal) => {
  const { default: real } = await importOriginal<{
    default: typeof Headless;
  }>();
  class Terminal extends real.Terminal {
    override write(data: string | Uint8Array, callback?: () => void): void {
      if (writes.held === undefined) super.write(data, callback);
      else writes.held.push(() => super.write(data, callback));
    }
  }
  return { default: { ...real, Terminal } };
});

const ticks = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

it("shows nothing once a capture fails, though its terminal parses the picture before it only after the failure", async () => {
  const refused = new TmuxCommandError({
    commandNumber: 2,
    timestamp: 0,
    output: ["refused"],
    success: false,
  });
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedCaptureFooter() : "hello",
  );
  const screen: PaneScreen = new PaneScreen(0, {
    connectionFor: () => client,
    schedule: () => queueMicrotask(() => runInAction(() => screen.reconcile())),
  });
  const seen: [string | undefined, Error | undefined][] = [];
  const stop = autorun(() => {
    seen.push([screen.rows?.[0]?.trim(), screen.failure]);
  });
  writes.held = [];
  await ticks();
  const name = client.subscriptionNamed("%0");
  client.injectSubscriptionChanged(name, 0, "bad report");
  const picture = writes.held.length;
  expect(picture).toBeGreaterThan(0);

  // The first cell it hears of takes the picture again, and that capture
  // fails while the terminal has yet to parse the first.
  client.setExecuteFailure((command) =>
    command.includes("capture-pane") ? refused : null,
  );
  runInAction(() => screen.laidOut({ x: 0, y: 0, cols: 80, rows: 24 }));
  await ticks();
  client.injectSubscriptionChanged(name, 0, paneReport(80, 24));
  const held = writes.held;
  writes.held = undefined;
  expect(held.length).toBeGreaterThan(picture);
  expect(screen.failure).toBeUndefined();
  for (const write of held) write();
  await ticks();

  expect(screen.rows).toBeUndefined();
  expect(screen.failure).toBe(refused);
  expect(seen.filter(([, error]) => error === refused)).toEqual([
    [undefined, refused],
  ]);
  writes.held = [];
  client.setExecuteFailure(() => null);
  runInAction(() => screen.laidOut({ x: 0, y: 0, cols: 90, rows: 24 }));
  await ticks();
  const recovery = writes.held;
  writes.held = undefined;
  expect(recovery.length).toBeGreaterThan(0);
  expect(screen.failure).toBe(refused);
  for (const write of recovery) write();
  await ticks();
  expect(seen.at(-1)).toEqual(["hello", undefined]);
  expect(seen.slice(seen.findIndex(([, error]) => error === refused))).toEqual([
    [undefined, refused],
    ["hello", undefined],
  ]);
  stop();
});

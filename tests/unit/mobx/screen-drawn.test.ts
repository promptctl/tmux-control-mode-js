// tests/unit/mobx/screen-drawn.test.ts
// Whether a screen's picture counts as drawn moves in its terminal's own
// write order — tmux-reactive-51u.s60.

import type * as Headless from "@xterm/headless";
import { autorun, runInAction } from "mobx";
import { expect, it, vi } from "vitest";
import { TmuxCommandError } from "../../../src/errors.js";
import { PaneScreen } from "../../../src/mobx/screen.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { seedStateLine } from "../../helpers/seed-state.js";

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
  client.setExecuteResponse((command) =>
    command.startsWith("display-message") ? seedStateLine() : "hello",
  );
  const screen: PaneScreen = new PaneScreen(0, {
    shows: () => true,
    schedule: () =>
      queueMicrotask(() => runInAction(() => screen.reconcile(client))),
  });
  const stop = autorun(() => void screen.rows);
  writes.held = [];
  await ticks();

  // The first cell it hears of takes the picture again, and that capture
  // fails while the terminal has yet to parse the first.
  client.setExecuteFailure((command) =>
    command.startsWith("capture-pane") ? refused : null,
  );
  runInAction(() => screen.laidOut({ x: 0, y: 0, cols: 80, rows: 24 }));
  await ticks();
  const held = writes.held;
  writes.held = undefined;
  for (const write of held) write();
  await ticks();

  expect(screen.rows).toBeUndefined();
  expect(screen.failure).toBe(refused);
  stop();
});

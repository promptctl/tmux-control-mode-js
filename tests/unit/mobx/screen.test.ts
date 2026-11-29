// tests/unit/mobx/screen.test.ts
// What a pane's screen shows and lists as failed, from what its stream
// reports — tmux-reactive-51u.s60.

import { autorun, runInAction } from "mobx";
import { expect, it } from "vitest";
import { TmuxCommandError } from "../../../src/errors.js";
import { PaneScreen } from "../../../src/mobx/screen.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { paneReport, seedStateLine } from "../../helpers/seed-state.js";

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
  const screen: PaneScreen = new PaneScreen(0, {
    shows: () => true,
    schedule: () =>
      queueMicrotask(() => runInAction(() => screen.reconcile(client))),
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
    command.startsWith("display-message") ? seedStateLine() : "hello",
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
  expect(screen.failure?.name).toBe("TmuxReplyFormatError");
  // The pane is still at the captured size, so nothing is captured again.
  client.injectSubscriptionChanged(name, 0, paneReport(80, 24));
  expect(screen.failure).toBeUndefined();
  expect(screen.rows).toHaveLength(24);
  stop();
});

it("shows nothing once a capture fails, and lists why until one draws", async () => {
  const client = new FakeTmuxClient();
  client.setExecuteFailure((command) =>
    command.startsWith("capture-pane") ? refused : null,
  );
  const screen = screenOver(client);
  const stop = autorun(() => void screen.rows);
  await ticks();

  expect(screen.rows).toBeUndefined();
  expect(screen.failure).toBe(refused);
  stop();
});

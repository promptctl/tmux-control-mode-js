// tests/unit/mobx/seam.test.ts
// What the screens' connection records of what they hold on the server, and
// what it refuses — tmux-reactive-51u.s60.

import { describe, expect, it } from "vitest";
import type { LineOutcome, TmuxClient } from "../../../src/client.js";
import { TmuxCommandError } from "../../../src/errors.js";
import { Seam } from "../../../src/mobx/seam.js";
import { StreamOrder } from "../../../src/mobx/stream-order.js";
import {
  paneScope,
  windowScope,
  type BytesSink,
} from "../../../src/pane-output.js";
import type { CommandResponse } from "../../../src/protocol/types.js";

const OK: CommandResponse = {
  commandNumber: 0,
  timestamp: 0,
  output: [],
  success: true,
};

const SINK: BytesSink = { write: () => {}, end: () => {} };

// The client calls a seam makes, with each core detach counted, and each
// line held until the test answers it.
function fakeClient() {
  const detached: number[] = [];
  const lines: (readonly string[])[] = [];
  const unanswered: ((outcome: LineOutcome) => void)[] = [];
  const client = {
    attachBytesSink:
      (_sink: unknown, options: { scope: { paneId: number } }) => () =>
        void detached.push(options.scope.paneId),
    request: (
      commands: readonly string[],
      settle: (outcome: LineOutcome) => void,
    ) => {
      lines.push(commands);
      unanswered.push(settle);
    },
  };
  // tmux's answer to the oldest line unanswered.
  const answer = (outcome: LineOutcome) => unanswered.shift()?.(outcome);
  return { client: client as unknown as TmuxClient, detached, lines, answer };
}

const seamOf = (client: TmuxClient) => new Seam(client, new StreamOrder());

describe("Seam", () => {
  it("records a pane's sink until its end, which detaches it once however often it is called", () => {
    const { client, detached } = fakeClient();
    const seam = seamOf(client);
    const end = seam.attachBytesSink(SINK, { scope: paneScope(3) });
    const other = seam.attachBytesSink(SINK, { scope: paneScope(3) });
    expect(seam.panes).toEqual([3]);

    end();
    end();
    expect(detached).toEqual([3]);
    expect(seam.panes).toEqual([3]);
    other();
    expect(seam.panes).toEqual([]);
  });

  it("records a subscription where tmux answers it, until tmux answers its end", async () => {
    const { client, lines, answer } = fakeClient();
    const seam = seamOf(client);
    const subscribed = seam.subscribeRaw("wt-%4", "%4", "#{pane_width}");
    expect(lines).toEqual([["refresh-client -B 'wt-%4':'%4':'#{pane_width}'"]]);
    expect(seam.subscriptions).toEqual([]);
    answer({ kind: "answered", response: OK });
    expect(seam.subscriptions).toEqual([{ name: "wt-%4", ids: [4] }]);
    await expect(subscribed).resolves.toBe(OK);

    const ended = seam.unsubscribe("wt-%4");
    expect(seam.subscriptions).toHaveLength(1);
    answer({ kind: "answered", response: OK });
    expect(seam.subscriptions).toEqual([]);
    await expect(ended).resolves.toBe(OK);
  });

  it("records nothing for a subscription tmux refuses, and rejects with tmux's error", async () => {
    const { client, answer } = fakeClient();
    const seam = seamOf(client);
    const subscribed = seam.subscribeRaw("wt-%4", "%4", "#{pane_width}");
    const error = new TmuxCommandError({ ...OK, output: ["no"] });
    answer({ kind: "failed", error });
    expect(seam.subscriptions).toEqual([]);
    await expect(subscribed).rejects.toBe(error);
  });

  it("refuses, before sending anything, a sink or subscription of anything but one pane", () => {
    const { client, lines } = fakeClient();
    const seam = seamOf(client);
    expect(() => seam.attachBytesSink(SINK, { scope: windowScope(1) })).toThrow(
      RangeError,
    );
    expect(() => seam.attachBytesSink(SINK)).toThrow(RangeError);
    expect(() => seam.subscribeRaw("w", "@1", "#{window_width}")).toThrow(
      RangeError,
    );
    expect(seam.panes).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("rejects, sending nothing, a subscription whose name tmux cannot take", async () => {
    const { client, lines } = fakeClient();
    const seam = seamOf(client);
    await expect(
      seam.subscribeRaw("wt:4", "%4", "#{pane_width}"),
    ).rejects.toThrow(RangeError);
    await expect(seam.unsubscribe("wt 4")).rejects.toThrow(RangeError);
    expect(lines).toEqual([]);
  });
});

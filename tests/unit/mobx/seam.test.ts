// tests/unit/mobx/seam.test.ts
// What the screens' connection records of what they hold on the server, and
// what it refuses — tmux-reactive-51u.s60.

import { describe, expect, it } from "vitest";
import type { LineRequests, TmuxRequest } from "../../../src/command-line.js";
import {
  TmuxCommandError,
  TmuxInvalidCommandError,
} from "../../../src/errors.js";
import { Seam, type SeamClient } from "../../../src/mobx/seam.js";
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

// The client calls a seam makes, with each core detach counted and each
// request held until the test answers it.
function fakeClient() {
  const detached: number[] = [];
  const sent: TmuxRequest[] = [];
  const client = {
    attachBytesSink:
      (_sink: unknown, options: { scope: { paneId: number } }) => () =>
        void detached.push(options.scope.paneId),
    request: (requests: LineRequests) => void sent.push(...requests),
  };
  // tmux answers every request sent so far, each with its one reply.
  const answer = () => {
    for (const request of sent.splice(0)) {
      request.settle({ kind: "answered", replies: [OK] });
    }
  };
  return { client: client as unknown as SeamClient, detached, sent, answer };
}

describe("Seam", () => {
  it("records a pane's sink until its end, which detaches it once however often it is called", () => {
    const { client, detached } = fakeClient();
    const seam = new Seam(client);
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
    const { client, answer } = fakeClient();
    const seam = new Seam(client);
    const subscribed = seam.subscribeRaw("wt-%4", "%4", "#{pane_width}");
    expect(seam.subscriptions).toEqual([]);
    answer();
    expect(seam.subscriptions).toEqual([{ name: "wt-%4", ids: [4] }]);
    await expect(subscribed).resolves.toBe(OK);

    const unsubscribed = seam.unsubscribe("wt-%4");
    answer();
    expect(seam.subscriptions).toEqual([]);
    await expect(unsubscribed).resolves.toBe(OK);
  });

  it("records nothing for a subscription tmux refuses, and rejects with tmux's error", async () => {
    const { client, sent } = fakeClient();
    const seam = new Seam(client);
    const subscribed = seam.subscribeRaw("wt-%4", "%4", "#{pane_width}");
    const error = new TmuxCommandError({ ...OK, output: ["no"] });
    sent[0]?.settle({ kind: "failed", error });
    expect(seam.subscriptions).toEqual([]);
    await expect(subscribed).rejects.toBe(error);
  });

  it("rejects unencodable subscription input and changes no held subscriptions", async () => {
    const { client, sent } = fakeClient();
    const seam = new Seam(client);
    const attempts = [
      seam.subscribeRaw("a:b", "%4", "#{pane_width}"),
      seam.subscribeRaw("width", "%4\0", "#{pane_width}"),
      seam.subscribeRaw("width", "%4", "secret\0suffix"),
      seam.unsubscribe("a\0b"),
    ];
    expect(sent).toEqual([]);
    expect(seam.subscriptions).toEqual([]);
    await Promise.all(
      attempts.map((attempt) =>
        expect(attempt).rejects.toBeInstanceOf(TmuxInvalidCommandError),
      ),
    );
  });

  it("keeps the held names unchanged when a command receipt says it failed", async () => {
    const { client, answer, sent } = fakeClient();
    const seam = new Seam(client);
    const held = seam.subscribeRaw("held", "%4", "#{pane_width}");
    answer();
    await held;
    const refused = seam.subscribeRaw("refused", "%*", "#{pane_width}");
    const removal = seam.unsubscribe("held");
    for (const request of sent)
      request.settle({
        kind: "answered",
        replies: [{ ...OK, success: false }],
      });
    await expect(refused).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(removal).rejects.toBeInstanceOf(TmuxCommandError);
    expect(seam.subscriptions).toEqual([{ name: "held", ids: [4] }]);
  });

  it("refuses, before sending anything, a sink or subscription of anything but one pane", () => {
    const { client } = fakeClient();
    const seam = new Seam(client);
    expect(() => seam.attachBytesSink(SINK, { scope: windowScope(1) })).toThrow(
      RangeError,
    );
    expect(() => seam.attachBytesSink(SINK)).toThrow(RangeError);
    expect(() => seam.subscribeRaw("w", "@1", "#{window_width}")).toThrow(
      RangeError,
    );
    expect(seam.panes).toEqual([]);
  });
});

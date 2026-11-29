// tests/unit/mobx/seam.test.ts
// What the screens' connection records of what they hold on the server, and
// what it refuses — tmux-reactive-51u.s60.

import { describe, expect, it } from "vitest";
import type { TmuxClient } from "../../../src/client.js";
import { Seam } from "../../../src/mobx/seam.js";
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

// The client calls a seam makes, with each core detach counted.
function fakeClient() {
  const detached: number[] = [];
  const client = {
    attachBytesSink:
      (_sink: unknown, options: { scope: { paneId: number } }) => () =>
        void detached.push(options.scope.paneId),
    subscribeRaw: () => Promise.resolve(OK),
    unsubscribe: () => Promise.resolve(OK),
  };
  return { client: client as unknown as TmuxClient, detached };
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

  it("records a subscription once tmux answers it, until tmux answers its end", async () => {
    const { client } = fakeClient();
    const seam = new Seam(client);
    const subscribed = seam.subscribeRaw("wt-%4", "%4", "#{pane_width}");
    expect(seam.subscriptions).toEqual([]);
    await subscribed;
    expect(seam.subscriptions).toEqual([{ name: "wt-%4", ids: [4] }]);
    await seam.unsubscribe("wt-%4");
    expect(seam.subscriptions).toEqual([]);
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

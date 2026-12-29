// tests/unit/client-subscriptions.test.ts
//
// `TmuxClient` carries format subscriptions as methods (`SubscriptionSurface`),
// sending exactly the commands the free `subscribeRaw`/`unsubscribe` send.

import { describe, expect, it } from "vitest";
import { TmuxClient } from "../../src/client.js";
import { subscribeRaw, unsubscribe } from "../../src/commands/index.js";
import { TmuxInvalidCommandError } from "../../src/errors.js";
import type { TmuxTransport } from "../../src/transport/types.js";
import { lineNumberOf, sentinelOf } from "./_helpers/wire.js";

function recordingTransport(): TmuxTransport & { readonly sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    send(command: string) {
      sent.push(command);
      return { ok: true } as const;
    },
    onData(): void {},
    onClose(): void {},
    close(): void {},
  };
}

describe("TmuxClient — subscriptions are methods of the connection", () => {
  it("subscribeRaw and unsubscribe send what the free functions send", () => {
    const viaMethods = recordingTransport();
    const a = new TmuxClient(viaMethods);
    void a.subscribeRaw("wt-x", "%3", "#{pane_width}");
    void a.unsubscribe("wt-x");

    const viaFunctions = recordingTransport();
    const b = new TmuxClient(viaFunctions);
    void subscribeRaw(b, "wt-x", "%3", "#{pane_width}");
    void unsubscribe(b, "wt-x");

    for (const { sent } of [viaMethods, viaFunctions]) {
      expect(sent).toEqual([
        `refresh-client -B 'wt-x':'%3':'#{pane_width}'\n${sentinelOf(sent[0])}\n`,
        `refresh-client -B 'wt-x'\n${sentinelOf(sent[1])}\n`,
      ]);
      expect(sent.map(lineNumberOf)).toEqual([1, 2]);
    }
  });

  it.each(["", "%*", "@*", "%0", "@0", "@4294967295"])(
    "sends native scope %j with every colon in the format",
    (what) => {
      const transport = recordingTransport();
      const client = new TmuxClient(transport);
      void client.subscribeRaw("width", what, "#{?pane_active,yes:no,no}");
      expect(transport.sent[0].split("\n")[0]).toBe(
        `refresh-client -B 'width':'${what}':'#{?pane_active,yes:no,no}'`,
      );
    },
  );

  it.each(["", "a:b", "a b", "a\0b", null, 1])(
    "refuses the subscription name %j from methods and free functions before writing",
    async (value) => {
      const transport = recordingTransport();
      const client = new TmuxClient(transport);
      const name = value as string;
      const attempts = [
        client.subscribeRaw(name, "%3", "#{pane_width}"),
        client.unsubscribe(name),
        subscribeRaw(client, name, "%3", "#{pane_width}"),
        unsubscribe(client, name),
      ];
      expect(transport.sent).toEqual([]);
      await Promise.all(
        attempts.map((attempt) =>
          expect(attempt).rejects.toBeInstanceOf(TmuxInvalidCommandError),
        ),
      );
    },
  );

  it.each([
    ["%3\0", "#{pane_width}"],
    ["%3:other", "#{pane_width}"],
    ["%4294967296", "#{pane_width}"],
    ["@4294967296", "#{window_width}"],
    ["%*other", "#{pane_width}"],
    ["@-1", "#{window_width}"],
    ["pane", "#{pane_width}"],
    [null, "#{pane_width}"],
    ["%3", null],
    ["%3", 24],
    ["%3", "secret\0suffix"],
  ])(
    "refuses invalid subscription fields %j and %j before writing",
    async (scope, expression) => {
      const transport = recordingTransport();
      const client = new TmuxClient(transport);
      const what = scope as string;
      const format = expression as string;
      const attempts = [
        client.subscribeRaw("width", what, format),
        subscribeRaw(client, "width", what, format),
      ];
      expect(transport.sent).toEqual([]);
      await Promise.all(
        attempts.map((attempt) =>
          expect(attempt).rejects.toBeInstanceOf(TmuxInvalidCommandError),
        ),
      );
    },
  );
});

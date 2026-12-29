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

  it.each(["", "a:b", "a b", "a\0b"])(
    "refuses the subscription name %j from methods and free functions before writing",
    async (name) => {
      const transport = recordingTransport();
      const client = new TmuxClient(transport);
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
    ["%3", "secret\0suffix"],
  ])(
    "refuses invalid subscription fields %j and %j before writing",
    async (what, format) => {
      const transport = recordingTransport();
      const client = new TmuxClient(transport);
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

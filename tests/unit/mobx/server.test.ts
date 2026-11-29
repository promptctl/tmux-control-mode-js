// tests/unit/mobx/server.test.ts
// What the model sends tmux as observation starts and stops, and what it
// makes of tmux's reports and notifications — tmux-reactive-51u.s60.

import { autorun } from "mobx";
import { describe, expect, it } from "vitest";
import { TmuxClient } from "../../../src/client.js";
import { MockTmuxServer } from "../../../src/mock/server.js";
import { ServerModel } from "../../../src/mobx/server.js";
import type { TmuxMessage } from "../../../src/protocol/types.js";
import type {
  SendResult,
  TmuxTransport,
} from "../../../src/transport/types.js";
import { watchServerOptions } from "../../../src/watch-server.js";

const OWN_CLIENT =
  "100 attached,control-mode,ignore-size,no-detach-on-destroy,UTF-8 client-100";

// tmux's answers to the model's startup reads.
function replies(version: string) {
  return {
    respond: (command: string) => {
      if (command === `display-message -p "#{version}"`) {
        return { kind: "ok" as const, output: [version] };
      }
      if (
        command ===
        `display-message -p "#{client_pid} #{client_flags} #{client_name}"`
      ) {
        return { kind: "ok" as const, output: [OWN_CLIENT] };
      }
      if (command === `display-message -p '#{pid}'`) {
        return { kind: "ok" as const, output: ["4000"] };
      }
      return undefined;
    },
  };
}

/**
 * The mock's wire, held while `hold` is on: what tmux writes waits, in order,
 * for `release`, so a test can put a report between a command and its reply.
 */
class Gate implements TmuxTransport {
  private held: string[] | undefined;
  private readonly receivers: ((chunk: string) => void)[] = [];

  constructor(private readonly tmux: MockTmuxServer) {
    tmux.onData((chunk) => {
      if (this.held === undefined) this.deliver(chunk);
      else this.held.push(chunk);
    });
  }

  send(command: string): SendResult {
    return this.tmux.send(command);
  }
  onData(receiver: (chunk: string) => void): void {
    this.receivers.push(receiver);
  }
  onClose(callback: (reason?: string) => void): void {
    this.tmux.onClose(callback);
  }
  close(): void {
    this.tmux.close();
  }

  hold(): void {
    this.held = [];
  }
  release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const chunk of held) this.deliver(chunk);
  }

  private deliver(chunk: string): void {
    for (const receiver of this.receivers) receiver(chunk);
  }
}

// Every promise the mock's synchronous replies resolve has run.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function model(version = "3.8") {
  const tmux = new MockTmuxServer(replies(version));
  const gate = new Gate(tmux);
  const server = new ServerModel(new TmuxClient(gate, watchServerOptions));
  tmux.start();
  await settle();
  const subscriptions = () =>
    tmux.sentCommands.filter((command) =>
      command.startsWith("refresh-client -B"),
    );
  const report = (name: string, value: string) =>
    tmux.emit(subscriptionReport(name, value));
  return { tmux, gate, server, subscriptions, report };
}

function subscriptionReport(name: string, value: string): TmuxMessage {
  return {
    type: "subscription-changed",
    name,
    sessionId: -1,
    windowId: -1,
    windowIndex: -1,
    paneId: -1,
    value,
  };
}

// A report as tmux writes it: every field followed by a tab.
const fields = (...values: (string | number)[]): string =>
  values.map((value) => `${value}\t`).join("");

// Session $0 "main", window @0 with panes %0 (active) and %1.
const LISTING = fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1, "P", 1, 0);
// The model's own client, and one client on a terminal in $0, focused.
const CLIENTS = fields(
  ...[100, "client-100", "", "attached,control-mode,UTF-8", 0, 80, "", "", ""],
  ...[
    200,
    "/dev/ttys1",
    "/dev/ttys1",
    "attached,focused,UTF-8",
    0,
    80,
    24,
    "",
    "",
  ],
);

describe("the model's subscriptions", () => {
  it("opens one when a value is observed and closes it when none is", async () => {
    const { server, subscriptions } = await model();
    expect(subscriptions()).toEqual([]);

    const stop = autorun(() => void server.sessions);
    await settle();
    expect(subscriptions()).toEqual([
      expect.stringMatching(/^refresh-client -B 'mobx-listing\.1':'':'/),
    ]);
    expect(server.held).toEqual({
      subscriptions: [{ name: "mobx-listing.1", ids: [0] }],
      panes: [],
    });

    stop();
    await settle();
    expect(subscriptions().at(-1)).toBe("refresh-client -B 'mobx-listing.1'");
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
  });

  it("keeps one, and its value, when the value is observed again in the same task", async () => {
    const { server, subscriptions, report } = await model();
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const sent = subscriptions().length;

    stop();
    const again = autorun(() => void server.sessions);
    await settle();
    expect(subscriptions()).toHaveLength(sent);
    expect(server.sessions?.map((session) => session.name)).toEqual(["main"]);
    again();
  });

  it("reads a new id in a new generation, opened and the old closed in one line", async () => {
    const { server, subscriptions, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    const first = autorun(() => void server.pane(0)?.title);
    await settle();
    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    expect(subscriptions().slice(1)).toEqual([
      expect.stringMatching(/^refresh-client -B 'mobx-title\.1':'':'.*\|0\|/),
      expect.stringMatching(
        /^refresh-client -B 'mobx-title\.2':'':'.*\|0\|1\|.*' ; refresh-client -B 'mobx-title\.1'$/,
      ),
    ]);
    for (const stop of [listing, first, second]) stop();
  });

  it("takes a report of the closed generation, sent before its reply, for the ids still read", async () => {
    const { server, gate, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const first = autorun(() => void server.pane(0)?.title);
    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    report("mobx-title.1", fields(0, "vim", 1, "zsh"));

    // tmux writes a report of generation 1 before it reads the line that
    // closes it, so the report reaches the model after the reconcile.
    gate.hold();
    second();
    report("mobx-title.1", fields(0, "nvim", 1, "bash"));
    await settle();
    gate.release();
    await settle();

    expect(server.held.subscriptions).toContainEqual({
      name: "mobx-title.2",
      ids: [0],
    });
    expect(server.pane(0)?.title).toBe("nvim");
    expect(server.pane(1)?.title).toBeUndefined();
    listing();
    first();
  });

  it("sends nothing until something is observed", async () => {
    const { tmux } = await model();
    await settle();
    expect(
      tmux.sentCommands.filter((command) => command.includes("mobx-")),
    ).toEqual([]);
  });
});

describe("the model's values", () => {
  it("moves the focused pane at once on a pane switch, before any report", async () => {
    const { server, tmux, report } = await model();
    const focused: (number | undefined)[] = [];
    const stop = autorun(() => {
      const focus = server.focus;
      if (focus?.kind === "client") focused.push(focus.paneId);
    });
    await settle();
    report("mobx-clients.1", CLIENTS);
    report("mobx-listing.1", LISTING);
    expect(focused).toEqual([0]);

    tmux.emit({ type: "window-pane-changed", windowId: 0, paneId: 1 });
    expect(focused).toEqual([0, 1]);
    stop();
  });

  it("reads no focus, and no pane on screen, with only control clients", async () => {
    const { server, report } = await model();
    const stop = autorun(() => void [server.focus, server.panesOnScreen]);
    await settle();
    report(
      "mobx-clients.1",
      fields(
        100,
        "client-100",
        "",
        "attached,control-mode,UTF-8",
        0,
        80,
        "",
        "",
        "",
      ),
    );
    report("mobx-listing.1", LISTING);
    expect(server.focus).toEqual({ kind: "none" });
    expect(server.panesOnScreen).toEqual([]);
    expect(server.clients).toEqual([]);
    stop();
  });

  it("holds a failure for an unreadable report until a readable one", async () => {
    const { server, report } = await model();
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", "not a listing");
    expect(server.failures.get("listing")?.name).toBe("TmuxReplyFormatError");
    expect(server.sessions).toBeUndefined();

    report("mobx-listing.1", LISTING);
    expect(server.failures.has("listing")).toBe(false);
    expect(server.sessions).toHaveLength(1);
    stop();
  });

  it("closes, naming both versions, on a tmux older than it reads", async () => {
    const { server, tmux } = await model("3.3a");
    const stop = autorun(() => void server.sessions);
    await settle();
    expect(server.connection).toEqual({
      status: "closed",
      reason: "tmux-version",
      required: { major: 3, minor: 4 },
      actual: { major: 3, minor: 3 },
    });
    expect(
      tmux.sentCommands.filter((command) => command.includes("mobx-")),
    ).toEqual([]);
    stop();
  });

  it("reads the server's pid and version once, at startup", async () => {
    const { server } = await model();
    expect(server.pid).toBe(4000);
    expect(server.version).toEqual({ major: 3, minor: 8 });
  });
});

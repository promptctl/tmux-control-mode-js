// tests/unit/mobx/server.test.ts
// What the model sends tmux as observation starts and stops, and what it
// makes of tmux's reports and notifications — tmux-reactive-51u.s60.

import { autorun } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxClient } from "../../../src/client.js";
import { MockTmuxServer, type CommandReply } from "../../../src/mock/server.js";
import {
  CLIENTS as CLIENTS_FEED,
  fieldSpec,
  LISTING as LISTING_FEED,
  PANE_GEOMETRY,
  WINDOW_SIZE,
} from "../../../src/mobx/feeds.js";
import { ServerModel } from "../../../src/mobx/server.js";
import {
  displayMessageFormat,
  displayMessageOwnClient,
  displayMessageServerPid,
  displayMessageVersion,
  refreshClientSubscribe,
} from "../../../src/protocol/encoder.js";
import { windowLayoutFields } from "../../../src/protocol/layout.js";
import { layoutString, ONE_PANE, TWO_PANES } from "../../helpers/layout.js";
import type { TmuxMessage } from "../../../src/protocol/types.js";
import type {
  SendResult,
  TmuxTransport,
} from "../../../src/transport/types.js";
import { PaneStream } from "../../../src/window-terminal/engine/pane-stream.js";
import { watchServerOptions } from "../../../src/watch-server.js";

const OWN_CLIENT =
  "100 attached,control-mode,ignore-size,no-detach-on-destroy,UTF-8 client-100";

interface Scenario {
  readonly version?: string;
  /** An answer to a command before tmux's own; undefined leaves it to tmux. */
  readonly respond?: (command: string) => CommandReply | undefined;
}

// tmux's answers to the model's startup reads.
function replies({ version = "3.8", respond = () => undefined }: Scenario) {
  const startup = new Map<string, readonly string[]>([
    [displayMessageVersion(), [version]],
    [displayMessageOwnClient(), [OWN_CLIENT]],
    [displayMessageServerPid(), ["4000"]],
  ]);
  return {
    respond: (command: string): CommandReply | undefined => {
      const output = startup.get(command);
      return (
        respond(command) ??
        (output === undefined ? undefined : { kind: "ok", output })
      );
    },
  };
}

/**
 * The mock's wire. While `hold` is on, what tmux writes waits, in order and
 * in the reads `cut` divides it into, for `release`, so a test can put a
 * report between a command and its reply. While `stall` is on, tmux reads
 * nothing written, so a test can put a notification before a line's reply.
 */
class Gate implements TmuxTransport {
  /** Whether the wire refuses a command, as a transport not closing can. */
  refuses: (command: string) => boolean = () => false;
  /**
   * A command tmux waits on, as on `wait-for`: it answers it at once, and
   * reads nothing written after it until `resume`.
   */
  waits: (command: string) => boolean = () => false;
  /** Every command line written, without its sentinel, in order. */
  readonly lines: string[] = [];
  // Each read held, as the writes tmux made in it.
  private held: string[][] | undefined;
  private unread: string[] | undefined;
  private readonly receivers: ((chunk: string) => void)[] = [];

  constructor(private readonly tmux: MockTmuxServer) {
    tmux.onData((chunk) => {
      if (this.held === undefined) this.deliver(chunk);
      else this.held[this.held.length - 1].push(chunk);
    });
  }

  send(written: string): SendResult {
    if (this.refuses(written)) {
      return { ok: false, reason: "write failed", closing: false };
    }
    const end = written.indexOf("\n") + 1;
    const line = written.slice(0, end - 1);
    this.lines.push(line);
    if (this.unread !== undefined) {
      this.unread.push(written);
      return { ok: true };
    }
    if (!this.waits(line)) return this.tmux.send(written);
    this.unread = [written.slice(end)];
    return this.tmux.send(written.slice(0, end));
  }

  stall(): void {
    this.unread = [];
  }
  /** tmux reads all written while it stalled, or waited. */
  resume(): void {
    const unread = this.unread ?? [];
    this.unread = undefined;
    for (const written of unread) this.tmux.send(written);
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
    this.held = [[]];
  }
  /** What tmux writes from now on is held as a read of its own. */
  cut(): void {
    this.held?.push([]);
  }
  /**
   * Deliver the first `reads` reads held, each as one read, holding on to
   * the rest; or every read held.
   */
  release(reads?: number): void {
    const held = this.held ?? [];
    const released = held.splice(0, reads ?? held.length);
    if (held.length === 0) this.held = undefined;
    for (const read of released) this.deliver(read.join(""));
  }

  private deliver(chunk: string): void {
    for (const receiver of this.receivers) receiver(chunk);
  }
}

// Every promise the mock's synchronous replies resolve has run.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function model(scenario: Scenario = {}) {
  const tmux = new MockTmuxServer(replies(scenario));
  const gate = new Gate(tmux);
  const server = new ServerModel(new TmuxClient(gate, watchServerOptions));
  tmux.start();
  await settle();
  const subscriptions = () =>
    gate.lines.filter((line) => line.startsWith("refresh-client -B"));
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

// A read of a held generation: the line that adds it again and reads it
// once, and the command of it whose reply is the value.
const readOf = (name: string, format: string) => {
  const display = displayMessageFormat(format);
  return {
    line: `${refreshClientSubscribe(name, "", format)} ; ${display}`,
    display,
  };
};
const LISTING_READ = readOf("mobx-listing.1", LISTING_FEED.format([0]));
const CLIENTS_READ = readOf("mobx-clients.1", CLIENTS_FEED.format([0]));

// tmux's notice that window @`windowId` is laid out as `layout`.
const layoutChange = (windowId: number, layout: string): TmuxMessage => ({
  type: "layout-change",
  windowId,
  ...windowLayoutFields(layout, layout, "*"),
});

// A report as tmux writes it: every field followed by a tab.
const fields = (...values: (string | number)[]): string =>
  values.map((value) => `${value}\t`).join("");

// Session $0 "main", window @0 with panes %0 (active) and %1.
const LISTING_RECORDS = ["S", 0, "main", "W", 0, 0, 1, "P", 0, 1, "P", 1, 0];
const LISTING = fields(...LISTING_RECORDS);
// A client's record in the clients report: pid, name, tty, flags, session,
// window, width, height and the view's offset.
const OWN = [
  100,
  "client-100",
  "",
  "attached,control-mode,UTF-8",
  0,
  0,
  80,
  "",
  "",
  "",
];
const terminal = (window: number, height: number | "" = 24) => [
  ...[200, "/dev/ttys1", "/dev/ttys1", "attached,focused,UTF-8", 0, window],
  ...[80, height, "", ""],
];
// The model's own client, and one client on a terminal in $0, focused.
const CLIENTS = fields(...OWN, ...terminal(0));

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

  it("takes the first report of a new generation that reaches the model with its reply", async () => {
    const { server, gate, report } = await model();
    gate.hold();
    const stop = autorun(() => void server.sessions);
    await settle();
    // tmux's timer reports the new subscription right after the reply, and
    // the two reach the model in one read.
    report("mobx-listing.1", LISTING);
    gate.release();
    await settle();

    expect(server.held.subscriptions).toEqual([
      { name: "mobx-listing.1", ids: [0] },
    ]);
    expect(server.sessions?.map((session) => session.name)).toEqual(["main"]);
    stop();
  });

  it("keeps what tmux reports for an id no longer observed while its line is out, for its next observer", async () => {
    const { server, gate, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    gate.hold();
    const first = autorun(() => void server.pane(0)?.geometry);
    await settle();
    first();
    await settle();
    // One read brings the reply and the first report, and in the same task
    // the geometry is observed again.
    report("mobx-geometry.1", fields(0, 0, 0, 80, 24));
    gate.release();
    const second = autorun(() => void server.pane(0)?.geometry);
    await settle();
    expect(server.pane(0)?.geometry).toEqual({
      paneId: 0,
      x: 0,
      y: 0,
      width: 80,
      height: 24,
    });
    second();
    listing();
  });

  it("reads an id observed again from the generation still held, and nothing once tmux holds one without it", async () => {
    const { server, gate, subscriptions, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const first = autorun(() => void server.pane(0)?.title);
    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    report("mobx-title.1", fields(0, "vim", 1, "zsh"));

    // The line that closes generation 1 for %1 is out when %1 is observed
    // again: tmux still reports %1 until it runs that line.
    gate.hold();
    second();
    await settle();
    const again = autorun(() => void server.pane(1)?.title);
    expect(server.pane(1)?.title).toBe("zsh");
    gate.release();
    await settle();
    expect(server.held.subscriptions).toContainEqual({
      name: "mobx-title.3",
      ids: [0, 1],
    });
    expect(server.pane(1)?.title).toBeUndefined();

    report("mobx-title.3", fields(0, "vim", 1, "bash"));
    expect(server.pane(1)?.title).toBe("bash");
    expect(subscriptions().at(-1)).toMatch(
      / ; refresh-client -B 'mobx-title\.2'$/,
    );
    for (const stop of [listing, first, again]) stop();
  });

  it("sends nothing until something is observed", async () => {
    const { tmux } = await model();
    await settle();
    expect(
      tmux.sentCommands.filter((command) => command.includes("mobx-")),
    ).toEqual([]);
  });
});

describe("a subscription tmux refuses", () => {
  it("leaves tmux's generation held, asks again only once what is observed changes, and is moot once it no longer differs", async () => {
    const refuse = (command: string): CommandReply | undefined =>
      command.startsWith("refresh-client -B 'mobx-title.2'")
        ? { kind: "error", output: ["too many subscriptions"] }
        : undefined;
    const { server, subscriptions, report } = await model({ respond: refuse });
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const first = autorun(() => void server.pane(0)?.title);
    await settle();
    report("mobx-title.1", fields(0, "vim"));

    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    await settle();
    const sent = subscriptions().length;
    expect(server.failures.get("title")?.message).toBe(
      "too many subscriptions",
    );
    expect(server.held.subscriptions).toContainEqual({
      name: "mobx-title.1",
      ids: [0],
    });
    expect(server.pane(0)?.title).toBe("vim");

    second();
    await settle();
    expect(subscriptions()).toHaveLength(sent);
    expect(server.failures.has("title")).toBe(false);
    listing();
    first();
  });
});

describe("a line tmux refuses, sent while more was observed", () => {
  it("sends what was observed while it was out", async () => {
    const refuse = (command: string): CommandReply | undefined =>
      command.startsWith("refresh-client -B 'mobx-title.2'")
        ? { kind: "error", output: ["too many subscriptions"] }
        : undefined;
    const { server, gate, subscriptions, report } = await model({
      respond: refuse,
    });
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", fields(...LISTING_RECORDS, "P", 2, 0));
    const first = autorun(() => void server.pane(0)?.title);
    await settle();

    gate.hold();
    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    const third = autorun(() => void server.pane(2)?.title);
    await settle();
    gate.release();
    await settle();

    expect(subscriptions().at(-1)).toMatch(
      /^refresh-client -B 'mobx-title\.3':'':'.*\|0\|1\|2\|.*' ; refresh-client -B 'mobx-title\.1'$/,
    );
    expect(server.held.subscriptions).toContainEqual({
      name: "mobx-title.3",
      ids: [0, 1, 2],
    });
    expect(server.failures.has("title")).toBe(false);
    for (const stop of [listing, first, second, third]) stop();
  });

  it("lists a line its live connection could not send as the feed's failure", async () => {
    const { server, gate } = await model();
    gate.refuses = (command) => command.includes("mobx-listing.1");
    const listing = autorun(() => void server.sessions);
    await settle();

    expect(server.connection.status).toBe("ready");
    expect(server.failures.get("listing")?.message).toContain("write failed");
    listing();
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
    report("mobx-clients.1", fields(...OWN));
    report("mobx-listing.1", LISTING);
    expect(server.focus).toEqual({ kind: "none" });
    expect(server.panesOnScreen).toEqual([]);
    expect(server.clients).toEqual([]);
    stop();
  });

  it("reads its clients again when a switch moves what one shows, and places no pane until they show the new window", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ.display
          ? { kind: "ok", output: [fields(...OWN, ...terminal(1))] }
          : undefined,
    });
    const onScreen = () => server.panesOnScreen?.map((pane) => pane.id);
    // The new window's size and its pane's geometry are held before the
    // switch, so only the clients' view can keep its pane off the screen.
    const stop = autorun(
      () =>
        void [
          server.panesOnScreen,
          server.window(1)?.width,
          server.pane(1)?.geometry,
        ],
    );
    await settle();
    // $0 with its current window @0 (%0), and @1 (%1).
    report(
      "mobx-listing.1",
      fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1, "W", 1, 1, 0, "P", 1, 1),
    );
    report("mobx-clients.1", fields(...OWN, ...terminal(0)));
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    report("mobx-window-size.1", fields(0, 80, 23, 0, 1, 80, 23, 0));
    report("mobx-geometry.1", fields(0, 0, 0, 80, 23, 1, 0, 0, 80, 23));
    expect(onScreen()).toEqual([0]);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.hold();
    await settle();
    expect(
      gate.lines.filter((line) => line === CLIENTS_READ.line),
    ).toHaveLength(1);
    expect(onScreen()).toBeUndefined();
    expect(server.focus).toMatchObject({ kind: "client", cell: undefined });
    gate.release();
    await settle();
    expect(onScreen()).toEqual([1]);
    stop();
  });

  it("reads no clients for a switch in a session none of them shows", async () => {
    const { tmux, gate, server, report } = await model();
    const stop = autorun(() => void server.clients);
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "other", "W", 1, 0, 1, "P", 2, 1),
    );
    report("mobx-clients.1", CLIENTS);

    tmux.emit({ type: "session-window-changed", sessionId: 1, windowId: 1 });
    await settle();
    expect(gate.lines.filter((line) => line === CLIENTS_READ.line)).toEqual([]);
    stop();
  });

  it("shows nothing on a client whose terminal tmux has not started", async () => {
    const { server, report } = await model();
    const stop = autorun(() => void [server.panesOnScreen, server.focus]);
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", fields(...OWN, ...terminal(0, "")));
    expect(server.panesOnScreen).toEqual([]);
    expect(server.focus).toMatchObject({
      kind: "client",
      paneId: 0,
      cell: null,
    });
    expect(server.clients?.[0]).toMatchObject({
      kind: "terminal",
      height: null,
    });
    stop();
  });

  it("reads its clients again when tmux moves one to another session, and moves it", async () => {
    const moved = [200, "/dev/ttys1", "/dev/ttys1", "attached,focused,UTF-8"];
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ.display
          ? {
              kind: "ok",
              output: [fields(...OWN, ...moved, 1, 1, 80, 24, "", "")],
            }
          : undefined,
    });
    const stop = autorun(
      () => void [server.sessions, server.clients?.[0]?.session],
    );
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "other", "W", 1, 0, 1, "P", 2, 1),
    );
    report("mobx-clients.1", CLIENTS);
    expect(server.clients?.[0]?.session?.name).toBe("main");

    tmux.emit({
      type: "client-session-changed",
      clientName: "/dev/ttys1",
      sessionId: 1,
      name: "other",
    });
    await settle();
    expect(
      gate.lines.filter((line) => line === CLIENTS_READ.line),
    ).toHaveLength(1);
    expect(gate.lines).not.toContain(LISTING_READ.line);
    expect(server.clients?.[0]?.session?.name).toBe("other");
    stop();
  });

  it("reads the listing too when tmux moves a client to a session it has not reported", async () => {
    const { server, tmux, gate, report } = await model();
    const stop = autorun(
      () => void [server.sessions, server.clients?.[0]?.session],
    );
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);

    tmux.emit({
      type: "client-session-changed",
      clientName: "/dev/ttys1",
      sessionId: 1,
      name: "new",
    });
    await settle();
    const reads = gate.lines.filter(
      (line) => line === LISTING_READ.line || line === CLIENTS_READ.line,
    );
    expect(reads.sort()).toEqual([CLIENTS_READ.line, LISTING_READ.line].sort());
    stop();
  });

  it("reads the listing at once when a switch names a window it has not reported, and focuses its pane", async () => {
    const read = LISTING_READ;
    // tmux's listing once window @1, holding %2, is made and current, and
    // its client, which now shows it.
    const made = new Map<string, string>([
      [read.display, fields(...LISTING_RECORDS, "W", 1, 1, 1, "P", 2, 1)],
      [CLIENTS_READ.display, fields(...OWN, ...terminal(1))],
    ]);
    const { server, tmux, gate, report } = await model({
      respond: (command) => {
        const output = made.get(command);
        return output === undefined
          ? undefined
          : { kind: "ok", output: [output] };
      },
    });
    const focused: (number | undefined)[] = [];
    const stop = autorun(() => {
      const focus = server.focus;
      focused.push(focus?.kind === "client" ? focus.paneId : undefined);
    });
    await settle();
    report("mobx-clients.1", CLIENTS);
    report("mobx-listing.1", LISTING);
    expect(focused.at(-1)).toBe(0);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    await settle();
    expect(gate.lines.filter((line) => line === read.line)).toHaveLength(1);
    // Straight from the old pane to the new: the listing never named a
    // window it lacked.
    expect(focused.slice(focused.lastIndexOf(0))).toEqual([0, 2]);
    stop();
  });

  it("writes a read where tmux wrote it, so a report tmux sent after it replaces it", async () => {
    const read = LISTING_READ;
    const made = fields(...LISTING_RECORDS, "W", 1, 1, 1, "P", 2, 1);
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === read.display ? { kind: "ok", output: [made] } : undefined,
    });
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    // The read's reply, then a report tmux wrote after it: window @1
    // already closed again.
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.hold();
    await settle();
    report("mobx-listing.1", LISTING);
    gate.release();
    await settle();

    expect(gate.lines.filter((line) => line === read.line)).toHaveLength(1);
    expect(server.window(1)).toBeUndefined();
    expect(server.session(0)?.currentWindow?.id).toBe(0);
    stop();
  });

  it("reads once for notifications heard together, and again for one tmux wrote after the read", async () => {
    const read = LISTING_READ;
    const { server, tmux, gate, report } = await model();
    const reads = () => gate.lines.filter((line) => line === read.line).length;
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 2 });
    gate.hold();
    await settle();
    expect(reads()).toBe(1);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 3 });
    await settle();
    expect(reads()).toBe(1);
    gate.release();
    await settle();
    expect(reads()).toBe(2);
    stop();
  });

  it("lists a read of the listing its live connection could not send, until tmux next reports the listing", async () => {
    const { server, tmux, gate, report } = await model();
    // The wire line is the command and the sentinel after it.
    gate.refuses = (written) => written.startsWith(LISTING_READ.line);
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    await settle();
    expect(server.failures.get("listing read")?.message).toContain(
      "write failed",
    );

    report("mobx-listing.1", LISTING);
    expect(server.failures.has("listing read")).toBe(false);
    stop();
  });

  it("lists a read whose reply it cannot read as the read's failure, naming its command", async () => {
    const { server, tmux, report } = await model({
      respond: (command) =>
        command === LISTING_READ.display
          ? { kind: "ok", output: ["not a listing"] }
          : undefined,
    });
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    await settle();
    expect(server.failures.has("listing report")).toBe(false);
    expect(server.failures.get("listing read")).toMatchObject({
      command: LISTING_READ.display,
    });
    stop();
  });

  it("reads its panes' geometry again as tmux's layout notice arrives, and holds tmux's geometry, not the layout's cell", async () => {
    const read = readOf(
      "mobx-geometry.1",
      fieldSpec(PANE_GEOMETRY).format([0]),
    );
    // With pane-border-status top, tmux puts %0 a row below its cell and a
    // row shorter.
    const after = fields(0, 0, 1, 40, 23);
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === read.display ? { kind: "ok", output: [after] } : undefined,
    });
    const stop = autorun(() => void server.pane(0)?.geometry);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-geometry.1", fields(0, 0, 1, 80, 23));

    tmux.emit(layoutChange(0, TWO_PANES));
    await settle();
    expect(gate.lines.filter((line) => line === read.line)).toHaveLength(1);
    expect(server.pane(0)?.geometry).toEqual({
      paneId: 0,
      x: 0,
      y: 1,
      width: 40,
      height: 23,
    });

    // A window none of whose panes it reads is not read for.
    tmux.emit(layoutChange(5, layoutString("80x24,0,0,9")));
    await settle();
    expect(
      gate.lines.filter((line) => / ; display-message -p /.test(line)),
    ).toEqual([read.line]);
    stop();
  });

  it("reads its window's size and zoom again as tmux's layout notice arrives, readable or not", async () => {
    const read = readOf(
      "mobx-window-size.1",
      fieldSpec(WINDOW_SIZE).format([0]),
    );
    const { server, tmux, gate, report } = await model();
    const reads = () => gate.lines.filter((line) => line === read.line).length;
    const stop = autorun(() => void server.window(0)?.zoomed);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-window-size.1", fields(0, 80, 24, 0));

    tmux.emit(layoutChange(0, TWO_PANES));
    await settle();
    expect(reads()).toBe(1);
    tmux.emit(layoutChange(0, "80x24"));
    await settle();
    expect(reads()).toBe(2);
    stop();
  });

  it("lists a window's layout it cannot read until tmux sends one it can, or the window is gone", async () => {
    const { server, tmux, report } = await model();
    const stop = autorun(() => void [server.failures, server.sessions]);
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "W", 3, 1, 0, "P", 3, 1),
    );
    tmux.emit(layoutChange(3, "80x24"));
    expect(server.failures.get("layout @3")?.message).toContain("@3");

    tmux.emit(layoutChange(3, ONE_PANE));
    expect(server.failures.has("layout @3")).toBe(false);

    tmux.emit(layoutChange(3, "80x24"));
    expect(server.failures.has("layout @3")).toBe(true);
    report("mobx-listing.1", LISTING);
    expect(server.failures.has("layout @3")).toBe(false);
    stop();
  });

  it("clears a value whose id a report leaves out", async () => {
    const { server, report } = await model();
    const stop = autorun(
      () => void [server.pane(0)?.title, server.pane(1)?.title],
    );
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-title.1", fields(0, "vim", 1, "zsh"));
    expect(server.pane(1)?.title).toBe("zsh");

    report("mobx-title.1", fields(0, "vim"));
    expect(server.pane(0)?.title).toBe("vim");
    expect(server.pane(1)?.title).toBeUndefined();
    stop();
  });

  it("knows nothing from an unreadable report, and holds its failure until a readable one", async () => {
    const { server, report } = await model();
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-listing.1", "not a listing");
    expect(server.failures.get("listing report")?.name).toBe(
      "TmuxReplyFormatError",
    );
    expect(server.sessions).toBeUndefined();

    report("mobx-listing.1", LISTING);
    expect(server.failures.has("listing report")).toBe(false);
    expect(server.sessions).toHaveLength(1);
    stop();
  });

  it("lists a report of a generation it does not hold as the feed's failure, until tmux next reports the one it holds", async () => {
    const { server, report } = await model();
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-listing.2", LISTING);
    expect(server.failures.get("listing report")?.message).toBe(
      "tmux reported mobx-listing.2, which the feed does not hold",
    );
    expect(server.sessions).toHaveLength(1);

    report("mobx-listing.1", LISTING);
    expect(server.failures.has("listing report")).toBe(false);
    stop();
  });

  it("opens nothing for a value read outside a reaction", async () => {
    const { server, tmux } = await model();
    void [server.sessions, server.clients, server.focus, server.panesOnScreen];
    await settle();
    expect(
      tmux.sentCommands.filter((command) => command.includes("mobx-")),
    ).toEqual([]);
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
  });
});

describe("what the model hears, in the order tmux wrote it", () => {
  // tmux's listing once window @1, holding %2, is made and current.
  const MADE = fields(...LISTING_RECORDS, "W", 1, 1, 1, "P", 2, 1);
  const answersRead = (command: string): CommandReply | undefined =>
    command === LISTING_READ.display
      ? { kind: "ok", output: [MADE] }
      : undefined;

  // A model observing the listing, reported. `want` has tmux switch $0 to
  // @1, which the listing lacks, so the next reconcile reads the listing.
  async function observing() {
    const parts = await model({ respond: answersRead });
    const stop = autorun(() => void parts.server.sessions);
    await settle();
    parts.report("mobx-listing.1", LISTING);
    const want = () =>
      parts.tmux.emit({
        type: "session-window-changed",
        sessionId: 0,
        windowId: 1,
      });
    const reads = () =>
      parts.gate.lines.filter((line) => line === LISTING_READ.line).length;
    return { ...parts, stop, want, reads };
  }

  it("writes a notification tmux sent after a read's reply over the read, and reads no more", async () => {
    const { server, tmux, gate, stop, want, reads } = await observing();
    want();
    gate.hold();
    await settle();
    // tmux switches back to @0 after it answered the read.
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 0 });
    gate.release();
    await settle();

    expect(server.window(1)).toBeDefined();
    expect(server.session(0)?.currentWindow?.id).toBe(0);
    expect(reads()).toBe(1);
    stop();
  });

  it("writes a read's reply over a notification tmux sent before it, and reads no more", async () => {
    const { server, tmux, gate, stop, want, reads } = await observing();
    want();
    gate.stall();
    await settle();
    // While the read waits for tmux, tmux makes %1 active and switches to
    // @1 again, each heard before the read's reply.
    tmux.emit({ type: "window-pane-changed", windowId: 0, paneId: 1 });
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    expect(server.window(0)?.activePane?.id).toBe(1);
    gate.resume();
    await settle();

    expect(server.window(0)?.activePane?.id).toBe(0);
    expect(server.window(1)).toBeDefined();
    expect(reads()).toBe(1);
    stop();
  });

  it("writes a read where tmux answered it, so a report before the line's end replaces it", async () => {
    const { server, gate, report, stop, want } = await observing();
    const seen: boolean[] = [];
    const watch = autorun(() => seen.push(server.window(1) !== undefined));
    // tmux reads the line's end only once it has reported the listing.
    gate.waits = (line) => line === LISTING_READ.line;
    want();
    await settle();
    report("mobx-listing.1", LISTING);
    gate.resume();
    await settle();

    expect(seen).toEqual([false, true, false]);
    expect(server.window(1)).toBeUndefined();
    watch();
    stop();
  });

  it("writes the first report of a generation tmux sent before the end of the line that opened it", async () => {
    const { server, gate, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    gate.waits = (line) => line.startsWith("refresh-client -B 'mobx-title.1'");
    const title = autorun(() => void server.pane(0)?.title);
    await settle();
    report("mobx-title.1", fields(0, "vim"));

    expect(server.pane(0)?.title).toBe("vim");
    gate.resume();
    await settle();
    expect(server.pane(0)?.title).toBe("vim");
    listing();
    title();
  });

  it("runs a reaction once for the reports of one read", async () => {
    const { server, gate, report } = await model();
    let runs = 0;
    const stop = autorun(() => {
      runs += 1;
      void [server.sessions, server.clients];
    });
    await settle();
    const before = runs;
    gate.hold();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);
    gate.release();

    expect(runs).toBe(before + 1);
    expect(server.clients?.[0]?.session?.name).toBe("main");
    stop();
  });

  it("applies the replies to one reconcile's lines together, with a report tmux sent between them in its place", async () => {
    // tmux's listing with session $1 made, and the client moved to it.
    const listed = (name: string) =>
      fields(...LISTING_RECORDS, "S", 1, name, "W", 1, 0, 1, "P", 2, 1);
    const moved = [200, "/dev/ttys1", "/dev/ttys1", "attached,focused,UTF-8"];
    const answers = new Map<string, string>([
      [LISTING_READ.display, listed("new")],
      [CLIENTS_READ.display, fields(...OWN, ...moved, 1, 1, 80, 24, "", "")],
    ]);
    const { server, tmux, gate, report } = await model({
      respond: (command) => {
        const output = answers.get(command);
        return output === undefined
          ? undefined
          : { kind: "ok", output: [output] };
      },
    });
    const seen: [string | undefined, number | undefined][] = [];
    const stop = autorun(() =>
      seen.push([server.session(1)?.name, server.clients?.[0]?.session?.id]),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);
    seen.length = 0;

    // tmux moves the client to a session the model has not heard of, so the
    // reconcile reads the listing and the clients. tmux answers the
    // listing's read, reports the listing, then answers the clients' read,
    // each in a read of its own.
    gate.waits = (line) => line === LISTING_READ.line;
    tmux.emit({
      type: "client-session-changed",
      clientName: "/dev/ttys1",
      sessionId: 1,
      name: "new",
    });
    gate.hold();
    await settle();
    gate.cut();
    report("mobx-listing.1", listed("renamed"));
    gate.cut();
    gate.resume();
    gate.release(2);
    expect(seen).toEqual([]);
    gate.release();
    await settle();

    expect(seen).toEqual([["renamed", 1]]);
    stop();
  });

  it("hears tmux's reports while a command of its connection waits", async () => {
    const { server, gate, report } = await model();
    const stop = autorun(() => void server.sessions);
    await settle();
    // tmux answers `wait-for` at once, and ends its line only once another
    // client signals the channel.
    gate.waits = (line) => line === "wait-for done";
    let done = false;
    void server.client.execute("wait-for done").then(() => (done = true));
    await settle();

    report("mobx-listing.1", LISTING);
    expect(server.sessions?.map((session) => session.name)).toEqual(["main"]);
    expect(done).toBe(false);
    gate.resume();
    await settle();
    expect(done).toBe(true);
    stop();
  });
});

describe("the model's connection", () => {
  it("closes, naming both versions, on a tmux older than it reads", async () => {
    const { server, tmux } = await model({ version: "3.3a" });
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

  it("closes, with the error, when a startup read fails", async () => {
    const { server } = await model({
      respond: (command) =>
        command === displayMessageServerPid()
          ? { kind: "error", output: ["no pid"] }
          : undefined,
    });
    expect(server.connection).toEqual({
      status: "closed",
      reason: "startup",
      error: expect.objectContaining({ message: "no pid" }),
    });
    expect(server.client.connectionState.status).toBe("closed");
  });

  it("reads the server's pid and version once, at startup", async () => {
    const { server } = await model();
    expect(server.pid).toBe(4000);
    expect(server.version).toEqual({ major: 3, minor: 8 });
  });

  it("lists no failure once closed with a line tmux had not answered", async () => {
    const { server, gate } = await model();
    const stop = autorun(() => void server.failures);
    gate.hold();
    const listing = autorun(() => void server.sessions);
    await settle();
    server.dispose();
    await settle();
    expect(server.failures).toEqual(new Map());
    listing();
    stop();
  });

  it("reads nothing and holds nothing once disposed", async () => {
    const { server, report } = await model();
    const seen: (number | undefined)[] = [];
    const stop = autorun(() => void seen.push(server.sessions?.length));
    await settle();
    report("mobx-listing.1", LISTING);

    server.dispose();
    expect(server.connection).toEqual({ status: "closed", reason: "disposed" });
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
    expect(seen).toEqual([undefined, 1, undefined]);
    stop();
  });
});

describe("a pane's screen", () => {
  afterEach(() => vi.restoreAllMocks());

  it("holds a drawing that cannot start as the screen's failure while it is observed", async () => {
    vi.spyOn(PaneStream.prototype, "attach").mockImplementation(() => {
      throw new Error("no terminal");
    });
    const { server, tmux, report } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(() => void server.pane(0)?.content?.screen.rows);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    expect(server.failures.get("screen %0")?.message).toBe("no terminal");
    expect(server.pane(0)?.content?.screen.rows).toBeUndefined();

    stop();
    await settle();
    expect(server.failures.has("screen %0")).toBe(false);
  });
  it("stops a pane's screen as the listing drops the pane", async () => {
    const { server, tmux, report } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(() => void server.pane(1)?.content?.screen.rows);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    expect(server.held.panes).toEqual([1]);

    report("mobx-listing.1", fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1));
    expect(server.held.panes).toEqual([]);
    stop();
  });
});

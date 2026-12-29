// tests/unit/mobx/server.test.ts
// What the model sends tmux as observation starts and stops, and what it
// makes of tmux's reports and notifications — tmux-reactive-51u.s60.

import { autorun, computed, reaction, runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxClient } from "../../../src/client.js";
import { bindOrigin } from "../../../src/pane-origin.js";
import { MockTmuxServer, type CommandReply } from "../../../src/mock/server.js";
import {
  CLIENTS as CLIENTS_FEED,
  fieldSpec,
  LISTING as LISTING_FEED,
  PANE_GEOMETRY,
  WINDOW_LAYOUT,
} from "../../../src/mobx/feeds.js";
import { watchValue, type ModelTraceEvent } from "../../../src/mobx/index.js";
import { ServerModel } from "../../../src/mobx/server.js";
import {
  displayMessageFormat,
  displayMessageOwnClient,
  displayMessageServerPid,
  displayMessageVersion,
} from "../../../src/protocol/encoder.js";
import { windowLayoutFields } from "../../../src/protocol/layout.js";
import { layoutString, ONE_PANE, TWO_PANES } from "../../helpers/layout.js";
import type { TmuxMessage } from "../../../src/protocol/types.js";
import type {
  SendResult,
  TmuxTransport,
  TransportClose,
} from "../../../src/transport/types.js";
import { PaneStream } from "../../../src/window-terminal/engine/pane-stream.js";
import { SEED_STATE_FORMAT } from "../../../src/window-terminal/engine/seed-builder.js";
import * as watchers from "../../../src/watch-server.js";
import { watchServerOptions } from "../../../src/watch-server.js";
import { seedCaptureFooter } from "../../helpers/seed-state.js";

const OWN_CLIENT =
  "100\tattached,control-mode,ignore-size,no-detach-on-destroy,UTF-8\tclient-100\t";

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

// How a test cuts what tmux wrote into the chunks the client reads.
type Cut = (written: readonly string[]) => readonly string[];
const asWritten: Cut = (written) => written;
const together: Cut = (written) => [written.join("")];
// Each reply block a chunk of its own, with what tmux wrote before it.
const blockByBlock: Cut = (written) =>
  written
    .join("")
    .split(/(?<=^%(?:end|error) [^\n]*\n)/m)
    .filter((chunk) => chunk !== "");

/**
 * The mock's wire, held while `hold` is on: what tmux writes waits, in order,
 * for `pass` or `release`, so a test can put a report between a command and
 * its reply, and cut tmux's output into chunks as it likes.
 */
class Gate implements TmuxTransport {
  /** Whether the wire refuses a command, as a transport not closing can. */
  refuses: (command: string) => boolean = () => false;
  /** Pass held input inside the next send, before tmux answers it. */
  passOnSend: Cut | undefined;
  /** Each command line the client wrote, without the sentinel after it. */
  readonly lines: string[] = [];
  private held: string[] | undefined;
  private readonly receivers: ((chunk: string) => void)[] = [];
  // What waits for the chunk being delivered: a transport never hands the
  // client a chunk inside another.
  private readonly waiting: string[] = [];
  private delivering = false;

  constructor(private readonly tmux: MockTmuxServer) {
    tmux.onData((chunk) => {
      if (this.held === undefined) this.deliver([chunk]);
      else this.held.push(chunk);
    });
  }

  send(command: string): SendResult {
    if (this.refuses(command)) {
      return { ok: false, reason: "write failed", closing: false };
    }
    this.lines.push(command.slice(0, command.indexOf("\n")));
    if (this.passOnSend) {
      const cut = this.passOnSend;
      this.passOnSend = undefined;
      this.pass(cut);
    }
    return this.tmux.send(command);
  }
  onData(receiver: (chunk: string) => void): void {
    this.receivers.push(receiver);
  }
  onClose(callback: (end: TransportClose) => void): void {
    this.tmux.onClose(callback);
  }
  close(): void {
    this.tmux.close();
  }

  hold(): void {
    this.held = [];
  }
  /** Deliver what is held, cut by `cut`, and hold what tmux writes next. */
  pass(cut: Cut = asWritten): void {
    const held = this.held ?? [];
    this.held = [];
    this.deliver(cut(held));
  }
  /** Deliver the chunk held last, as if tmux wrote it first, and hold the
   *  rest. */
  overtake(): void {
    const held = this.held ?? [];
    this.held = held.slice(0, -1);
    this.deliver(held.slice(-1));
  }
  /** Deliver what is held, cut by `cut`, and hold nothing more. */
  release(cut: Cut = asWritten): void {
    const held = this.held ?? [];
    this.held = undefined;
    this.deliver(cut(held));
  }

  private deliver(chunks: readonly string[]): void {
    this.waiting.push(...chunks);
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (
        let chunk = this.waiting.shift();
        chunk !== undefined;
        chunk = this.waiting.shift()
      ) {
        for (const receiver of this.receivers) receiver(chunk);
      }
    } finally {
      this.delivering = false;
    }
  }
}

// Every promise the mock's synchronous replies resolve has run.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
// And a terminal has parsed what was written to it.
const ticks = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await settle();
};

async function model(scenario: Scenario = {}) {
  const tmux = new MockTmuxServer(replies(scenario));
  const gate = new Gate(tmux);
  const server = new ServerModel(new TmuxClient(gate, watchServerOptions), {});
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
    sessionId: null,
    windowId: null,
    windowIndex: null,
    paneId: null,
    value,
  };
}

// The command of a read that reads its format once, after adding the held
// generation again.
const readOf = (format: string): string => displayMessageFormat(format);
const LISTING_READ = readOf(LISTING_FEED.format([0]));
const CLIENTS_READ = readOf(CLIENTS_FEED.format([0]));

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
const firstWindow = (active: 0 | 1, index = 0) => [
  "S",
  0,
  "main",
  "W",
  0,
  index,
  active,
  "P",
  0,
  1,
  "P",
  1,
  0,
];
const LISTING_RECORDS = firstWindow(1);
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
const terminal = (window: number, height: number | "" = 24, session = 0) => [
  ...[
    200,
    "/dev/ttys1",
    "/dev/ttys1",
    "attached,focused,UTF-8",
    session,
    window,
  ],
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
    const { server, gate, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    const first = autorun(() => void server.pane(0)?.title);
    await settle();
    const second = autorun(() => void server.pane(1)?.title);
    await settle();
    expect(gate.lines.filter((line) => line.includes("mobx-title"))).toEqual([
      expect.stringMatching(/^refresh-client -B 'mobx-title\.1':'':'.*\|0\|/),
      expect.stringMatching(
        /^refresh-client -B 'mobx-title\.2':'':'.*\|0\|1\|.*' ; refresh-client -B 'mobx-title\.1' ; display-message -p /,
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
    // the two reach the model in one chunk.
    report("mobx-listing.1", LISTING);
    gate.release(together);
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
    const { server, gate, report } = await model();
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
    expect(gate.lines.at(-1)).toMatch(
      / ; refresh-client -B 'mobx-title\.2' ; display-message -p /,
    );
    for (const stop of [listing, first, again]) stop();
  });

  it("opens a feed first read by a computed inside the action that observes it", async () => {
    const { server, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [LISTING] }
          : undefined,
    });
    const sessions = computed(() => server.sessions?.length);
    const seen: (number | undefined)[] = [];
    const stop = runInAction(() => {
      expect(sessions.get()).toBeUndefined();
      return autorun(() => {
        seen.push(sessions.get());
      });
    });
    await settle();
    expect(seen).toEqual([undefined, 1]);
    expect(gate.lines.filter((line) => line.includes("mobx-listing"))).toEqual([
      expect.stringContaining(LISTING_READ),
    ]);
    stop();
  });

  it("clears a failed initial read when the subscription closes", async () => {
    const { server } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "error", output: ["refused"] }
          : undefined,
    });
    const stop = autorun(() => void server.sessions);
    await settle();
    expect(server.failures.get("listing read")?.message).toBe("refused");
    stop();
    await settle();
    expect([...server.failures]).toEqual([]);
  });

  it("sends nothing until something is observed", async () => {
    const { tmux } = await model();
    await settle();
    expect(
      tmux.sentCommands.filter((command) => command.includes("mobx-")),
    ).toEqual([]);
  });
});

describe("what tmux wrote, as the model takes it", () => {
  // The terminal client of CLIENTS, moved to session $1 and its window @1.
  const MOVED = fields(
    ...OWN,
    ...[200, "/dev/ttys1", "/dev/ttys1", "attached,focused,UTF-8", 1, 1],
    ...[80, 24, "", ""],
  );
  const moveClient: TmuxMessage = {
    type: "client-session-changed",
    clientName: "/dev/ttys1",
    sessionId: 1,
    name: "new",
  };

  const both = LISTING + fields("S", 1, "new", "W", 1, 0, 1, "P", 2, 1);
  const control = [
    300,
    "client-300",
    "",
    "attached,control-mode",
    ...[0, 0, 80, "", "", ""],
  ];

  it("delivers each name while the first listing is in flight and merges the older reply", async () => {
    let output = LISTING;
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [output] } : undefined,
    });
    gate.hold();
    const seen: (string | undefined)[][] = [];
    const stop = watchValue(
      () => server.sessions?.map((session) => session.name),
      (names) => seen.push(names),
    );
    await settle();
    for (const name of ["new", "again"]) {
      tmux.emit({ type: "session-renamed", sessionId: 1, name });
      gate.overtake();
    }
    expect(seen).toEqual([["new"], ["again"]]);
    const session = server.session(1);
    expect(session?.name).toBe("again");
    expect(session?.observation("name").status).toBe("live");
    expect(server.session(0)).toBeUndefined();
    expect(server.windows).toBeUndefined();
    expect(server.panes).toBeUndefined();
    expect(server.observation("sessions").status).toBe("waiting");

    output = LISTING + fields("S", 1, "again", "W", 1, 0, 1, "P", 2, 1);
    gate.release();
    expect(seen).toEqual([["new"], ["again"], ["main", "again"]]);
    expect(server.session(1)).toBe(session);
    expect(server.observation("sessions").status).toBe("waiting");
    await settle();
    expect(server.session(1)?.currentWindow?.activePane?.id).toBe(2);
    expect(server.observation("sessions").status).toBe("live");
    stop();
  });

  it("publishes active children before the model's startup commands answer", async () => {
    const tmux = new MockTmuxServer(replies({}));
    const gate = new Gate(tmux);
    const server = new ServerModel(
      new TmuxClient(gate, watchServerOptions),
      {},
    );
    gate.hold();
    tmux.start();
    const seen: (number | undefined)[] = [];
    const stop = reaction(
      () => server.session(1)?.currentWindow?.activePane?.id,
      (id) => seen.push(id),
    );
    tmux.emit({ type: "session-window-changed", sessionId: 1, windowId: 2 });
    tmux.emit({ type: "window-pane-changed", windowId: 2, paneId: 3 });
    gate.pass(together);
    expect(server.connection.status).toBe("connecting");
    expect(seen).toEqual([3]);
    const session = server.session(1);
    const window = server.window(2);
    expect(session?.currentWindow).toBe(window);
    expect(window?.activePane).toBe(server.pane(3));
    expect(session?.windows).toBeUndefined();
    expect(window?.panes).toBeUndefined();
    expect(server.observation("panes").status).toBe("waiting");
    stop();
    server.dispose();
    gate.release();
  });

  it("delivers a new window's ID and name before the listing supplies its links", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [both] } : undefined,
    });
    const names: string[] = [];
    const stop = watchValue(
      () => server.window(1)?.name,
      (name) => names.push(name),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    names.length = 0;
    gate.hold();
    tmux.emit({ type: "unlinked-window-add", windowId: 1 });
    tmux.emit({ type: "unlinked-window-renamed", windowId: 1, name: "build" });
    gate.pass(together);
    const added = server.window(1);
    expect(added?.id).toBe(1);
    expect(added?.activePane).toBeUndefined();
    expect(added?.sessions).toBeUndefined();
    expect(added?.observation("sessions").status).toBe("waiting");
    expect(added?.observation("name").status).toBe("live");
    expect(names).toEqual(["build"]);
    tmux.emit({ type: "window-close", windowId: 1 });
    gate.pass();
    expect(server.window(1)).toBe(added);
    await settle();
    gate.release();
    expect(server.window(1)).toBe(added);
    expect(added?.sessions?.[0]?.id).toBe(1);
    stop();
  });

  it("expires just the pane mode named in a notice and asks only for observed modes", async () => {
    const { server, tmux, report } = await model();
    const stop = autorun(
      () => void [server.pane(0)?.mode, server.pane(1)?.mode],
    );
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-mode.1", fields(0, "copy-mode", 1, "tree-mode"));
    const requests: string[] = [];
    const off = server.onTrace((event) => {
      if (event.event === "line")
        for (const request of event.requests) requests.push(request.feed);
    });
    tmux.emit({ type: "pane-mode-changed", paneId: 77 });
    await settle();
    expect(requests).toEqual([]);
    tmux.emit({ type: "pane-mode-changed", paneId: 0 });
    expect(server.pane(0)?.mode).toBeUndefined();
    expect(server.pane(1)?.mode).toBe("tree-mode");
    await settle();
    expect(requests).toEqual(["mode"]);
    off();
    stop();
  });

  it("shares a read for unnamed membership changes without guessing which session changed", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [both] } : undefined,
    });
    tmux.emit({ type: "sessions-changed" });
    await settle();
    expect(tmux.sentCommands).not.toContain(LISTING_READ);
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    gate.hold();
    tmux.emit({ type: "sessions-changed" });
    tmux.emit({ type: "sessions-changed" });
    gate.pass(together);
    await settle();
    expect(server.sessions?.map((s) => s.name)).toEqual(["main"]);
    expect(tmux.sentCommands.filter((c) => c === LISTING_READ)).toHaveLength(2);
    gate.release();
    expect(server.sessions?.map((s) => s.name)).toEqual(["main", "new"]);
    stop();
  });

  for (const [label, cut] of [
    ["one read", together],
    ["separate reads", asWritten],
    [
      "fragmented messages",
      (chunks: readonly string[]) => [...chunks.join("")],
    ],
  ] as const) {
    it(`publishes every client session switch before any reply in ${label}`, async () => {
      const { server, tmux, gate, report } = await model();
      bindOrigin(server.client, {
        open: async () => server.client,
        requireOrigin: () => server.client,
      });
      const seen: (string | undefined)[] = [];
      const stop = reaction(
        () => {
          const session = server.clients?.[0]?.session;
          const focus = server.focus;
          return (
            session &&
            `${session.name} ${focus?.kind === "client" ? focus.paneId : undefined}`
          );
        },
        (value) => seen.push(value),
      );
      await settle();
      report("mobx-listing.1", both);
      report("mobx-clients.1", fields(...OWN, ...terminal(0), ...control));
      await settle();
      report("mobx-status.1", fields(0, "on", "bottom"));
      report("mobx-geometry.1", fields(0, 0, 0, 39, 23));
      expect(server.focus).toMatchObject({
        cell: { row: 0 },
        location: { session_id: "$0" },
      });
      const peer: (number | undefined)[] = [];
      const other = autorun(() => peer.push(server.clients?.[1]?.session?.id));
      const before = tmux.sentCommands.length;
      gate.hold();
      tmux.emit(moveClient);
      tmux.emit({ ...moveClient, sessionId: 0, name: "main" });
      gate.pass(cut);
      expect(seen).toEqual(["main 0", "new 2", "main 0"]);
      // A reversal does not restore the terminal's old offset.
      expect(server.focus).toMatchObject({ kind: "client", cell: undefined });
      expect(
        server.focus?.kind === "client" && server.focus.location,
      ).toBeUndefined();
      expect(peer).toEqual([0]);
      await settle();
      expect(
        tmux.sentCommands.slice(before).filter((c) => c === CLIENTS_READ),
      ).toHaveLength(1);
      expect(tmux.sentCommands.slice(before)).not.toContain(LISTING_READ);
      other();
      stop();
      gate.release();
    });
  }

  it("publishes control and watcher session changes without refreshing terminal views", async () => {
    const { server, tmux, gate, report } = await model();
    const own: (string | undefined)[] = [];
    const seen: (string | undefined)[] = [];
    const watcher = reaction(
      () => server.ownSession?.name,
      (name) => own.push(name),
    );
    const peer = reaction(
      () => server.clients?.[0]?.session?.name,
      (name) => seen.push(name),
    );
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", both);
    report("mobx-clients.1", fields(...OWN, ...control));
    const before = tmux.sentCommands.length;
    gate.hold();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    for (const [sessionId, name] of [
      [1, "new"],
      [0, "main"],
    ] as const) {
      tmux.emit({
        ...moveClient,
        clientName: "client-300",
        sessionId,
        name: "",
      });
      tmux.emit({ type: "session-changed", sessionId, name });
    }
    gate.pass(together);
    expect(own).toEqual(["main", "new", "main"]);
    expect(seen).toEqual(own);
    await settle();
    expect(tmux.sentCommands.slice(before)).not.toContain(CLIENTS_READ);
    expect(tmux.sentCommands.slice(before)).not.toContain(LISTING_READ);
    gate.release();
    watcher();
    peer();
    listing();
  });

  it("keeps a new client session and a detach ahead of an older clients reply", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ
          ? { kind: "ok", output: [fields(...OWN, ...terminal(0), ...control)] }
          : undefined,
    });
    const stop = autorun(() => void [server.sessions, server.clients]);
    await settle();
    report("mobx-listing.1", both);
    const [selected, peer] = server.clients ?? [];
    gate.hold();
    tmux.emit({ ...moveClient, clientName: "client-301" });
    gate.pass();
    await settle();
    expect(server.clients).toEqual([selected, peer]);
    tmux.emit(moveClient);
    gate.overtake();
    tmux.emit({ type: "client-detached", clientName: "client-300" });
    gate.overtake();
    expect(selected?.session?.id).toBe(1);
    expect(peer?.session).toBeUndefined();
    expect(peer?.observation().status).toBe("gone");
    gate.pass();
    expect(selected?.session?.id).toBe(1);
    expect(selected?.observation("session").status).toBe("live");
    expect(server.clients).toEqual([selected]);
    stop();
    gate.release();
  });

  it("follows the watcher's named session before a listing supplies its windows", async () => {
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [LISTING] }
          : undefined,
    });
    const seen: (string | undefined)[] = [];
    const stop = reaction(
      () => server.ownSession?.name,
      (name) => seen.push(name),
    );
    gate.hold();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    tmux.emit({ type: "session-changed", sessionId: 1, name: "new" });
    tmux.emit({ type: "session-renamed", sessionId: 1, name: "renamed" });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    gate.pass(together);
    const attached = server.ownSession;
    expect(seen).toEqual(["main", "new", "renamed", "main"]);
    expect(attached?.windows).toBeUndefined();
    expect(attached?.observation("name").status).toBe("live");
    expect(attached?.observation("windows").status).toBe("waiting");
    await settle();
    gate.release();
    expect(server.session(0)).toBe(attached);
    expect(attached?.currentWindow?.id).toBe(0);
    expect(attached?.observation("windows").status).toBe("live");
    expect(seen).toEqual(["main", "new", "renamed", "main"]);
    stop();
  });

  it("combines a client move during startup with its first identity and later window list", async () => {
    let switched = false;
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === CLIENTS_READ
          ? { kind: "ok", output: [switched ? MOVED : CLIENTS] }
          : command === LISTING_READ
            ? { kind: "ok", output: [switched ? both : LISTING] }
            : undefined,
    });
    gate.hold();
    const seen: string[] = [];
    const stop = autorun(() => {
      void server.sessions;
      const session = server.clients?.[0]?.session;
      if (session) seen.push(`${session.name} ${session.currentWindow?.id}`);
    });
    await settle();
    switched = true;
    tmux.emit(moveClient);
    gate.overtake();
    gate.pass();
    expect(seen).toEqual(["new undefined"]);
    await settle();
    gate.release();
    expect(seen).toEqual(["new undefined", "new 1"]);
    stop();
  });

  it("keeps a window rename that overtakes the initial name read", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command.includes("window_name") && command.startsWith("display-message")
          ? { kind: "ok", output: [fields(0, "old")] }
          : undefined,
    });
    const names: (string | undefined)[] = [];
    const stop = reaction(
      () => server.window(0)?.name,
      (name) => names.push(name),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    gate.hold();
    await settle();
    tmux.emit({ type: "window-renamed", windowId: 0, name: "new" });
    gate.overtake();
    expect(names).toEqual(["new"]);
    gate.release();
    expect(names).toEqual(["new"]);
    stop();
  });

  it("explains a late clients read from the trace alone", async () => {
    let refuse = false;
    const { server, tmux, report } = await model({
      respond: (c) =>
        c === LISTING_READ
          ? refuse
            ? { kind: "error", output: ["private-error"] }
            : { kind: "ok", output: [LISTING] }
          : c === CLIENTS_READ
            ? { kind: "ok", output: [CLIENTS] }
            : undefined,
    });
    const events: ModelTraceEvent[] = [];
    const off = server.onTrace((e) => events.push(e));
    const stop = autorun(() => void [server.sessions, server.clients]);
    await settle();
    expect(events[0]).toMatchObject({
      event: "line",
      counts: { commands: 4, requests: 4 },
      requests: [
        { feed: "listing", operation: "move", added: [0], dropped: [] },
        { feed: "listing", operation: "read", reason: "initial" },
        { feed: "clients", operation: "move", added: [0] },
        { feed: "clients", operation: "read", reason: "initial" },
      ],
    });
    events.length = 0;
    refuse = true;
    tmux.emit(moveClient);
    await settle();
    const replies = events.filter((e) => e.event === "reply");
    expect(replies).toMatchObject([
      {
        trace_id: 2,
        index: 0,
        request: { feed: "listing" },
        outcome: "failed",
        change: { after: { fault: { source: "read" } } },
      },
      {
        trace_id: 2,
        index: 1,
        request: { feed: "clients", operation: "read", reason: "refresh" },
        outcome: "not-run",
        read: "dropped",
        change: { after: { wanted: true } },
      },
      {
        trace_id: 3,
        index: 0,
        request: { feed: "clients", operation: "read", reason: "refresh" },
        outcome: "answered",
        read: "written",
        change: { after: { wanted: false } },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("private-error");
    events.length = 0;
    tmux.emit(moveClient);
    report("mobx-clients.1", MOVED);
    report("mobx-listing.1", LISTING);
    await settle();
    expect(events).toContainEqual({
      event: "want",
      feed: "clients",
      outcome: "queued",
      ids: [0],
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "report",
        feed: "clients",
        outcome: "written",
        answeredWant: true,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "report",
        feed: "listing",
        change: expect.objectContaining({
          before: expect.objectContaining({ fault: expect.anything() }),
          after: expect.objectContaining({ fault: null }),
        }),
      }),
    );
    expect(events.some((e) => e.event === "line")).toBe(false);
    events.length = 0;
    tmux.emit(layoutChange(0, TWO_PANES));
    await settle();
    expect(events).toContainEqual({
      event: "want",
      feed: "geometry",
      outcome: "not-held",
      ids: [0, 1],
    });
    expect(
      events
        .filter((e) => e.event === "line")
        .flatMap((e) => e.requests)
        .some((r) => r.feed === "geometry"),
    ).toBe(false);
    stop();
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "reply",
        request: {
          feed: "clients",
          operation: "move",
          generation: null,
          added: [],
          dropped: [0],
        },
        change: expect.objectContaining({
          after: expect.objectContaining({ generation: null }),
        }),
      }),
    );
    off();
  });

  it("traces refusals, recovery, ignored reports and closing while waiting", async () => {
    const { server, gate, report } = await model();
    const events: ModelTraceEvent[] = [];
    const off = server.onTrace((e) => events.push(e));
    gate.refuses = (c) => c.includes("mobx-listing.1");
    const stop = autorun(() => void server.sessions);
    await settle();
    stop();
    report("private-name", "private-data");
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "reply",
        outcome: "unsent",
        change: expect.objectContaining({
          after: expect.objectContaining({ refusal: expect.any(String) }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ event: "refusal-cleared", feed: "listing" }),
    );
    expect(events).toContainEqual({ event: "report", outcome: "ignored" });
    expect(JSON.stringify(events)).not.toContain("private-");
    gate.hold();
    const again = autorun(() => void server.sessions);
    await settle();
    server.dispose();
    await settle();
    expect(
      events.filter((e) => e.event === "reply" && e.outcome === "cut-off"),
    ).toHaveLength(2);
    again();
    off();
  });

  it("cuts off pending reads on dispose even when the pipe is still open", async () => {
    const { server, gate, tmux } = await model({
      respond: (c) =>
        c === LISTING_READ ? { kind: "ok", output: [LISTING] } : undefined,
    });
    const events: ModelTraceEvent[] = [];
    const off = server.onTrace((event) => events.push(event));
    vi.spyOn(gate, "close").mockImplementationOnce(() => undefined);
    gate.hold();
    const stop = autorun(() => void server.sessions);
    await settle();
    server.dispose();
    await settle();
    expect(events.filter((event) => event.event === "reply")).toMatchObject([
      { index: 0, outcome: "cut-off" },
      { index: 1, outcome: "cut-off" },
    ]);
    const atClose = [...events];
    gate.release();
    tmux.close();
    await settle();
    expect(events).toEqual(atClose);
    expect(server.sessions).toBeUndefined();
    stop();
    off();
  });

  it("keeps a pending line intact and reports the end of settled subscriptions", async () => {
    const { server, gate } = await model({
      respond: (c) =>
        c === LISTING_READ ? { kind: "ok", output: [LISTING] } : undefined,
    });
    const events: ModelTraceEvent[] = [];
    const first = server.onTrace((e) => {
      if (e.event === "line") {
        expect(Object.isFrozen(e.requests[0])).toBe(true);
        Reflect.deleteProperty(e.requests, 1);
      }
    });
    const second = server.onTrace((e) => events.push(e));
    const last = server.onTrace((e) => {
      if (e.event === "closed") throw new Error("lost trace");
    });
    gate.hold();
    const stop = autorun(() => void server.sessions);
    await settle();
    expect(events[0]).toMatchObject({
      event: "line",
      requests: [{ operation: "move" }, { operation: "read" }],
    });
    gate.release();
    await settle();
    expect(server.sessions?.length).toBe(1);
    expect(events.at(-1)).toMatchObject({
      event: "reply",
      index: 1,
      read: "written",
    });
    server.dispose();
    server.dispose();
    await settle();
    expect(events.filter((e) => e.event === "closed")).toEqual([
      { event: "closed", reason: "disposed" },
    ]);
    expect([...server.failures.values()].map((e) => e.message)).toEqual([
      "lost trace",
    ]);
    last();
    expect(server.failures.size).toBe(0);
    first();
    second();
    stop();
  });

  it("retires a late listener rejection with its subscription", async () => {
    const { server, report } = await model();
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => {
      reject = fail;
    });
    const listener = vi.fn(() => pending);
    const off = server.onTrace(listener);
    report("other", "value");
    await settle();
    expect(listener).toHaveBeenCalledOnce();
    off();
    reject(new Error("late"));
    await settle();
    expect(server.failures.size).toBe(0);
  });

  it("retires a saved session's variables with the session", async () => {
    const { server, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const session = server.session(0)!;
    const seen: (string | undefined)[] = [];
    const stop = autorun(() => {
      seen.push(session.variable("@project"));
    });
    await settle();
    const name = "mobx-variable-session-@project.1";
    report(name, fields(0, "editor"));
    report("mobx-listing.1", fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1));
    report(name, fields(0, "late"));
    await settle();
    expect(session.observation().status).toBe("gone");
    expect(seen).toEqual([undefined, "editor", undefined]);
    expect(server.held.subscriptions.map((s) => s.name)).not.toContain(name);
    stop();
    listing();
  });

  it("keeps option names and values private and isolates a failing observer", async () => {
    const { server, report } = await model();
    const events: ModelTraceEvent[] = [];
    const bad = server.onTrace(() => {
      throw new Error("no sink");
    });
    const off = server.onTrace((e) => events.push(e));
    const rejected = server.onTrace(() =>
      Promise.reject(new Error("asynchronous failure")),
    );
    const variable = "@private-option";
    const stop = autorun(() => void server.session(0)?.variable(variable));
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report(
      "mobx-variable-session-@private-option.1",
      fields(0, "private-value"),
    );
    await settle();
    expect(server.session(0)?.variable(variable)).toBe("private-value");
    expect(server.failures.get("trace listener 1")?.message).toBe("no sink");
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "report",
        feed: "variable-1",
        outcome: "written",
      }),
    );
    expect(JSON.stringify(events)).not.toContain("private-");
    expect(server.failures.get("trace listener 3")?.message).toBe(
      "asynchronous failure",
    );
    bad();
    rejected();
    expect(server.failures.has("trace listener 1")).toBe(false);
    expect(server.failures.has("trace listener 3")).toBe(false);
    const count = events.length;
    off();
    stop();
    await settle();
    expect(events).toHaveLength(count);
  });

  it("answers a reconcile's reads in one action, though their replies span chunks", async () => {
    const made = new Map([
      [LISTING_READ, both],
      [CLIENTS_READ, MOVED],
    ]);
    const { server, tmux, gate, report } = await model({
      respond: (command) => {
        const output = made.get(command);
        return output === undefined
          ? undefined
          : { kind: "ok", output: [output] };
      },
    });
    const seen: string[] = [];
    const stop = autorun(() => {
      const sessions = server.sessions?.map((session) => session.name);
      const session = server.clients?.[0]?.session;
      seen.push(
        `${sessions?.join()} ${session?.name} ${session?.currentWindow?.id}`,
      );
    });
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);

    tmux.emit(moveClient);
    expect(seen.at(-1)).toBe("main,new new undefined");
    const named = server.clients?.[0]?.session;
    gate.hold();
    await settle();
    const before = seen.length;
    gate.release(blockByBlock);
    expect(seen.slice(before)).toEqual(["main,new new 1"]);
    expect(server.session(1)).toBe(named);
    stop();
  });

  it("publishes independent subscription reports in order within one read", async () => {
    const { server, gate, report } = await model();
    const seen: string[] = [];
    const stop = autorun(() => {
      seen.push(`${server.sessions?.length} ${server.clients?.length}`);
    });
    await settle();

    gate.hold();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);
    const before = seen.length;
    gate.release(together);
    expect(seen.slice(before)).toEqual(["1 0", "1 1"]);
    stop();
  });

  it.each(["between requests", "during a feed read", "during screen capture"])(
    "observes a pane switch and reversal in one read %s",
    async (when) => {
      const { server, tmux, gate, report } = await model();
      tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
      const seen: (number | undefined)[] = [];
      const stop = reaction(
        () => server.window(0)?.activePane?.id,
        (id) => seen.push(id),
      );
      await settle();
      report("mobx-listing.1", LISTING);
      expect(seen).toEqual([0]);

      gate.hold();
      for (const paneId of [1, 1, 0]) {
        tmux.emit({ type: "window-pane-changed", windowId: 0, paneId });
      }
      if (when === "between requests") {
        gate.pass(together);
      } else {
        gate.passOnSend = together;
        const release = autorun(() =>
          when === "during a feed read"
            ? void server.window(0)?.name
            : void server.pane(0)?.content?.screen.rows,
        );
        await settle();
        release();
      }
      expect(seen).toEqual([0, 1, 0]);
      gate.release();
      stop();
    },
  );

  it("takes a report of the generation a move opens, heard between the move's replies, as tmux holding it", async () => {
    const { server, gate, report } = await model({
      respond: (command) =>
        command.startsWith("display-message") && command.includes("pane_title")
          ? { kind: "ok", output: [fields(0, "latest", 1, "bash")] }
          : undefined,
    });
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const first = autorun(() => void server.pane(0)?.title);
    await settle();
    report("mobx-title.1", fields(0, "vim"));

    gate.hold();
    const titles: (string | undefined)[] = [];
    const second = autorun(() => {
      titles.push(server.pane(0)?.title);
      void server.pane(1)?.title;
    });
    await settle();
    expect(gate.lines.at(-1)).toMatch(
      /^refresh-client -B 'mobx-title\.2':.* ; refresh-client -B 'mobx-title\.1' ; display-message -p /,
    );
    report("mobx-title.2", fields(0, "nvim", 1, "bash"));
    // The report, written last, put after the move's first reply.
    gate.release((written) => {
      const replies = blockByBlock(written.slice(0, -1));
      return [
        ...replies.slice(0, 1),
        ...written.slice(-1),
        ...replies.slice(1),
      ];
    });

    expect(titles.slice(-2)).toEqual(["nvim", "latest"]);
    expect(server.pane(1)?.title).toBe("bash");
    expect(server.held.subscriptions).toContainEqual({
      name: "mobx-title.2",
      ids: [0, 1],
    });
    for (const stop of [listing, first, second]) stop();
  });

  it("sends again the reads tmux did not run for an earlier read's failure", async () => {
    let moved = false;
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        !moved
          ? undefined
          : command === LISTING_READ
            ? { kind: "error", output: ["no listing"] }
            : command === CLIENTS_READ
              ? { kind: "ok", output: [MOVED] }
              : undefined,
    });
    const stop = autorun(
      () => void [server.sessions, server.clients?.[0]?.session],
    );
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", CLIENTS);

    gate.lines.length = 0;
    moved = true;
    tmux.emit(moveClient);
    await settle();
    await settle();
    const clientsReads = gate.lines.filter((line) =>
      line.includes(CLIENTS_READ),
    );
    expect(clientsReads).toHaveLength(2);
    expect(clientsReads[0]).toContain(LISTING_READ);
    expect(clientsReads[1]).not.toContain(LISTING_READ);
    expect([...server.failures.keys()]).toEqual(["listing read"]);
    expect(server.failures.get("listing read")?.message).toBe("no listing");
    stop();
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
    expect(server.pane(0)?.observation("title")).toEqual({ status: "live" });
    expect(server.pane(1)?.observation("title")).toMatchObject({
      status: "interrupted",
      error: { message: "too many subscriptions" },
    });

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
    const { server, gate, report } = await model({ respond: refuse });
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

    expect(gate.lines.at(-1)).toMatch(
      /^refresh-client -B 'mobx-title\.3':'':'.*\|0\|1\|2\|.*' ; refresh-client -B 'mobx-title\.1' ; display-message -p /,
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
  it("captures only a reported, unambiguous terminal link even if the pane stays the same", async () => {
    const { server, report } = await model();
    const open = vi.fn(async () => server.client);
    bindOrigin(server.client, { open, requireOrigin: () => server.client });
    const seen: (string | undefined)[] = [];
    const stop = autorun(() => {
      const focus = server.focus;
      seen.push(
        focus?.kind === "client" ? focus.location?.session_id : undefined,
      );
    });
    expect(server.focus).toBeUndefined();
    await settle();
    const second = ["S", 1, "other", "W", 0, 4, 1, "P", 0, 1, "P", 1, 0];
    report("mobx-listing.1", fields(...LISTING_RECORDS, ...second));
    report("mobx-clients.1", fields(...OWN));
    expect(server.focus).toEqual({ kind: "none" });
    report("mobx-clients.1", fields(...OWN, ...terminal(0, "")));
    expect(seen.at(-1)).toBeUndefined();
    report(
      "mobx-clients.1",
      CLIENTS.replace("focused,", "focused,active-pane,"),
    );
    expect(server.focus).toMatchObject({ kind: "client", paneId: 0 });
    expect(seen.at(-1)).toBeUndefined();
    report("mobx-clients.1", CLIENTS);
    const first = server.focus;
    if (first?.kind !== "client") throw new Error("missing focus");
    expect(first.location).toMatchObject({
      session_id: "$0",
      window_id: "@0",
      window_index: 0,
      pane_id: "%0",
    });
    const held = server.held;
    const moved = terminal(0, 24, 1);
    report("mobx-clients.1", fields(...OWN, ...moved));
    expect(seen.slice(-2)).toEqual(["$0", "$1"]);
    expect(first.location?.session_id).toBe("$0");
    expect(server.held).toEqual(held);
    const count = seen.length;
    const unrelated = ["S", 2, "other", "W", 2, 0, 1, "P", 2, 1];
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, ...second, ...unrelated),
    );
    expect(seen).toHaveLength(count);
    const peer = [
      201,
      "tty2",
      "tty2",
      "attached,focused",
      0,
      0,
      80,
      24,
      "",
      "",
    ];
    report("mobx-clients.1", fields(...OWN, ...moved, ...peer));
    await settle();
    report("mobx-activity.1", fields(200, 10, 201, 10));
    expect(server.focus?.kind).toBe("ambiguous");
    expect(seen.at(-1)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    stop();
  });

  it("saves an explicit background slot, rejects lookalikes and keeps reacting while sending", async () => {
    const { server, tmux, gate, report } = await model();
    const other = await model();
    const open = vi.fn(async () => server.client);
    bindOrigin(server.client, { open, requireOrigin: () => server.client });
    const active: number[] = [];
    const stop = reaction(
      () => server.window(0)?.activePane?.id,
      (id) => {
        if (id !== undefined) active.push(id);
      },
    );
    const peer = autorun(() => void other.server.sessions);
    await settle();
    const linkAt = (index: number) => ["W", 0, index, 0, "P", 0, 1, "P", 1, 0];
    const work = ["S", 1, "work", "W", 1, 0, 1, "P", 2, 1];
    const links = fields(
      ...LISTING_RECORDS,
      ...work,
      ...linkAt(5),
      ...linkAt(8),
    );
    report("mobx-listing.1", links);
    other.report("mobx-listing.1", links);
    const link = server.session(1)?.windows?.find((l) => l.index === 8);
    const pane = link?.window.panes?.[0];
    const foreign = other.server.pane(0);
    const unrelated = server.pane(2);
    if (!link || !pane || !foreign || !unrelated)
      throw new Error("missing linked panes");
    expect(link.window.sessions?.map(({ id }) => id)).toEqual([0, 1]);
    expect(server.session(1)?.windows?.map(({ index }) => index)).toEqual([
      0, 5, 8,
    ]);
    const before = gate.lines.length;
    expect(link.location(foreign)).toBeUndefined();
    expect(link.location(unrelated)).toBeUndefined();
    const saved = link.location(pane);
    if (!saved) throw new Error("missing selection");
    expect(saved).toMatchObject({
      session_id: "$1",
      window_id: "@0",
      window_index: 8,
      pane_id: "%0",
    });
    expect(gate.lines).toHaveLength(before);
    expect(open).not.toHaveBeenCalled();

    gate.hold();
    const pending = saved.sendOnly("reply");
    expect(gate.lines.length).toBeGreaterThan(before);
    for (const paneId of [1, 0]) {
      tmux.emit({ type: "window-pane-changed", windowId: 0, paneId });
      gate.overtake();
    }
    expect(active).toEqual([0, 1, 0]);
    gate.release();
    await pending;
    report("mobx-listing.1", LISTING);
    expect(link.location(pane)).toBeUndefined();
    expect(saved.window_index).toBe(8);
    peer();
    stop();
    other.server.dispose();
    server.dispose();
  });

  it("publishes a new selection when only the slot changes and none for a duplicate link", async () => {
    const { server, report } = await model();
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
    });
    const location = () =>
      server.focus?.kind === "client" ? server.focus.location : undefined;
    const slots: (number | undefined)[] = [];
    const stop = autorun(() => slots.push(location()?.window_index));
    await settle();
    report("mobx-clients.1", CLIENTS);
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    report("mobx-geometry.1", fields(0, 0, 0, 39, 23));
    expect(server.focus).toMatchObject({ cell: { row: 0, column: 0 } });
    const saved = location();
    report("mobx-listing.1", fields(...firstWindow(1, 4)));
    expect(server.focus).toMatchObject({ cell: { row: 0, column: 0 } });
    expect(slots.slice(-2)).toEqual([0, 4]);
    expect(saved?.window_index).toBe(0);

    report(
      "mobx-listing.1",
      fields(...firstWindow(1, 4), "W", 0, 7, 0, "P", 0, 1, "P", 1, 0),
    );
    expect(server.focus).toMatchObject({ kind: "client", paneId: 0 });
    expect(slots.at(-1)).toBeUndefined();
    stop();
  });

  it.each(["window-close", "window-add"] as const)(
    "keeps exact links until %s names their window and a fresh listing confirms its slots",
    async (type) => {
      const background = ["W", 1, 7, 0, "P", 2, 1];
      let listingReply = fields(...firstWindow(1, 4), ...background);
      const { server, tmux, gate, report } = await model({
        respond: (command) =>
          command === LISTING_READ
            ? { kind: "ok", output: [listingReply] }
            : undefined,
      });
      bindOrigin(server.client, {
        open: async () => server.client,
        requireOrigin: () => server.client,
      });
      const location = () =>
        server.focus?.kind === "client" ? server.focus.location : undefined;
      const seen: (number | undefined)[] = [];
      const stop = reaction(
        () => location()?.window_index,
        (value) => seen.push(value),
      );
      await settle();
      report("mobx-clients.1", CLIENTS);
      await settle();
      const session = server.session(0);
      const [link, other] = session?.windows ?? [];
      const pane = link?.window.activePane;
      const otherPane = other?.window.activePane;
      if (!link || !pane || !other || !otherPane)
        throw new Error("missing linked panes");
      const saved = link.location(pane);
      expect(saved?.window_index).toBe(4);

      // [LAW:behavior-not-structure] The same consumer can keep drawing the
      // existing rows while the addressed window's links need confirmation.
      gate.hold();
      tmux.emit({ type: "unlinked-window-add", windowId: 99 });
      gate.pass();
      expect(link.location(pane)?.window_index).toBe(4);
      expect(location()?.window_index).toBe(4);
      await settle();

      listingReply = "malformed listing";
      tmux.emit({ type, windowId: 0 });
      gate.overtake();
      expect(link.location(pane)).toBeUndefined();
      expect(other.location(otherPane)?.window_index).toBe(7);
      expect(session?.windows?.map(({ index }) => index)).toEqual([4, 7]);
      expect(server.window(0)).toBe(link.window);

      gate.pass();
      expect(link.location(pane)).toBeUndefined();
      expect(location()).toBeUndefined();
      expect(session?.windows?.map(({ index }) => index)).toEqual([4, 7]);
      await settle();
      gate.pass();
      expect(server.observation("windows").status).toBe("interrupted");
      expect(link.location(pane)).toBeUndefined();
      expect(other.location(otherPane)).toBeUndefined();
      expect(location()).toBeUndefined();
      expect(server.window(0)).toBe(link.window);

      listingReply = fields(...firstWindow(1, 6), ...background);
      tmux.emit({ type: "unlinked-window-add", windowId: 0 });
      gate.release();
      await settle();
      expect(seen).toEqual([4, undefined, 6]);
      expect(session?.windows?.[0]?.location(pane)?.window_index).toBe(6);
      expect(link.location(pane)).toBeUndefined();
      expect(saved?.window_index).toBe(4);
      stop();
    },
  );

  it("withholds a link first learned from a listing older than its close notice", async () => {
    let listing = fields(...firstWindow(1, 4));
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [listing] }
          : undefined,
    });
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
    });
    gate.hold();
    const issued: (number | undefined)[] = [];
    const stop = autorun(() => {
      const link = server.session(0)?.windows?.[0];
      const pane = link?.window.activePane;
      issued.push(pane ? link?.location(pane)?.window_index : undefined);
    });
    await settle();
    tmux.emit({ type: "window-close", windowId: 0 });
    gate.overtake();
    expect(server.window(0)).toBeUndefined();
    listing = fields(...firstWindow(1, 6));
    gate.pass();
    expect(server.session(0)?.windows?.[0]?.index).toBe(4);
    expect(server.observation("windows").status).toBe("waiting");
    expect(issued.every((slot) => slot === undefined)).toBe(true);
    await settle();
    gate.release();
    expect(issued.at(-1)).toBe(6);
    stop();
  });

  it("withholds the old link while the same terminal changes sessions, then drops a detached terminal", async () => {
    let switched = false;
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ && switched
          ? { kind: "ok", output: [fields(...OWN, ...terminal(0, 24, 1))] }
          : undefined,
    });
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
    });
    const location = () =>
      server.focus?.kind === "client" ? server.focus.location : undefined;
    const stop = autorun(() => void location());
    await settle();
    const second = ["S", 1, "other", "W", 0, 4, 1, "P", 0, 1, "P", 1, 0];
    report("mobx-listing.1", fields(...LISTING_RECORDS, ...second));
    report("mobx-clients.1", CLIENTS);
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    report("mobx-geometry.1", fields(0, 0, 0, 39, 23));
    expect(server.focus).toMatchObject({ cell: { row: 0, column: 0 } });
    const saved = location();
    const clientName = "/dev/ttys1";
    switched = true;
    tmux.emit({
      type: "client-session-changed",
      clientName,
      sessionId: 1,
      name: "other",
    });
    gate.hold();
    await settle();
    expect(server.focus).toMatchObject({ kind: "client", cell: undefined });
    expect(server.clients?.[0]?.session).toBe(server.session(1));
    expect(location()).toBeUndefined();
    gate.release();
    await settle();
    expect(location()?.session_id).toBe("$1");
    tmux.emit({ type: "client-detached", clientName });
    expect(server.focus).toEqual({ kind: "none" });
    expect(saved?.session_id).toBe("$0");
    stop();
  });

  for (const [label, cut] of [
    ["one read", together],
    ["separate reads", asWritten],
    [
      "fragmented messages",
      (chunks: readonly string[]) => [...chunks.join("")],
    ],
  ] as const) {
    it(`publishes each focused pane's location before any reply in ${label}`, async () => {
      const { server, tmux, gate, report } = await model();
      bindOrigin(server.client, {
        open: async () => server.client,
        requireOrigin: () => server.client,
      });
      const seen: (string | undefined)[] = [];
      const cells: unknown[] = [];
      const stop = watchValue(
        () => {
          const focus = server.focus;
          return focus?.kind === "client" ? focus.location?.pane_id : undefined;
        },
        (paneId) => {
          seen.push(paneId);
          const focus = server.focus;
          if (focus?.kind === "client") cells.push(focus.cell);
        },
        () => seen.push(undefined),
      );
      await settle();
      report("mobx-clients.1", CLIENTS);
      report("mobx-listing.1", fields(...firstWindow(1, 4)));
      await settle();
      report("mobx-status.1", fields(0, "on", "bottom"));
      report("mobx-geometry.1", fields(0, 0, 0, 39, 23));
      expect(server.focus).toMatchObject({
        cell: { row: 0, column: 0 },
        location: { session_id: "$0", window_id: "@0", window_index: 4 },
      });
      seen.length = 0;
      cells.length = 0;

      gate.hold();
      for (const paneId of [1, 0])
        tmux.emit({ type: "window-pane-changed", windowId: 0, paneId });
      gate.pass(cut);
      expect(seen).toEqual(["%1", "%0"]);
      expect(cells).toEqual([undefined, undefined]);
      stop();
      gate.release();
    });
  }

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

  it("delivers screen membership changes and reversals without redrawing for a session rename", async () => {
    const { server, tmux, gate, report } = await model();
    const seen: number[][] = [];
    const stop = watchValue(
      () => server.panesOnScreen,
      (panes) => seen.push(panes.map(({ id }) => id)),
    );
    const view = (offset: number) =>
      fields(...OWN, ...terminal(0).slice(0, 6), 40, 24, offset, 0);
    await settle();
    report("mobx-listing.1", LISTING);
    report("mobx-clients.1", view(0));
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    report("mobx-layout.1", fields(0, TWO_PANES, TWO_PANES, "*", 80, 24));
    report("mobx-geometry.1", fields(0, 0, 0, 40, 23, 1, 41, 0, 39, 23));
    expect(seen).toEqual([[], [0]]);

    gate.hold();
    tmux.emit({ type: "session-renamed", sessionId: 0, name: "renamed" });
    report("mobx-clients.1", view(41));
    report("mobx-clients.1", view(0));
    gate.pass(together);
    expect(seen).toEqual([[], [0], [1], [0]]);
    stop();
    gate.release();
  });

  it("keeps a moved pane off its former screen after its geometry recovers", async () => {
    const { server, tmux, gate, report } = await model();
    const stop = autorun(
      () => void [server.panesOnScreen, server.pane(1)?.geometry],
    );
    const onScreen = () => server.panesOnScreen?.map(({ id }) => id);
    await settle();
    report("mobx-listing.1", LISTING + fields("W", 1, 1, 0, "P", 2, 1));
    report("mobx-clients.1", CLIENTS);
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    report("mobx-layout.1", fields(0, TWO_PANES, "", "", 80, 24));
    report("mobx-geometry.1", fields(0, 0, 0, 40, 23, 1, 41, 0, 39, 23));
    expect(onScreen()).toEqual([0, 1]);
    gate.hold();
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 1 });
    tmux.emit(layoutChange(0, ONE_PANE));
    gate.pass();
    expect(onScreen()).toBeUndefined();
    await settle();
    report("mobx-geometry.1", fields(0, 0, 0, 80, 23, 1, 0, 0, 80, 23));
    gate.overtake();
    expect(server.pane(1)?.geometry?.width).toBe(80);
    expect(server.pane(1)?.window?.id).toBe(1);
    expect(onScreen()).toEqual([0]);
    stop();
    gate.release();
  });

  it("reads its clients again when a switch moves what one shows, and places no pane until they show the new window", async () => {
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ
          ? { kind: "ok", output: [fields(...OWN, ...terminal(1))] }
          : undefined,
    });
    const onScreen = () => server.panesOnScreen?.map((pane) => pane.id);
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
    });
    const location = () =>
      server.focus?.kind === "client" ? server.focus.location : undefined;
    // The new window's size and its pane's geometry are held before the
    // switch, so only the clients' view can keep its pane off the screen.
    const stop = autorun(
      () =>
        void [
          server.panesOnScreen,
          location(),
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
    const a = layoutString("80x23,0,0,0");
    const b = layoutString("80x23,0,0,1");
    report("mobx-layout.1", fields(0, a, a, "*", 80, 23, 1, b, b, "-", 80, 23));
    report("mobx-geometry.1", fields(0, 0, 0, 80, 23, 1, 0, 0, 80, 23));
    expect(onScreen()).toEqual([0]);
    expect(location()?.window_id).toBe("@0");

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.hold();
    await settle();
    expect(tmux.sentCommands.filter((c) => c === CLIENTS_READ)).toHaveLength(2);
    expect(onScreen()).toBeUndefined();
    expect(server.focus).toMatchObject({ kind: "client", cell: undefined });
    expect(location()).toBeUndefined();
    gate.release();
    await settle();
    expect(onScreen()).toEqual([1]);
    expect(location()?.window_id).toBe("@1");
    stop();
  });

  it("refreshes client views even when the previous report placed them in another session", async () => {
    const { tmux, server, report } = await model();
    const stop = autorun(() => void server.clients);
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "other", "W", 1, 0, 1, "P", 2, 1),
    );
    report("mobx-clients.1", CLIENTS);

    tmux.emit({ type: "session-window-changed", sessionId: 1, windowId: 1 });
    await settle();
    expect(tmux.sentCommands.filter((c) => c === CLIENTS_READ)).toHaveLength(2);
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
      cell: undefined,
    });
    expect(server.clients?.[0]).toMatchObject({
      kind: "terminal",
      height: undefined,
    });
    stop();
  });

  it.each([
    ["session", terminal(0, 24, 0x100000000)],
    ["window", terminal(0x100000000)],
  ])(
    "reports an out-of-range client %s ID as a format error",
    async (_, client) => {
      const { server, report } = await model();
      const stop = autorun(() => void server.clients);
      await settle();
      const malformed = fields(...OWN, ...client);
      report("mobx-clients.1", malformed);
      expect(server.observation("clients")).toMatchObject({
        status: "interrupted",
        error: { name: "TmuxReplyFormatError", output: [malformed] },
      });
      report("mobx-clients.1", CLIENTS);
      expect(server.observation("clients").status).toBe("live");
      expect(server.clients?.[0]?.pid).toBe(200);
      stop();
    },
  );

  it("reads its clients again when tmux moves one to another session, and moves it", async () => {
    const moved = [200, "/dev/ttys1", "/dev/ttys1", "attached,focused,UTF-8"];
    const { server, tmux, report } = await model({
      respond: (command) =>
        command === CLIENTS_READ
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
    expect(tmux.sentCommands.filter((c) => c === CLIENTS_READ)).toHaveLength(2);
    expect(tmux.sentCommands.filter((c) => c === LISTING_READ)).toHaveLength(1);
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

    gate.hold();
    tmux.emit({
      type: "client-session-changed",
      clientName: "/dev/ttys1",
      sessionId: 1,
      name: "new",
    });
    gate.pass();
    const session = server.clients?.[0]?.session;
    expect(session).toBe(server.session(1));
    expect(session?.name).toBe("new");
    expect(session?.windows).toBeUndefined();
    expect(session?.currentWindow).toBeUndefined();
    expect(session?.observation("name").status).toBe("live");
    expect(session?.observation("windows").status).toBe("waiting");
    expect(server.focus).toBeUndefined();
    await settle();
    const reads = tmux.sentCommands.filter(
      (c) => c === LISTING_READ || c === CLIENTS_READ,
    );
    expect(reads.sort()).toEqual(
      [CLIENTS_READ, LISTING_READ, CLIENTS_READ, LISTING_READ].sort(),
    );
    stop();
    gate.release();
  });

  it("follows previously unlisted panes and windows without inventing their positions", async () => {
    const { server, tmux, gate, report } = await model();
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
    });
    const seen: (string | undefined)[] = [];
    const stop = reaction(
      () => {
        const window = server.session(0)?.currentWindow;
        const focus = server.focus;
        const target =
          focus?.kind === "client" ? focus.location?.pane_id : undefined;
        return window && `${window.id}/${window.activePane?.id} ${target}`;
      },
      (value) => seen.push(value),
    );
    await settle();
    report("mobx-clients.1", CLIENTS);
    report("mobx-listing.1", LISTING);
    const positions: string[] = [];
    const ordered = autorun(() => {
      const panes = server.window(0)?.panes?.map((p) => p.id);
      const links = server.session(0)?.windows?.map((link) => link.index);
      positions.push(`${links?.join()} ${panes?.join()}`);
    });
    gate.hold();
    for (const paneId of [2, 0])
      tmux.emit({ type: "window-pane-changed", windowId: 0, paneId });
    for (const windowId of [1, 0])
      tmux.emit({ type: "session-window-changed", sessionId: 0, windowId });
    gate.pass(together);
    expect(seen).toEqual([
      "0/0 %0",
      "0/2 %2",
      "0/0 %0",
      "1/undefined undefined",
      "0/0 undefined",
    ]);
    expect(positions).toEqual(["0 0,1"]);
    await settle();
    expect(tmux.sentCommands.filter((c) => c === LISTING_READ)).toHaveLength(2);
    ordered();
    stop();
    gate.release();
  });

  it("reports the active pane of a new window before its links arrive", async () => {
    const before = fields(
      ...firstWindow(0),
      "W",
      1,
      1,
      1,
      "P",
      2,
      1,
      "P",
      3,
      0,
    );
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [before] } : undefined,
    });
    const seen: (number | undefined)[] = [];
    const stop = reaction(
      () => server.session(0)?.currentWindow?.activePane?.id,
      (id) => seen.push(id),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    seen.length = 0;
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.hold();
    await settle();
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 3 });
    gate.overtake();
    const selected = server.session(0)?.currentWindow?.activePane;
    expect(selected?.id).toBe(3);
    expect(server.window(1)?.panes).toBeUndefined();
    gate.release();
    expect(server.window(1)?.activePane).toBe(selected);
    expect(server.window(1)?.panes?.map((p) => p.id)).toEqual([2, 3]);
    expect(seen).toEqual([undefined, 3]);
    stop();
  });

  it("keeps the newly active pane and current window through an older listing missing both", async () => {
    const split = fields(
      ...["S", 0, "main", "W", 0, 0, 0],
      ...["P", 0, 0, "P", 1, 0, "P", 2, 1],
      ...["W", 1, 1, 1, "P", 3, 1],
    );
    let changed = false;
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [changed ? split : LISTING] }
          : undefined,
    });
    const active: (number | undefined)[] = [];
    const stop = reaction(
      () => server.window(0)?.activePane?.id,
      (id) => active.push(id),
    );
    await settle();
    gate.hold();
    tmux.emit({ type: "sessions-changed" });
    gate.pass();
    await settle();
    changed = true;
    tmux.emit({ type: "window-pane-changed", windowId: 0, paneId: 2 });
    gate.overtake();
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.overtake();
    const selected = server.window(0)?.activePane;
    const current = server.session(0)?.currentWindow;
    expect(selected?.id).toBe(2);
    expect(current?.id).toBe(1);
    expect(server.window(0)?.panes?.map((p) => p.id)).toEqual([0, 1]);
    gate.pass();
    expect(server.window(0)?.activePane).toBe(selected);
    expect(server.session(0)?.currentWindow).toBe(current);
    expect(server.observation("panes").status).toBe("waiting");
    await settle();
    gate.release();
    expect(server.pane(2)).toBe(selected);
    expect(server.window(1)).toBe(current);
    expect(server.observation("panes").status).toBe("live");
    expect(active).toEqual([0, 2]);
    expect(tmux.sentCommands.filter((c) => c === LISTING_READ)).toHaveLength(3);
    stop();
  });

  it("reads the listing at once when a switch names a window it has not reported, and focuses its pane", async () => {
    const read = LISTING_READ;
    // tmux's listing once window @1, holding %2, is made and current, and
    // its client, which now shows it.
    const made = new Map([
      [read, fields(...firstWindow(0), "W", 1, 1, 1, "P", 2, 1)],
      [CLIENTS_READ, fields(...OWN, ...terminal(1))],
    ]);
    const { server, tmux, gate, report } = await model({
      respond: (command) => {
        const output = made.get(command);
        return output === undefined
          ? undefined
          : { kind: "ok", output: [output] };
      },
    });
    bindOrigin(server.client, {
      open: async () => server.client,
      requireOrigin: () => server.client,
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
    gate.hold();
    await settle();
    const selected = server.session(0)?.currentWindow;
    expect(selected?.id).toBe(1);
    expect(server.focus).toBeUndefined();
    gate.release();
    await settle();
    expect(server.window(1)).toBe(selected);
    expect(
      server.focus?.kind === "client" && server.focus.location?.pane_id,
    ).toBe("%2");
    expect(
      tmux.sentCommands.filter((command) => command === read),
    ).toHaveLength(2);
    expect(focused.slice(focused.lastIndexOf(0))).toEqual([0, undefined, 2]);
    stop();
  });

  it("writes no read over a report tmux sent after it, which tmux's next report replaces", async () => {
    const read = LISTING_READ;
    const made = fields(...firstWindow(0), "W", 1, 1, 1, "P", 2, 1);
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === read ? { kind: "ok", output: [made] } : undefined,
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

    expect(tmux.sentCommands.filter((command) => command === read)).toEqual([
      read,
      read,
    ]);
    expect(server.window(1)).toBeUndefined();
    expect(server.session(0)?.currentWindow?.id).toBe(0);
    stop();
  });

  it("reads once for notifications heard together, and again for one tmux wrote after the read's reply", async () => {
    const read = LISTING_READ;
    const { server, tmux, gate, report } = await model();
    const reads = () =>
      tmux.sentCommands.filter((command) => command === read).length;
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 2 });
    gate.hold();
    await settle();
    expect(reads()).toBe(2);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 3 });
    await settle();
    expect(reads()).toBe(2);
    gate.release();
    await settle();
    expect(reads()).toBe(3);
    stop();
  });

  it.each(["before", "after"])(
    "preserves a session rename %s an older listing reply and fills in the missing window",
    async (order) => {
      const made = fields(...firstWindow(0), "W", 1, 1, 1, "P", 2, 1);
      const { server, tmux, gate, report } = await model({
        respond: (command) =>
          command === LISTING_READ ? { kind: "ok", output: [made] } : undefined,
      });
      const stop = autorun(() => void server.sessions);
      await settle();
      report("mobx-listing.1", LISTING);
      const before = tmux.sentCommands.filter(
        (command) => command === LISTING_READ,
      ).length;
      gate.hold();
      tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
      gate.pass();
      await settle();
      tmux.emit({ type: "session-renamed", sessionId: 0, name: "renamed" });
      if (order === "before") gate.overtake();
      gate.release();
      await settle();
      expect(server.session(0)?.currentWindow?.id).toBe(1);
      expect(server.session(0)?.name).toBe("renamed");
      expect(
        tmux.sentCommands.filter((command) => command === LISTING_READ),
      ).toHaveLength(before + 1);
      stop();
    },
  );

  it("reads no more for a notification tmux wrote before the read's reply", async () => {
    const made = fields(...firstWindow(0), "W", 3, 1, 1, "P", 2, 1);
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [made] } : undefined,
    });
    const reads = () =>
      tmux.sentCommands.filter((command) => command === LISTING_READ).length;
    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);

    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 1 });
    gate.hold();
    await settle();
    expect(reads()).toBe(2);
    // tmux moved the session again before it ran the read, whose reply
    // then holds that move too.
    tmux.emit({ type: "session-window-changed", sessionId: 0, windowId: 3 });
    gate.overtake();
    await settle();
    gate.release();
    await settle();
    expect(reads()).toBe(2);
    expect(server.session(0)?.currentWindow?.id).toBe(3);
    expect(server.observation("windows").status).toBe("live");
    stop();
  });

  it("lists a read of the listing its live connection could not send, until tmux next reports the listing", async () => {
    const { server, tmux, gate, report } = await model();

    const stop = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    gate.refuses = (command) => command.includes(LISTING_READ);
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
        command === LISTING_READ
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
      command: LISTING_READ,
    });
    stop();
  });

  it("keeps the subscription proved by a read after a damaged terminator and closes it", async () => {
    const { server, gate } = await model({
      respond: (c) =>
        c === LISTING_READ ? { kind: "ok", output: [LISTING] } : undefined,
    });
    gate.hold();
    const stop = autorun(() => void server.sessions);
    await settle();
    gate.release((parts) => [
      parts.join("").replace(/%end \d+ \d+ /, "%end 1 99999 "),
    ]);
    expect(server.sessions?.length).toBe(1);
    expect(server.held.subscriptions).toEqual([
      { name: "mobx-listing.1", ids: [0] },
    ]);
    expect(server.failures.size).toBe(0);
    stop();
    await settle();
    expect(gate.lines.at(-1)).toBe("refresh-client -B 'mobx-listing.1'");
    expect(server.held.subscriptions).toEqual([]);
  });

  it.each(["before", "during"])(
    "refreshes the retained pane after a resize %s a refused move",
    async (when) => {
      const read = readOf(fieldSpec(PANE_GEOMETRY).format([0]));
      const { server, tmux, gate, report } = await model({
        respond: (command) => {
          if (command.startsWith("refresh-client -B 'mobx-geometry.2':")) {
            return { kind: "error", output: ["refused"] };
          }
          if (command === read)
            return { kind: "ok", output: [fields(0, 0, 0, 40, 24)] };
          return undefined;
        },
      });
      const first = autorun(() => void server.pane(0)?.geometry);
      await settle();
      report("mobx-listing.1", LISTING);
      await settle();
      report("mobx-geometry.1", fields(0, 0, 0, 80, 24));
      expect(server.pane(0)?.geometry?.width).toBe(80);
      gate.hold();
      const second = autorun(() => void server.pane(1)?.geometry);
      if (when === "during") await settle();
      tmux.emit(layoutChange(0, TWO_PANES));
      gate.overtake();
      await settle();
      gate.release();
      await settle();
      expect(server.pane(0)?.geometry?.width).toBe(40);
      expect(server.failures.get("geometry")?.message).toBe("refused");
      expect(
        tmux.sentCommands.filter((c) =>
          c.startsWith("refresh-client -B 'mobx-geometry.2':"),
        ),
      ).toHaveLength(1);
      second();
      first();
    },
  );

  it("reads its panes' geometry again as tmux's layout notice arrives, and holds tmux's geometry, not the layout's cell", async () => {
    const read = readOf(fieldSpec(PANE_GEOMETRY).format([0]));
    // With pane-border-status top, tmux puts %0 a row below its cell and a
    // row shorter.
    const after = fields(0, 0, 1, 40, 23);
    const { server, tmux, report } = await model({
      respond: (command) =>
        command === read ? { kind: "ok", output: [after] } : undefined,
    });
    const stop = autorun(() => void server.pane(0)?.geometry);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-geometry.1", fields(0, 0, 1, 80, 23));

    tmux.emit(layoutChange(0, TWO_PANES));
    expect(server.pane(0)?.geometry).toBeUndefined();
    expect(server.pane(0)?.observation("geometry").status).toBe("waiting");
    await settle();
    expect(tmux.sentCommands.filter((command) => command === read)).toEqual([
      read,
      read,
    ]);
    expect(server.pane(0)?.geometry).toEqual({
      paneId: 0,
      x: 0,
      y: 1,
      width: 40,
      height: 23,
    });

    // A window none of whose panes it reads is not read for.
    const sent = tmux.sentCommands.length;
    tmux.emit(layoutChange(5, layoutString("80x24,0,0,9")));
    await settle();
    expect(
      tmux.sentCommands.slice(sent).filter((command) => command === read),
    ).toEqual([]);
    stop();
  });

  const zoom = (id: number): TmuxMessage => ({
    type: "layout-change",
    windowId: 0,
    ...windowLayoutFields(TWO_PANES, layoutString(`80x24,0,0,${id}`), "*Z"),
  });
  const split = fields(0, TWO_PANES, "", "", 80, 24);

  it("lets an overlay consume rectangles and distinguish hiding, restoration and removal independently", async () => {
    const { server, tmux, report } = await model();
    const drawn: (number | "hide")[] = [];
    const stop = watchValue(
      () => server.pane(1)?.visibleBounds,
      (bounds) => drawn.push(bounds.cols),
      () => drawn.push("hide"),
    );
    expect(server.observation("panes").status).toBe("waiting");
    await settle();
    report("mobx-listing.1", LISTING);
    const pane = server.pane(1);
    if (!pane) throw new Error("missing pane %1");
    const states: string[] = [];
    const off = watchValue(
      () => pane.observation("visibleBounds").status,
      (status) => states.push(status),
    );
    await settle();
    report("mobx-layout.1", split);
    expect(server.window(0)?.observation("zoomedPane").status).toBe("absent");
    expect(server.window(0)?.observation("zoomed").status).toBe("live");
    tmux.emit(zoom(0));
    expect(pane.visibleBounds).toBeUndefined();
    expect(server.window(0)?.zoomedPane?.id).toBe(0);
    tmux.emit(layoutChange(0, TWO_PANES));
    report("mobx-listing.1", fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1));
    expect(drawn).toEqual(["hide", 39, "hide", 39, "hide"]);
    expect(states).toEqual(["waiting", "live", "absent", "live", "gone"]);
    stop();
    await settle();
    expect(server.held.subscriptions).toEqual([]);
    off();
  });

  it("keeps an overlay's last bounds through an unreadable listing refresh", async () => {
    let output = LISTING;
    const { server, tmux } = await model({
      respond: (command) =>
        command === LISTING_READ ? { kind: "ok", output: [output] } : undefined,
    });
    const widths: number[] = [];
    const unavailable = vi.fn();
    const stop = watchValue(
      () => server.pane(0)?.visibleBounds?.cols,
      (cols) => widths.push(cols),
      unavailable,
    );
    await settle();
    tmux.emit(layoutChange(0, TWO_PANES));
    const pane = server.pane(0);
    if (!pane) throw new Error("missing pane %0");
    const health: string[] = [];
    const stopHealth = watchValue(
      () => pane.observation("visibleBounds").status,
      (status) => health.push(status),
    );
    unavailable.mockClear();
    output = "bogus";
    tmux.emit({ type: "sessions-changed" });
    await settle();
    expect(server.pane(0)).toBe(pane);
    expect(pane.visibleBounds?.cols).toBe(40);
    expect(server.observation("panes").status).toBe("interrupted");
    expect(pane.observation("visibleBounds")).toMatchObject({
      status: "interrupted",
      error: { name: "TmuxReplyFormatError" },
    });

    output = LISTING;
    tmux.emit({ type: "sessions-changed" });
    await settle();
    expect(widths).toEqual([40]);
    expect(unavailable).not.toHaveBeenCalled();
    expect(health).toEqual(["live", "interrupted", "live"]);
    stopHealth();
    stop();
  });

  it("delivers the destination layout before any read when a pane moves in one chunk", async () => {
    let output = LISTING + fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1);
    const destination = layoutString("80x24,0,0{40x24,0,0,2,39x24,41,0,1}");
    const layoutRead = readOf(fieldSpec(WINDOW_LAYOUT).format([1]));
    const { server, tmux, gate } = await model({
      respond: (command) => {
        if (command === LISTING_READ) return { kind: "ok", output: [output] };
        if (command === layoutRead)
          return {
            kind: "ok",
            output: [fields(1, destination, "", "", 80, 24)],
          };
        return undefined;
      },
    });
    const seen: (readonly [number | undefined, number | undefined])[] = [];
    const stop = reaction(
      () => {
        const pane = server.pane(1);
        return [pane?.window?.id, pane?.visibleBounds?.cols] as const;
      },
      (value) => seen.push(value),
    );
    await settle();
    tmux.emit(layoutChange(0, TWO_PANES));
    expect(seen.at(-1)).toEqual([0, 39]);

    gate.hold();
    tmux.emit(layoutChange(0, ONE_PANE));
    tmux.emit(layoutChange(1, destination));
    const before = seen.length;
    gate.pass(together);
    expect(seen.slice(before)).toEqual([
      [undefined, undefined],
      [1, 39],
    ]);
    expect(server.pane(1)?.observation("visibleBounds").status).toBe("live");

    output =
      fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1) +
      fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1, "P", 1, 0);
    await settle();
    gate.release();
    const layoutsHeld = () =>
      server.held.subscriptions
        .filter(({ name }) => name.startsWith("mobx-layout."))
        .map(({ ids }) => ids);
    await settle();
    expect(layoutsHeld()).toEqual([[1]]);
    stop();
    await settle();
    expect(layoutsHeld()).toEqual([]);
  });

  it.each([
    ["the reply", false],
    ["the reply", true],
    ["a report of the next generation", false],
    ["a report of the next generation", true],
  ])(
    "keeps the restored layout when %s retires its subscription (equal report: %s)",
    async (retirement, confirmed) => {
      const original =
        LISTING + fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1);
      const moved =
        fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1) +
        fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1, "P", 1, 0);
      const destination = layoutString("80x24,0,0{30x24,0,0,2,49x24,31,0,1}");
      const layoutRead = (id: number) =>
        readOf(fieldSpec(WINDOW_LAYOUT).format([id]));
      const layoutAt = (id: number, layout: string) =>
        fields(id, layout, "", "", 80, 24);
      const layouts = new Map([
        [layoutRead(0), layoutAt(0, TWO_PANES)],
        [layoutRead(1), layoutAt(1, destination)],
      ]);
      let listing = original;
      const { server, tmux, gate, report } = await model({
        respond: (command) => {
          const output =
            command === LISTING_READ ? listing : layouts.get(command);
          return output === undefined
            ? undefined
            : { kind: "ok", output: [output] };
        },
      });
      const seen: (number | undefined)[] = [];
      const stop = reaction(
        () => server.pane(1)?.visibleBounds?.cols,
        (cols) => seen.push(cols),
      );
      await settle();
      expect(seen).toEqual([39]);

      gate.hold();
      listing = moved;
      tmux.emit(layoutChange(0, ONE_PANE));
      tmux.emit(layoutChange(1, destination));
      gate.pass(together);
      await settle();
      expect(tmux.sentCommands).toContain(layoutRead(1));

      listing = original;
      tmux.emit(layoutChange(1, layoutString("80x24,0,0,2")));
      gate.overtake();
      tmux.emit(layoutChange(0, TWO_PANES));
      gate.overtake();
      const transitions = [39, undefined, 49, undefined, 39];
      expect(seen).toEqual(transitions);

      if (confirmed) {
        report("mobx-layout.1", layoutAt(0, TWO_PANES));
        gate.overtake();
      }
      if (retirement !== "the reply") {
        report("mobx-layout.2", layoutAt(1, destination));
        gate.overtake();
      }
      gate.release(together);
      expect(seen).toEqual(transitions);
      await settle();
      expect(seen).toEqual(transitions);
      stop();
    },
  );

  it("observes health alone, releases it and reports only real values including a zero exit", async () => {
    const { server, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const pane = server.pane(0);
    if (!pane) throw new Error("missing pane %0");
    const health: string[] = [];
    const mode = watchValue(
      () => pane.observation("mode").status,
      (status) => health.push(status),
    );
    const exits: number[] = [];
    const exit = watchValue(
      () => pane.exit,
      (result) => {
        if (result.kind === "status") exits.push(result.status);
      },
    );
    await settle();
    report("mobx-mode.1", fields(0, ""));
    expect(pane.mode).toBeUndefined();
    report("mobx-mode.1", fields(0, "copy-mode"));
    report("mobx-mode.1", "invalid");
    report("mobx-mode.1", fields(0, ""));
    expect(health.slice(-4)).toEqual([
      "absent",
      "live",
      "interrupted",
      "absent",
    ]);
    report("mobx-process.1", fields(0, 0, 123, "", ""));
    expect(pane.exit).toBeUndefined();
    expect(pane.observation("exit").status).toBe("absent");
    expect(pane.pid).toBe(123);
    report("mobx-process.1", fields(0, 1, 123, 0, ""));
    expect(pane.pid).toBeUndefined();
    expect(pane.observation("pid").status).toBe("absent");
    expect(exits).toEqual([0]);
    mode();
    exit();
    await settle();
    expect(server.held.subscriptions.map((s) => s.name)).toEqual([
      "mobx-listing.1",
    ]);
    server.dispose();
    expect(pane.observation("mode").status).toBe("interrupted");
    expect(server.observation("clients").status).toBe("interrupted");
    listing();
  });

  it("shares two overlays without waking the picker or reading pane output", async () => {
    const { server, tmux, gate, report } = await model();
    const requests: string[] = [];
    const off = server.onTrace((event) => {
      if (event.event === "line") {
        for (const request of event.requests)
          requests.push(request.feed + " " + request.operation);
      }
    });
    const picks: string[] = [];
    const picker = autorun(() => {
      const sessions = server.sessions;
      if (sessions)
        picks.push(sessions.map((s) => s.id + " " + s.name).join(","));
    });
    const overlay = (widths: number[]) =>
      autorun(() => {
        const bounds = server.pane(0)?.visibleBounds;
        if (bounds) widths.push(bounds.cols);
      });
    const a: number[] = [];
    const b: number[] = [];
    const first = overlay(a);
    const second = overlay(b);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    report("mobx-layout.1", split);
    expect(requests).toEqual([
      "listing move",
      "listing read",
      "layout move",
      "layout read",
    ]);
    expect(server.held.panes).toEqual([]);
    expect(tmux.sentCommands.some((c) => c.includes("capture-pane"))).toBe(
      false,
    );
    requests.length = 0;
    picks.length = 0;

    gate.hold();
    for (const paneId of [1, 0])
      tmux.emit({ type: "window-pane-changed", windowId: 0, paneId });
    for (const name of ["renamed", "main"])
      tmux.emit({ type: "session-renamed", sessionId: 0, name });
    // Only the right pane changes size.
    tmux.emit(
      layoutChange(0, layoutString("90x24,0,0{40x24,0,0,0,49x24,41,0,1}")),
    );
    tmux.emit(zoom(0));
    tmux.emit(layoutChange(0, TWO_PANES));
    gate.pass(together);
    await settle();
    expect(picks).toEqual(["0 renamed", "0 main"]);
    expect(a).toEqual([40, 80, 40]);
    expect(b).toEqual(a);
    expect(requests).toEqual([]);
    gate.release();

    first();
    await settle();
    expect(requests).toEqual([]);
    tmux.emit(zoom(0));
    expect(a).toEqual([40, 80, 40]);
    expect(b).toEqual([40, 80, 40, 80]);
    second();
    await settle();
    expect(requests).toEqual(["layout move"]);
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "new", "W", 1, 0, 1, "P", 2, 1),
    );
    report("mobx-listing.1", LISTING);
    expect(picks.slice(-2)).toEqual(["0 main,1 new", "0 main"]);
    picker();
    await settle();
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
    off();
  });

  for (const [name, cut] of [
    ["one read", together],
    ["separate reads", asWritten],
    [
      "fragmented messages",
      (chunks: readonly string[]) => [...chunks.join("")],
    ],
  ] as const) {
    it(`moves the overlay before any follow-up reply in ${name}`, async () => {
      const { server, tmux, gate, report } = await model();
      const frames: unknown[] = [];
      const stop = autorun(() => {
        const window = server.window(0);
        const a = server.pane(0)?.visibleBounds;
        const b = server.pane(1)?.visibleBounds;
        frames.push([window?.zoomed, window?.zoomedPane?.id, a?.cols, b?.x]);
      });
      await settle();
      report("mobx-listing.1", LISTING);
      await settle();
      report("mobx-layout.1", split);
      expect(frames.at(-1)).toEqual([false, undefined, 40, 41]);
      frames.length = 0;
      gate.hold();
      tmux.emit(zoom(0));
      tmux.emit(zoom(0));
      tmux.emit(layoutChange(0, TWO_PANES));
      tmux.emit(
        layoutChange(0, layoutString("80x24,0,0{31x24,0,0,0,48x24,32,0,1}")),
      );
      gate.pass(cut);
      await settle();
      expect(frames).toEqual([
        [true, 0, 80, undefined],
        [false, undefined, 40, 41],
        [false, undefined, 31, 32],
      ]);
      gate.release();
      expect(frames).toHaveLength(3);
      const read = readOf(fieldSpec(WINDOW_LAYOUT).format([0]));
      expect(tmux.sentCommands.filter((c) => c === read)).toHaveLength(1);
      stop();
    });
  }

  it("keeps the reported zoom through a late initial read and a change of zoomed pane", async () => {
    const read = readOf(fieldSpec(WINDOW_LAYOUT).format([0]));
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === read ? { kind: "ok", output: [split] } : undefined,
    });
    const seen: unknown[] = [];
    const stop = autorun(() => {
      const window = server.window(0);
      if (window?.zoomed !== undefined) {
        seen.push([
          window.zoomedPane?.id,
          server.pane(0)?.visibleBounds?.cols,
          server.pane(1)?.visibleBounds?.cols,
        ]);
      }
    });
    await settle();
    report("mobx-listing.1", LISTING);
    gate.hold();
    await settle();
    tmux.emit(zoom(0));
    gate.overtake();
    expect(seen).toEqual([[0, 80, undefined]]);
    gate.release();
    tmux.emit(zoom(1));
    expect(seen).toEqual([
      [0, 80, undefined],
      [1, undefined, 80],
    ]);
    expect(server.pane(0)?.visibleBounds).toBeUndefined();
    stop();
  });

  it("recovers an unreadable layout without rolling back the next valid report", async () => {
    const read = readOf(fieldSpec(WINDOW_LAYOUT).format([0]));
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [LISTING] }
          : command === read
            ? { kind: "ok", output: [split] }
            : undefined,
    });
    const stop = autorun(() => void server.window(0)?.zoomed);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    expect(server.window(0)?.zoomed).toBe(false);
    gate.hold();
    tmux.emit(layoutChange(0, "80x24"));
    gate.pass();
    await settle();
    expect(tmux.sentCommands.filter((c) => c === read)).toHaveLength(2);
    tmux.emit(zoom(1));
    gate.overtake();
    expect(server.window(0)?.zoomedPane?.id).toBe(1);
    gate.release();
    expect(server.window(0)?.zoomedPane?.id).toBe(1);
    stop();
  });

  it("keeps short-lived sessions reported alongside a compatible split", async () => {
    const listing = fields(
      ...LISTING_RECORDS,
      "P",
      2,
      0,
      "S",
      1,
      "short",
      "W",
      1,
      0,
      1,
      "P",
      3,
      1,
    );
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [listing] }
          : undefined,
    });
    const seen: number[] = [];
    const stop = watchValue(
      () => server.sessions?.length,
      (count) => seen.push(count),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    seen.length = 0;
    tmux.emit({ type: "sessions-changed" });
    gate.hold();
    await settle();
    tmux.emit(
      layoutChange(
        0,
        layoutString("80x24,0,0{25x24,0,0,0,25x24,26,0,1,28x24,52,0,2}"),
      ),
    );
    gate.overtake();
    gate.release();
    expect(server.session(1)?.name).toBe("short");
    report("mobx-listing.1", fields(...LISTING_RECORDS, "P", 2, 0));
    expect(seen).toEqual([2, 1]);
    stop();
  });

  it("cannot retire a newly zoomed pane with a membership read issued before the split", async () => {
    let listing = LISTING;
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [listing] }
          : undefined,
    });
    const seen: (number | undefined)[] = [];
    const stop = reaction(
      () => server.window(0)?.zoomedPane?.visibleBounds?.cols,
      (cols) => seen.push(cols),
    );
    await settle();
    gate.hold();
    tmux.emit({ type: "sessions-changed" });
    gate.pass();
    await settle();
    listing = fields(...LISTING_RECORDS, "P", 2, 0);
    const three = layoutString(
      "80x24,0,0{25x24,0,0,0,25x24,26,0,1,28x24,52,0,2}",
    );
    tmux.emit({
      type: "layout-change",
      windowId: 0,
      ...windowLayoutFields(three, layoutString("80x24,0,0,2"), "*Z"),
    });
    gate.overtake();
    const zoomed = server.window(0)?.zoomedPane;
    expect(zoomed?.id).toBe(2);
    gate.pass();
    expect(zoomed?.observation("visibleBounds").status).toBe("live");
    expect(server.observation("panes").status).toBe("waiting");
    await settle();
    gate.release();
    expect(server.pane(2)).toBe(zoomed);
    expect(server.observation("panes").status).toBe("live");
    expect(seen).toEqual([80]);
    stop();
  });

  it("exposes a newly zoomed pane before the listing catches up and clears an empty tiled layout", async () => {
    const { server, tmux, report, gate } = await model();
    const stop = autorun(
      () => void server.window(0)?.zoomedPane?.visibleBounds,
    );
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    gate.hold();
    const next = layoutString("80x24,0,0,2");
    const zoomNew = () =>
      tmux.emit({
        type: "layout-change",
        windowId: 0,
        ...windowLayoutFields(next, next, "*Z"),
      });
    zoomNew();
    gate.pass();
    expect(server.window(0)?.zoomedPane?.visibleBounds).toEqual({
      x: 0,
      y: 0,
      cols: 80,
      rows: 24,
    });
    const pane = server.window(0)?.zoomedPane;
    const widths: (number | undefined)[] = [];
    const overlay = autorun(() => widths.push(pane?.visibleBounds?.cols));
    tmux.emit(layoutChange(0, TWO_PANES));
    zoomNew();
    gate.pass(together);
    expect(widths).toEqual([80, undefined, 80]);
    overlay();
    tmux.emit(layoutChange(0, "0000,"));
    gate.pass();
    expect(server.window(0)?.zoomed).toBe(false);
    expect(server.window(0)?.width).toBeUndefined();
    gate.release();
    stop();
  });

  it("publishes a sampled zoom and the new pane's placement together", async () => {
    const { server, tmux, gate, report } = await model();
    const frames: unknown[] = [];
    const stop = autorun(() => {
      const window = server.window(0);
      const zoomed = window?.zoomedPane;
      const pane = server.pane(2);
      frames.push([
        window?.observation("zoomedPane").status,
        zoomed?.id,
        zoomed === pane && pane?.window === window,
        pane?.visibleBounds?.cols,
        pane?.observation("visibleBounds").status,
        server.pane(1)?.observation("visibleBounds").status,
      ]);
    });
    await settle();
    report("mobx-listing.1", LISTING);
    const screen = autorun(() => void server.panesOnScreen);
    await settle();
    report("mobx-clients.1", CLIENTS);
    await settle();
    report("mobx-status.1", fields(0, "on", "bottom"));
    gate.hold();
    const three = layoutString(
      "80x24,0,0{25x24,0,0,0,25x24,26,0,1,28x24,52,0,2}",
    );
    report(
      "mobx-layout.1",
      fields(0, three, layoutString("80x24,0,0,2"), "Z", 80, 24),
    );
    const before = frames.length;
    gate.pass();
    expect(frames.slice(before)).toEqual([
      ["live", 2, true, 80, "live", "absent"],
    ]);
    expect(server.pane(2)).toBe(server.window(0)?.zoomedPane);
    expect(server.panesOnScreen).toBeUndefined();
    await settle();
    expect(tmux.sentCommands).toContain(
      readOf(fieldSpec(PANE_GEOMETRY).format([2])),
    );
    report("mobx-geometry.2", fields(2, 0, 0, 80, 23));
    gate.overtake();
    expect(server.panesOnScreen?.map(({ id }) => id)).toEqual([2]);
    expect(server.observation("panes").status).toBe("waiting");
    screen();
    stop();
    gate.release();
  });

  it("cannot move a pane back with its source window's first layout reply", async () => {
    const otherWindow = fields("W", 1, 1, 0, "P", 2, 1);
    let listing = LISTING + otherWindow;
    const otherLayout = fields(1, layoutString("60x24,0,0,2"), "", "", 60, 24);
    let layout = fields(0, TWO_PANES, ONE_PANE, "Z", 80, 24) + otherLayout;
    const read = readOf(fieldSpec(WINDOW_LAYOUT).format([0, 1]));
    const { server, tmux, gate } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [listing] }
          : command === read
            ? { kind: "ok", output: [layout] }
            : undefined,
    });
    const picker = autorun(() => void server.windows);
    await settle();
    gate.hold();
    const seen: unknown[] = [];
    const stop = autorun(() => {
      seen.push([
        server.pane(0)?.window?.id,
        server.window(0)?.zoomed,
        server.window(1)?.width,
      ]);
    });
    await settle();
    expect(tmux.sentCommands).toContain(read);
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 0 });
    gate.overtake();
    expect(seen.at(-1)).toEqual([1, undefined, undefined]);
    listing =
      fields("S", 0, "main", "W", 0, 0, 1, "P", 1, 1) +
      otherWindow +
      fields("P", 0, 0);
    layout =
      fields(0, layoutString("80x24,0,0,1"), "", "", 80, 24) + otherLayout;
    const before = seen.length;
    gate.pass();
    expect(seen.slice(before)).toEqual([[1, undefined, 60]]);
    await settle();
    gate.release();
    expect(seen.at(-1)).toEqual([1, false, 60]);
    stop();
    picker();
  });

  it.each(["active pane notice", "listing move", "listing removal"])(
    "expires a contradicted zoom before layout recovery after a %s",
    async (evidence) => {
      const original = fields(
        ...LISTING_RECORDS,
        "S",
        1,
        "other",
        "W",
        1,
        0,
        1,
        "P",
        2,
        1,
      );
      const moved =
        fields(
          "S",
          0,
          "main",
          "W",
          0,
          0,
          1,
          "P",
          1,
          1,
          "S",
          1,
          "other",
          "W",
          1,
          0,
          1,
          "P",
          2,
          1,
        ) + (evidence === "listing removal" ? "" : fields("P", 0, 0));
      const other = fields(1, layoutString("80x24,0,0,2"), "", "", 80, 24);
      const zoomed = fields(0, TWO_PANES, ONE_PANE, "Z", 80, 24);
      const restored = fields(0, layoutString("80x24,0,0,1"), "", "", 80, 24);
      const layoutRead = readOf(fieldSpec(WINDOW_LAYOUT).format([0, 1]));
      const geometryRead = readOf(fieldSpec(PANE_GEOMETRY).format([0, 1]));
      const remainingGeometryRead = readOf(
        fieldSpec(PANE_GEOMETRY).format([1]),
      );
      let listing = original;
      let layout = zoomed + other;
      let geometry = fields(0, 0, 0, 80, 24, 1, 41, 0, 39, 24);
      const { server, tmux, gate, report } = await model({
        respond: (command) => {
          const output = new Map([
            [LISTING_READ, listing],
            [layoutRead, layout],
            [geometryRead, geometry],
            [remainingGeometryRead, fields(1, 0, 0, 80, 24)],
          ]).get(command);
          return output === undefined
            ? undefined
            : { kind: "ok", output: [output] };
        },
      });
      const frames: unknown[] = [];
      const stop = autorun(() => {
        const window = server.window(0);
        const remaining = server.pane(1);
        frames.push([
          window?.zoomedPane?.id,
          window?.observation("zoomedPane").status,
          server.pane(0)?.window?.id,
          remaining?.visibleBounds?.cols,
          remaining?.observation("visibleBounds").status,
          remaining?.geometry?.width,
          remaining?.observation("geometry").status,
        ]);
        void server.pane(0)?.geometry;
      });
      await settle();
      report("mobx-layout.1", zoomed);
      expect(frames.at(-1)).toEqual([
        0,
        "live",
        0,
        undefined,
        "absent",
        39,
        "live",
      ]);
      gate.hold();
      const observeOther = autorun(() => void server.window(1)?.width);
      await settle();
      expect(tmux.sentCommands).toContain(layoutRead);

      listing = moved;
      layout = restored + other;
      geometry = fields(0, 0, 0, 40, 24, 1, 0, 0, 80, 24);
      if (evidence === "active pane notice")
        tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 0 });
      else report("mobx-listing.1", moved);
      const before = frames.length;
      gate.overtake();
      const destination = evidence === "listing removal" ? undefined : 1;
      const waiting = [
        undefined,
        "waiting",
        destination,
        undefined,
        "waiting",
        undefined,
        "waiting",
      ];
      expect(frames.slice(before)).toEqual([waiting]);
      gate.pass();
      expect(frames.at(-1)).toEqual(waiting);
      await settle();
      gate.release();
      await settle();
      expect(frames.at(-1)).toEqual([
        undefined,
        "absent",
        destination,
        80,
        "live",
        80,
        "live",
      ]);
      observeOther();
      stop();
    },
  );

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

  it("retires saved fields when membership ends, even before the field subscription catches up", async () => {
    const { server, report } = await model();
    const listing = autorun(() => void server.sessions);
    await settle();
    report("mobx-listing.1", LISTING);
    const pane = server.pane(0);
    const window = server.window(0);
    if (!pane || !window) throw new Error("missing selected resources");
    const titles: (string | undefined)[] = [];
    const stop = autorun(() => {
      titles.push(pane.title);
      void window.width;
    });
    await settle();
    report("mobx-title.1", fields(0, "editor"));
    report("mobx-layout.1", split);
    expect(window.width).toBe(80);
    report("mobx-listing.1", fields("S", 1, "other", "W", 1, 0, 1, "P", 2, 1));
    report("mobx-title.1", fields(0, "late"));
    expect(titles.at(-1)).toBeUndefined();
    expect(titles).toContain("editor");
    expect(window.width).toBeUndefined();
    expect(pane.observation("title").status).toBe("gone");
    await settle();
    expect(server.held.subscriptions.map((s) => s.name)).toEqual([
      "mobx-listing.1",
    ]);
    stop();
    listing();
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
    const onClose: string[] = [];
    const stopClose = autorun(() => {
      if (server.connection.status === "closed")
        onClose.push(server.client.startupState.status);
    });
    const seen: (number | undefined)[] = [];
    const stop = autorun(() => void seen.push(server.sessions?.length));
    await settle();
    report("mobx-listing.1", LISTING);

    server.dispose();
    stopClose();
    expect(onClose).toEqual(["ended"]);
    expect(server.connection).toEqual({ status: "closed", reason: "disposed" });
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
    expect(seen).toEqual([undefined, 0, 1, undefined]);
    stop();
  });
});

describe("a pane's screen", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps a helper layout ahead of delayed primary samples until the helper detaches", async () => {
    const remote = new MockTmuxServer(replies({}));
    const client = new TmuxClient(remote, watchServerOptions);
    vi.spyOn(watchers, "spawnWatcherProcess").mockReturnValue({
      client,
      transport: remote,
    });
    const initial = fields(0, TWO_PANES, TWO_PANES, "*", 80, 24);
    const reads = new Map([
      [LISTING_READ, LISTING],
      [readOf(fieldSpec(WINDOW_LAYOUT).format([0])), initial],
    ]);
    const { server, tmux, report, gate } = await model({
      respond(command) {
        const output = reads.get(command);
        return output === undefined
          ? undefined
          : { kind: "ok", output: [output] };
      },
    });
    tmux.emit({ type: "session-changed", sessionId: 1, name: "second" });
    const bounds = autorun(() => void server.pane(0)?.visibleBounds);
    await settle();
    report("mobx-listing.1", LISTING);
    const content = autorun(() => void server.pane(0)?.content);
    await settle();
    remote.start();
    await settle();
    expect(server.pane(0)?.content).toBeDefined();
    const sample = () => report("mobx-layout.1", initial);
    const zoom = () =>
      remote.emit({
        type: "layout-change",
        windowId: 0,
        ...windowLayoutFields(TWO_PANES, ONE_PANE, "*Z"),
      });
    zoom();
    expect(server.pane(0)?.visibleBounds?.cols).toBe(80);
    sample();
    expect(server.pane(0)?.visibleBounds?.cols).toBe(80);
    gate.hold();
    remote.emit(layoutChange(0, "bad"));
    await settle();
    zoom();
    remote.emit(layoutChange(0, "bad"));
    gate.release();
    expect(server.pane(0)?.visibleBounds).toBeUndefined();
    expect(server.pane(0)?.observation("visibleBounds").status).toBe(
      "interrupted",
    );
    await settle();
    expect(server.pane(0)?.visibleBounds?.cols).toBe(40);
    expect(server.pane(0)?.observation("visibleBounds").status).toBe("live");
    expect(server.failures.has("layout @0")).toBe(false);
    zoom();
    content();
    await settle();
    sample();
    expect(server.pane(0)?.visibleBounds?.cols).toBe(40);
    const saved = server.pane(0);
    report("mobx-listing.1", fields("S", 1, "second", "W", 1, 0, 1, "P", 2, 1));
    expect(saved?.visibleBounds).toBeUndefined();
    bounds();
  });

  const quietPane: Scenario = {
    respond: (command) =>
      command.includes("capture-pane")
        ? { kind: "ok", output: ["idle"] }
        : command.includes(SEED_STATE_FORMAT)
          ? { kind: "ok", output: [seedCaptureFooter()] }
          : undefined,
  };

  it("stops showing a contradicted placement and adopts a reported move before the links arrive", async () => {
    const { server, tmux, gate, report } = await model(quietPane);
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(
      () => void [server.pane(1)?.geometry, server.pane(1)?.preview],
    );
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "W", 1, 1, 0, "P", 2, 1),
    );
    await ticks();
    report("mobx-geometry.1", fields(1, 41, 0, 39, 24));
    const pane = server.pane(1);
    if (!pane) throw new Error("missing pane %1");
    expect(pane.preview.status).toBe("live");
    expect(pane.geometry?.width).toBe(39);
    gate.hold();
    tmux.emit(layoutChange(0, ONE_PANE));
    gate.pass();
    expect(pane.preview.status).toBe("waiting");
    expect(pane.geometry).toBeUndefined();
    expect(pane.observation("window").status).toBe("waiting");
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 1 });
    gate.pass();
    expect(server.window(1)?.activePane).toBe(pane);
    expect(pane.window).toBe(server.window(1));
    expect(pane.observation("window").status).toBe("live");
    expect(server.window(0)?.panes).not.toContain(pane);
    stop();
    gate.release();
  });

  it("keeps a live preview during an unrelated session's membership change", async () => {
    const next = fields(
      ...LISTING_RECORDS,
      "S",
      1,
      "other",
      "W",
      1,
      0,
      1,
      "P",
      2,
      0,
      "P",
      3,
      1,
    );
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command === LISTING_READ
          ? { kind: "ok", output: [next] }
          : quietPane.respond?.(command),
    });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const states: string[] = [];
    const stop = watchValue(
      () => server.pane(0)?.preview.status,
      (state) => states.push(state),
    );
    await ticks();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "other", "W", 1, 0, 1, "P", 2, 1),
    );
    expect(states.at(-1)).toBe("live");
    states.length = 0;
    gate.hold();
    tmux.emit({ type: "window-pane-changed", windowId: 1, paneId: 3 });
    gate.pass();
    await settle();
    expect(server.held.panes).toEqual([0]);
    gate.release();
    await ticks();
    expect(states).toEqual([]);
    expect(
      tmux.sentCommands.filter((command) => command.includes("capture-pane")),
    ).toHaveLength(1);
    stop();
  });

  it("interrupts only the helper's preview before a stale capture arrives", async () => {
    const remote = new MockTmuxServer(replies(quietPane));
    const gate = new Gate(remote);
    vi.spyOn(watchers, "spawnWatcherProcess").mockReturnValue({
      client: new TmuxClient(gate, watchServerOptions),
      transport: gate,
    });
    const { server, tmux, report } = await model(quietPane);
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const listing = autorun(() => void server.sessions);
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "second", "W", 1, 0, 1, "P", 2, 1),
    );
    const follow = (id: number, seen: string[]) => {
      const pane = server.pane(id);
      if (!pane) throw new Error(`missing pane %${id}`);
      return autorun(() => {
        const state = pane.preview;
        seen.push(
          state.status === "live"
            ? state.rows[0].trimEnd()
            : state.status === "interrupted"
              ? `interrupted: ${state.error.message}`
              : state.status,
        );
      });
    };
    const local: string[] = [];
    const seen: string[] = [];
    const primary = follow(0, local);
    const helper = follow(2, seen);
    listing();
    await settle();
    remote.start();
    await ticks();
    expect(seen).toEqual(["waiting", "idle"]);

    // [LAW:no-ambient-temporal-coupling] Render the last bytes while the
    // resize's capture is held. tmux can send %exit before its reply.
    gate.hold();
    remote.emitOutput(2, new TextEncoder().encode("done"));
    remote.emit(layoutChange(1, layoutString("40x24,0,0,2")));
    gate.pass(together);
    await ticks();
    expect(seen).toEqual(["waiting", "idle", "done"]);
    remote.emit({ type: "exit", reason: "helper detached" });
    gate.overtake();
    const interrupted = [
      "waiting",
      "idle",
      "done",
      "interrupted: helper detached",
    ];
    expect(seen).toEqual(interrupted);
    gate.release((written) => {
      expect(written.join("")).toContain("idle");
      return written;
    });
    tmux.emitOutput(0, new TextEncoder().encode("next"));
    await ticks();
    expect(seen).toEqual(interrupted);
    expect(local).toEqual(["waiting", "idle", "next"]);
    expect(server.connection.status).toBe("ready");
    helper();
    primary();
    await settle();
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
    server.dispose();
  });

  it("reports tmux's reason when a secondary session disappears during attach", async () => {
    const remote = new MockTmuxServer(replies({}));
    const client = new TmuxClient(remote, watchServerOptions);
    vi.spyOn(watchers, "spawnWatcherProcess").mockReturnValue({
      client,
      transport: remote,
    });
    const { server, tmux, report } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(() => void server.sessions);
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "second", "W", 1, 0, 1, "P", 2, 1),
    );
    const pane = server.pane(2);
    if (!pane) throw new Error("missing pane %2");
    const seen: string[] = [];
    const content = autorun(() => {
      const state = pane.preview;
      seen.push(
        state.status === "interrupted" ? state.error.message : state.status,
      );
    });
    await settle();
    expect(pane.content).toBeUndefined();
    remote.emit({ type: "exit", reason: "can't find session: 1" });
    expect(seen).toEqual(["waiting", "can't find session: 1"]);
    remote.close();
    await settle();
    expect(server.failures.get("session $1")?.message).toBe(
      "can't find session: 1",
    );
    content();
    stop();
  });

  it("cancels an unfinished attachment and hides it through the final stale clients report", async () => {
    const remote = new MockTmuxServer(replies({}));
    const client = new TmuxClient(remote, watchServerOptions);
    const opened = vi
      .spyOn(watchers, "spawnWatcherProcess")
      .mockReturnValue({ client, transport: remote });
    const { server, tmux, report, gate } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const lists: number[][] = [];
    const stop = autorun(() => {
      void server.sessions;
      if (server.clients) lists.push(server.clients.map((c) => c.pid));
    });
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "second", "W", 1, 0, 1, "P", 2, 1),
    );
    const content = autorun(() => void server.pane(2)?.content);
    await settle();
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({ targetSession: 1 }),
    );
    expect(client.connectionState.status).toBe("connecting");
    const attached = fields(
      ...OWN,
      ...terminal(0),
      301,
      "client-301",
      "",
      "attached,control-mode,UTF-8",
      1,
      1,
      80,
      "",
      "",
      "",
    );
    report("mobx-clients.1", attached);
    expect(server.clients?.map((c) => c.pid)).toEqual([200]);
    gate.hold();
    report("mobx-clients.1", CLIENTS);
    report("mobx-clients.1", attached);
    content();
    await settle();
    expect(client.connectionState.status).toBe("closed");
    expect(server.clients?.map((c) => c.pid)).toEqual([200]);
    gate.release();
    expect(lists.flat()).not.toContain(301);
    // After the detach has reached the primary, another process can reuse the PID.
    report("mobx-clients.1", CLIENTS);
    report("mobx-clients.1", attached);
    expect(server.clients?.map((c) => c.pid)).toEqual([200, 301]);
    stop();
  });

  it("ends the output and recaptures after a round trip to another session in one chunk", async () => {
    let shown = "BEFORE";
    const { server, tmux, gate, report } = await model({
      respond: (c) =>
        c.includes("capture-pane")
          ? { kind: "ok", output: [shown] }
          : c.includes(SEED_STATE_FORMAT)
            ? { kind: "ok", output: [seedCaptureFooter()] }
            : undefined,
    });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const row = () => server.pane(0)?.content?.screen.rows?.[0].trimEnd();
    const stop = autorun(() => void row());
    await settle();
    report(
      "mobx-listing.1",
      fields(...LISTING_RECORDS, "S", 1, "second", "W", 1, 0, 1, "P", 2, 1),
    );
    await ticks();
    expect(row()).toBe("BEFORE");
    const end = vi.fn();
    const release = server.pane(0)?.content?.output({ write: vi.fn(), end });
    gate.hold();
    tmux.emit({ type: "session-changed", sessionId: 1, name: "second" });
    shown = "AFTER";
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    gate.release(together);
    await ticks();
    expect(end).toHaveBeenCalledOnce();
    expect(row()).toBe("AFTER");
    release?.();
    expect(end).toHaveBeenCalledOnce();
    stop();
  });

  it.each(["before", "after"])(
    "reports a pause during the first capture when output started %s observation",
    async (when) => {
      const { server, tmux, gate, report } = await model(quietPane);
      tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
      const listing = autorun(() => void server.panes);
      await settle();
      report("mobx-listing.1", LISTING);
      tmux.emit({ type: "pause", paneId: 0 });
      const write = vi.fn();
      const output =
        when === "before"
          ? server.pane(0)?.content?.output({ write, end: vi.fn() })
          : undefined;
      if (when === "before") {
        tmux.emit({ type: "continue", paneId: 0 });
        tmux.emitOutput(0, new TextEncoder().encode("running"));
        expect(write).toHaveBeenCalledOnce();
      }
      gate.hold();
      const seen: string[] = [];
      const stop = autorun(() => {
        const pane = server.pane(0);
        if (pane) seen.push(pane.preview.status);
      });
      await settle();
      expect(seen).toEqual(["waiting"]);
      if (when === "after") {
        tmux.emit({ type: "continue", paneId: 0 });
        gate.overtake();
        await settle();
      }
      expect(gate.lines.some((line) => line.includes("capture-pane"))).toBe(
        true,
      );
      tmux.emit({ type: "pause", paneId: 0 });
      gate.overtake();
      expect(seen).toEqual(["waiting", "interrupted"]);
      gate.release();
      await ticks();
      expect(seen).toEqual(["waiting", "interrupted"]);
      stop();
      output?.();
      listing();
      server.dispose();
    },
  );

  it.each(["first", "shared"])(
    "waits through a pending idle pause as the %s reader",
    async (reader) => {
      const { server, tmux, gate, report } = await model({
        respond: (command) =>
          command.startsWith("list-panes")
            ? { kind: "ok", output: ["%0 @0 $0 0"] }
            : quietPane.respond?.(command),
      });
      tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
      const listing = autorun(() => void server.panes);
      await settle();
      report("mobx-listing.1", LISTING);
      expect(gate.lines).toContain("refresh-client -A '%0:pause'");
      gate.hold();
      const output =
        reader === "shared"
          ? server.pane(0)?.content?.output({ write: vi.fn(), end: vi.fn() })
          : undefined;
      const seen: string[] = [];
      const stop = autorun(() => {
        const pane = server.pane(0);
        if (pane) seen.push(pane.preview.status);
      });
      await settle();
      tmux.emit({ type: "pause", paneId: 0 });
      gate.overtake();
      expect(seen).toEqual(["waiting"]);
      tmux.emit({ type: "continue", paneId: 0 });
      gate.overtake();
      gate.release();
      await ticks();
      expect(seen).toEqual(["waiting", "live"]);
      stop();
      output?.();
      listing();
      server.dispose();
    },
  );

  it("distinguishes a refused initial continue from waiting for a quiet screen", async () => {
    const { server, tmux, report } = await model({
      respond: (command) =>
        command.includes("%0:continue")
          ? { kind: "error", output: ["resume denied"] }
          : undefined,
    });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const listing = autorun(() => void server.panes);
    await settle();
    report("mobx-listing.1", LISTING);
    tmux.emit({ type: "pause", paneId: 0 });
    const stop = autorun(() => void server.pane(0)?.preview);
    await settle();
    const state = server.pane(0)?.preview;
    expect(state?.status).toBe("interrupted");
    if (state?.status === "interrupted")
      expect(state.error.message).toContain("resume denied");
    stop();
    listing();
    server.dispose();
  });

  it("holds a drawing that cannot start as the screen's failure while it is observed", async () => {
    const attach = vi
      .spyOn(PaneStream.prototype, "attach")
      .mockImplementation(() => {
        throw new Error("no terminal");
      });
    const { server, tmux, report } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(() => void server.pane(0)?.preview);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    expect(server.pane(0)?.preview).toMatchObject({
      status: "interrupted",
      error: new Error("no terminal"),
    });
    expect(attach).toHaveBeenCalledOnce();
    expect(server.failures.get("screen %0")?.message).toBe("no terminal");
    expect(server.pane(0)?.content?.screen.rows).toBeUndefined();

    stop();
    await settle();
    expect(server.failures.has("screen %0")).toBe(false);
  });
  // A layout change has the screen take its picture again; the pane's output
  // tmux wrote after the change is in that picture, and its output before
  // the change is drawn at once.
  it.each([
    { written: "a layout change, then output", cut: together, row: "hello" },
    {
      written: "output, then a layout change",
      cut: (written: readonly string[]) => [[...written].reverse().join("")],
      row: "Xello",
    },
  ])("takes $written in one chunk in that order", async ({ cut, row }) => {
    let resized = false;
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command.includes("capture-pane")
          ? { kind: "ok", output: [resized ? "Xello" : "hello"] }
          : command.includes(SEED_STATE_FORMAT)
            ? {
                kind: "ok",
                output: [seedCaptureFooter({ pane_width: resized ? 40 : 80 })],
              }
            : undefined,
    });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const firstRow = () => server.pane(0)?.content?.screen.rows?.[0]?.trimEnd();
    const stop = autorun(() => void firstRow());
    await settle();
    report("mobx-listing.1", LISTING);
    await ticks();
    expect(firstRow()).toBe("hello");

    gate.hold();
    tmux.emit(layoutChange(0, TWO_PANES));
    tmux.emitOutput(0, new TextEncoder().encode("X"));
    resized = true;
    gate.pass(cut);
    await ticks();
    expect(firstRow()).toBe(row);

    // The picture tmux took after both.
    gate.release();
    await ticks();
    expect(firstRow()).toBe("Xello");
    expect(server.pane(0)?.content?.screen.rows?.[0]).toHaveLength(40);
    stop();
  });

  it("interrupts a preview on pause during a resize until a fresh capture is drawn", async () => {
    let picture = "before";
    const { server, tmux, gate, report } = await model({
      respond: (command) =>
        command.includes("capture-pane")
          ? { kind: "ok", output: [picture] }
          : command.includes(SEED_STATE_FORMAT)
            ? { kind: "ok", output: [seedCaptureFooter()] }
            : undefined,
    });
    // [LAW:no-ambient-temporal-coupling] A stream hands its seed to xterm
    //   before announcing live. Pause at that point to leave the seed
    //   queued for parsing across a second gap.
    const attach = PaneStream.prototype.attach;
    vi.spyOn(PaneStream.prototype, "attach").mockImplementationOnce(function (
      this: PaneStream,
      ...args
    ) {
      this.on("state-changed", (state) => {
        if (state === "live" && picture === "queued") {
          tmux.emit({ type: "pause", paneId: 0 });
        }
      });
      attach.call(this, ...args);
    });
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const seen: (string | undefined)[] = [];
    const stop = reaction(
      () => {
        const preview = server.pane(0)?.preview;
        if (preview?.status === "live") return preview.rows[0].trimEnd();
        if (preview?.status === "interrupted") return preview.error.message;
        return preview?.status;
      },
      (value) => seen.push(value),
    );
    await settle();
    report("mobx-listing.1", LISTING);
    await ticks();
    expect(seen).toEqual(["waiting", "before"]);

    // [LAW:no-ambient-temporal-coupling] The resize has issued a capture
    //   when the pause arrives, so a second seeding transition cannot help.
    gate.hold();
    picture = "stale";
    tmux.emit(layoutChange(0, TWO_PANES));
    gate.pass();
    expect(
      gate.lines.filter((line) => line.includes("capture-pane")),
    ).toHaveLength(2);
    expect(seen).toEqual(["waiting", "before"]);
    tmux.emit({ type: "pause", paneId: 0 });
    gate.overtake();
    const paused = ["waiting", "before", "Output paused for pane %0"];
    expect(seen).toEqual(paused);
    gate.pass();
    await ticks();
    expect(seen).toEqual(paused);

    picture = "queued";
    tmux.emit({ type: "continue", paneId: 0 });
    gate.pass();
    expect(seen).toEqual(paused);
    gate.release();
    await ticks();
    expect(seen).toEqual(paused);

    picture = "after";
    tmux.emit({ type: "continue", paneId: 0 });
    await ticks();
    expect(seen).toEqual([...paused, "after"]);
    stop();
    await settle();
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
  });

  it("releases a preview when its paused pane disappears during attachment", async () => {
    const { server, tmux, gate, report } = await model(quietPane);
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const listing = autorun(() => void server.panes);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    const before = server.held;
    tmux.emit({ type: "pause", paneId: 0 });

    // Release the removal as the reader requests output from the paused pane.
    gate.hold();
    report("mobx-listing.1", fields("S", 0, "main", "W", 0, 0, 1, "P", 1, 1));
    gate.passOnSend = together;
    const next = gate.lines.length;
    const screen = autorun(() => void server.pane(0)?.content?.screen.rows);
    await settle();
    expect(gate.lines[next]).toBe("refresh-client -A '%0:continue'");
    expect(server.pane(0)).toBeUndefined();
    expect(server.held.panes).toEqual([]);

    gate.release();
    await settle();
    expect(server.held).toEqual(before);
    screen();
    listing();
    await settle();
    expect(server.held).toEqual({ subscriptions: [], panes: [] });
  });

  it("reports a primary exit once at the start of draining", async () => {
    const { server, tmux, report } = await model(quietPane);
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const listing = autorun(() => void server.panes);
    await settle();
    report("mobx-listing.1", LISTING);
    const saved = server.pane(0);
    if (!saved) throw new Error("missing pane %0");
    const errors: string[] = [];
    const stop = autorun(() => {
      const state = saved.preview;
      if (state.status === "interrupted") errors.push(state.error.message);
    });
    await ticks();
    expect(saved.preview.status).toBe("live");
    tmux.emit({ type: "exit", reason: "disconnected" });
    expect(server.connection.status).toBe("closing");
    expect(errors).toEqual(["disconnected"]);
    tmux.close();
    await settle();
    expect(errors).toEqual(["disconnected"]);
    stop();
    listing();
  });

  it("stops a pane's screen as the listing drops the pane", async () => {
    const { server, tmux, report } = await model();
    tmux.emit({ type: "session-changed", sessionId: 0, name: "main" });
    const stop = autorun(() => void server.pane(1)?.content?.screen.rows);
    await settle();
    report("mobx-listing.1", LISTING);
    await settle();
    expect(server.held.panes).toEqual([1]);
    const saved = server.pane(1);
    if (!saved) throw new Error("missing pane %1");
    const preview = autorun(() => void saved.preview);

    report("mobx-listing.1", fields("S", 0, "main", "W", 0, 0, 1, "P", 0, 1));
    expect(saved.preview).toEqual({ status: "gone" });
    tmux.emit({ type: "window-pane-changed", windowId: 0, paneId: 2 });
    expect(saved.preview).toEqual({ status: "gone" });
    expect(server.held.panes).toEqual([]);
    preview();
    stop();
  });
});

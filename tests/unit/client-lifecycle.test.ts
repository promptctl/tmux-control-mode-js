// tests/unit/client-lifecycle.test.ts
// TmuxClient lifecycle invariants — tmux-lifecycle-zng.2:
//   - transport close settles every outstanding execute() promise (queued
//     and inflight) instead of leaving it to hang forever.
//   - the public 'exit' event fires exactly once per connection, even though
//     tmux's parsed %exit notification and the transport's own close signal
//     are two independent sources.
//   - 'closed' is terminal: a chunk delivered after the transport reports
//     closed must not resurrect 'ready'.

import { describe, expect, it, vi } from "vitest";

import {
  newWindow,
  WindowSetupError,
  setPaneAction,
  PaneAction,
} from "../../src/commands/index.js";
import { attachLineSink } from "../../src/line-sink.js";
import { TmuxClient } from "../../src/client.js";
import type {
  TmuxTransport,
  TransportClose,
} from "../../src/transport/types.js";
import type { ConnectionState } from "../../src/connection-state.js";
import { bytesToLatin1 } from "../../src/protocol/byte-codec.js";
import { listPaneTopology } from "../../src/protocol/encoder.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  TmuxCommandError,
  TmuxInvalidCommandError,
  TmuxStartupTimeoutError,
  TransportThrewError,
  TmuxProtocolError,
  TransportClosedError,
  TransportSendError,
} from "../../src/errors.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { captureHostErrors } from "./_helpers/host-errors.js";
import type { EmitterMessage, TmuxEventMap } from "../../src/emitter.js";
import { paneScope, sessionScope, windowScope } from "../../src/pane-output.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import { block, replyTo, sentinelBlock, sentinelOf } from "./_helpers/wire.js";

interface FakeTransport extends TmuxTransport {
  // What execute() wrote, one entry per command line.
  readonly sent: string[];
  feed(chunk: string): void;
  triggerClose(end?: TransportClose): void;
}

// The line the client wrote last.
function lastSent(t: { readonly sent: readonly string[] }): string {
  const line = t.sent.at(-1);
  if (line === undefined) throw new Error("nothing was sent");
  return line;
}

function createFakeTransport(): FakeTransport {
  const dataCallbacks: ((chunk: string) => void)[] = [];
  const closeCallbacks: ((end: TransportClose) => void)[] = [];
  const sent: string[] = [];
  return {
    sent,
    send(command: string) {
      sent.push(command);
      return { ok: true } as const;
    },
    onData(cb): void {
      dataCallbacks.push(cb);
    },
    onClose(cb): void {
      closeCallbacks.push(cb);
    },
    close(): void {},
    feed(chunk): void {
      dataCallbacks.forEach((cb) => cb(chunk));
    },
    triggerClose(end: TransportClose = { kind: "closed" }): void {
      closeCallbacks.forEach((cb) => cb(end));
    },
  };
}

it("orders explicit gaps at successful replies only", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const seen: string[] = [];
  const stop = attachLineSink(client, (e) => seen.push(e.line));
  t.feed("%output %0 PRE\n");
  const failed = setPaneAction(client, 0, PaneAction.Off);
  t.feed(
    replyTo(lastSent(t), ["refused"], "error") + "%output %0 FIX\\012lost\n",
  );
  await expect(failed).rejects.toThrow();
  const off = setPaneAction(client, 0, PaneAction.Off);
  t.feed(replyTo(lastSent(t)) + "%output %0 NEXT\\012\n");
  await off;
  stop();
  expect(seen).toEqual(["PREFIX", "NEXT"]);
});
it("orders output gaps by successful block across multiple panes and flags", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const seen: string[] = [];
  const stop = attachLineSink(client, (e) => seen.push(e.line));
  t.feed("%output %0 LOST\n%output %1 LOST\n%output %2 PRE\n");
  const pending = client.execute(
    `refresh-client -A %0:off -A "%1:off" ; refresh-client -f no-output`,
  );
  t.feed(
    block(1, "end", []) +
      "%output %0 first\\012\n%output %1 second\\012\n" +
      block(2, "error", ["refused"]) +
      sentinelBlock(3, lastSent(t)) +
      "%output %2 FIX\\012\n",
  );
  await expect(pending).rejects.toThrow();
  const all = client.execute("refresh-client -f 'ignore-size,no-output'");
  t.feed(
    "%output %0 LOST\n" + replyTo(lastSent(t)) + "%output %0 after\\012\n",
  );
  await all;
  stop();
  expect(seen).toEqual(["first", "second", "PREFIX", "after"]);
});

it("keeps output gaps aligned with the reply blocks of mixed command lines", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const gaps: (number | undefined)[] = [];
  client.on("output-disabled", ({ paneId }) => gaps.push(paneId));
  const pending = client.execute(
    "refresh-client -A %1:off ; refresh-client -B sub::#{pane_id} ; refresh-client -A %2:off",
  );
  t.feed(
    block(1, "end", []) +
      block(2, "end", []) +
      block(3, "end", []) +
      sentinelBlock(4, lastSent(t)),
  );
  await pending;
  expect(gaps).toEqual([1, 2]);
  const quoted = client.execute(
    `refresh-client -B "sub::x ; refresh-client -A %3:off ; y" ; refresh-client -A %4:off`,
  );
  t.feed(
    block(5, "end", []) + block(6, "end", []) + sentinelBlock(7, lastSent(t)),
  );
  await quoted;
  expect(gaps).toEqual([1, 2, 4]);
});

it("recognizes inline flow events only for the matching pane action", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const seen: string[] = [];
  client.on("pause", ({ paneId }) => seen.push("pause " + paneId));
  client.on("continue", ({ paneId }) => seen.push("continue " + paneId));
  const stop = attachLineSink(client, ({ line }) => seen.push(line));
  t.feed("%output %0 PRE\n");
  const display = client.execute("display-message -p '%pause %0'");
  t.feed(replyTo(lastSent(t), ["%pause %0"]) + "%output %0 FIX\\012\n");
  expect((await display).output).toEqual(["%pause %0"]);
  t.feed("%output %0 LOST\n");
  const pause = setPaneAction(client, 0, PaneAction.Pause);
  t.feed(replyTo(lastSent(t), ["%pause %0"]));
  expect((await pause).output).toEqual(["%pause %0"]);
  const resume = setPaneAction(client, 0, PaneAction.Continue);
  t.feed(replyTo(lastSent(t), ["%continue %0"]) + "%output %0 POST\\012\n");
  await resume;
  stop();
  expect(seen).toEqual(["PREFIX", "pause 0", "continue 0", "POST"]);
});

it("recognizes multiple requested flow events in a CRLF reply in wire order", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const paused: number[] = [];
  client.on("pause", ({ paneId }) => paused.push(paneId));
  const pending = client.execute(`refresh-client  -A '%0:pause' -A "%1:pause"`);
  t.feed(
    replyTo(lastSent(t), ["%pause %1", "%pause %0"]).replaceAll("\n", "\r\n"),
  );
  expect((await pending).output).toEqual(["%pause %1\r", "%pause %0\r"]);
  expect(paused).toEqual([1, 0]);
});

it("separates pane output across actions with individual response blocks", async () => {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const seen: string[] = [];
  const stop = attachLineSink(client, ({ line }) => seen.push(line));
  t.feed("%output %0 PRE\n%output %1 OLD\n");
  for (const action of ["pause", "continue"]) {
    const pending = client.execute(
      `refresh-client -A '%0:${action}' ; refresh-client -A '%1:${action}'`,
    );
    const rows = [`%${action} %0`, `%${action} %1`];
    t.feed(
      block(1, "end", [rows[0]]) +
        block(2, "end", [rows[1]]) +
        sentinelBlock(3, lastSent(t)),
    );
    expect((await pending).output).toEqual(rows);
  }
  t.feed("%output %0 POST\\012\n%output %1 NEW\\012\n");
  stop();
  expect(seen).toEqual(["POST", "NEW"]);
});

describe("TmuxClient.waitForStartup", () => {
  it("accepts a successful reply before or after the wait and releases the abort listener", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const waiting = client.waitForStartup(controller.signal);
    t.feed(STARTUP_GREETING);
    await waiting;
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    await client.waitForStartup();
  });

  it("cancels only the requested wait and honors an already aborted signal", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const controller = new AbortController();
    const cancelled = client.waitForStartup(controller.signal);
    const other = client.waitForStartup();
    const reason = new Error("deadline");
    controller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    await expect(client.waitForStartup(controller.signal)).rejects.toBe(reason);
    t.feed(STARTUP_GREETING);
    await other;
  });

  it.each([
    ["%begin 1 1 0\nno session\n%error 1 1 0\n", "no session"],
    ["%begin 1 1 0\n%end 1 2 0\n", "malformed guard terminator"],
    ["%begin 1 1 0 extra\n%end 1 1 0\n", "malformed %begin"],
    ["%begin 1 1 7\n%end 1 1 7\n", "malformed %begin"],
    ["%begin 1 1 0\n%end 1 1 0 error\n", "malformed guard terminator"],
    ["%error 1 1 0\n" + STARTUP_GREETING, "missing %begin"],
    ["%end broken\n" + STARTUP_GREETING, "missing %begin"],
    ["%end\r\n" + STARTUP_GREETING, "missing %begin"],
    ["%error\r\r\n" + STARTUP_GREETING, "missing %begin"],
    [STARTUP_GREETING + "%exit detached\n", "detached"],
    ["%exit refused\n", "refused"],
  ])("rejects pending and late waits for %j", async (wire, reason) => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const waiting = client.waitForStartup();
    t.feed(wire);
    await expect(waiting).rejects.toThrow(reason);
    t.triggerClose({ kind: "exit", code: 1 });
    await expect(client.waitForStartup()).rejects.toThrow(reason);
  });

  it("sees the same delivery's exit even when waiting inside the ready handler", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    let wait: Promise<void> | undefined;
    client.on("connection-state", ({ state }) => {
      if (state.status === "ready") wait = client.waitForStartup();
    });
    t.feed(STARTUP_GREETING + "%exit detached\n");
    await expect(wait).rejects.toThrow("detached");
  });

  it("ends outstanding waits on close even if the transport closes later", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    client.attachBytesSink(
      { write() {}, end() {} },
      { scope: sessionScope(1) },
    );
    const waiting = client.waitForStartup();
    client.close();
    await expect(waiting).rejects.toThrow("ended");
    t.feed(STARTUP_GREETING);
    expect(t.sent).toEqual([]);
    await expect(client.waitForStartup()).rejects.toThrow("ended");
  });
});

describe("TmuxClient — settles every pending promise on transport close", () => {
  it("rejects a queued command (send accepted, %begin never arrived)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);

    const call = client.execute("list-windows");
    t.triggerClose({
      kind: "error",
      operation: "spawn",
      cause: new Error("ENOENT"),
    });

    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
    await expect(call).rejects.toMatchObject({
      reason: "transport spawn failed: ENOENT",
    });
  });

  it("rejects an inflight command (%begin arrived, %end/%error never did)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);

    const call = client.execute("list-windows");
    t.feed("%begin 1 1 1\n");
    t.triggerClose({
      kind: "error",
      operation: "spawn",
      cause: new Error("ENOENT"),
    });

    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("does not disturb a command that already settled before close", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);

    const done = client.execute("list-windows");
    t.feed(replyTo(lastSent(t)));
    const hanging = client.execute("list-panes");
    t.triggerClose();

    await expect(done).resolves.toMatchObject({ success: true });
    await expect(hanging).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("a post-close execute() rejects immediately, even against a transport that never honors close", async () => {
    // This fake's send() always returns {ok: true} regardless of close —
    // deliberately misbehaving, so the guard in execute() (not good transport
    // behavior) is what's proven to prevent the hang.
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.triggerClose();

    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportClosedError,
    );
  });
});

describe("TmuxClient — one command is one non-empty line", () => {
  it.each([
    ["new-window -c '/tmp/x\nkill-server\n'"],
    [""],
    ["new-window -e 'A=x\0y' -- 'sleep 30'"],
  ])(
    "rejects %j without sending it, so correlation stays intact",
    async (bad) => {
      const t = createFakeTransport();
      const send = vi.spyOn(t, "send");
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);

      await expect(client.execute(bad)).rejects.toBeInstanceOf(
        TmuxInvalidCommandError,
      );
      expect(send).not.toHaveBeenCalled();

      const next = client.execute("list-windows");
      t.feed(replyTo(lastSent(t)));
      await expect(next).resolves.toMatchObject({ success: true });
    },
  );

  // tmux runs no command for these and writes no block; the line's sentinel
  // still answers, so each is sent and resolves empty.
  it.each([["   "], ["# comment only"]])(
    "sends %j, which resolves with no output",
    async (quiet) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);

      const call = client.execute(quiet);
      expect(lastSent(t).startsWith(`${quiet}\n`)).toBe(true);
      t.feed(sentinelBlock(1, lastSent(t)));

      await expect(call).resolves.toMatchObject({ output: [], success: true });
    },
  );

  it("rejects a bad command with TmuxInvalidCommandError on a closed client too, as the bridge clients do", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.triggerClose();

    await expect(client.execute("a\0b")).rejects.toBeInstanceOf(
      TmuxInvalidCommandError,
    );
  });
});

describe("TmuxClient — exactly one 'exit' event", () => {
  it("falls back to the transport's reason when tmux never sent %exit", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    t.triggerClose({
      kind: "error",
      operation: "spawn",
      cause: new Error("ENOENT"),
    });

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: "transport spawn failed: ENOENT",
    });
  });

  it("fires with reason=undefined on a clean close with no %exit", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    t.triggerClose();

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: undefined });
  });

  it("a second %exit from a misbehaving transport does not re-emit", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    // SPEC guarantees tmux sends %exit at most once; this proves the guard,
    // not tmux's good behavior, is what enforces "exactly once" here.
    t.feed("%exit lost tty\n");
    t.feed("%exit duplicate\n");

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: "lost tty" });
  });
});

describe("TmuxClient — startup output", () => {
  it("keeps every line written before tmux refuses its start, in order", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);
    const pending = client.execute("list-sessions");
    t.feed("first line\n\nsecond line\n%exit\n");
    t.triggerClose({ kind: "exit", code: 1 });
    const reason = "first line\nsecond line";
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason });
    await expect(pending).rejects.toMatchObject({ reason });
  });

  it("a command issued before the startup reply gets its own reply, not the startup one", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);

    const call = client.execute("list-sessions");
    t.feed("%begin 1 1 0\nstartup output\n%end 1 1 0\n");
    t.feed(replyTo(lastSent(t), ["$0 main"], "end", 2));

    await expect(call).resolves.toMatchObject({ output: ["$0 main"] });
  });
});

// tmux-server-events-6sp.lgu: tmux writes a guard block for every command it
// runs for the client and marks with flags 1 the ones that answer a line the
// client wrote. A block marked 0 used to take the oldest caller's entry, so
// every reply after it went to the wrong caller.
describe("TmuxClient — a line outside any block once ready is an 'unguarded-line'", () => {
  it("announces each such line, empty or not, and none written before the startup reply", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const lines: string[] = [];
    client.on("unguarded-line", (ev) => lines.push(ev.line));

    t.feed("Last login: Fri\n" + STARTUP_GREETING);
    t.feed("'false' returned 1\n\nx\r\n");

    expect(lines).toEqual(["'false' returned 1", "", "x"]);
  });

  it.each(["whole", "split"] as const)(
    "delivers unknown and subscription reports while starting and with a pending reply (%s input)",
    async (chunking) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      const lines: string[] = [];
      const subjects: (number | null)[][] = [];
      client.on("unguarded-line", (ev) => lines.push(ev.line));
      client.on("subscription-changed", (ev) => {
        subjects.push([ev.sessionId, ev.windowId, ev.windowIndex, ev.paneId]);
      });
      const feed = (input: string): void => {
        for (const chunk of chunking === "whole" ? [input] : input)
          t.feed(chunk);
      };

      feed("%future-notice before startup\r\n");
      expect(lines).toEqual(["%future-notice before startup"]);
      feed(STARTUP_GREETING);
      await client.waitForStartup();
      const call = client.execute("list-panes");

      feed(
        "%future-notice while waiting\r\n" +
          "%subscription-changed session $0 - - - : main\r\n" +
          "%subscription-changed all panes $0 @0 0 %0 : editor\r\n",
      );
      expect(lines).toEqual([
        "%future-notice before startup",
        "%future-notice while waiting",
      ]);
      expect(subjects).toEqual([
        [0, null, null, null],
        [0, 0, 0, 0],
      ]);

      const rawRow = "%future-notice inside the reply\r\r";
      feed(replyTo(lastSent(t), [rawRow]));
      await expect(call).resolves.toMatchObject({ output: [rawRow] });
      expect(lines).toHaveLength(2);
    },
  );
});

describe("TmuxClient — a reply to a command no caller wrote is an 'unsolicited-response'", () => {
  function connect(): {
    t: FakeTransport;
    client: TmuxClient;
    unsolicited: CommandResponse[];
  } {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const unsolicited: CommandResponse[] = [];
    client.on("unsolicited-response", (ev) => unsolicited.push(ev.response));
    return { t, client, unsolicited };
  }

  it("a later command of the startup list takes no caller's reply, and its failure is not why the connection ended", async () => {
    const { t, client, unsolicited } = connect();
    const exits = vi.fn();
    client.on("exit", exits);

    const first = client.execute("list-sessions");
    const second = client.execute("list-windows");
    const [firstLine, secondLine] = t.sent;
    // tmux -C attach-session -t =a \; kill-session -t =nope
    t.feed("%begin 7 1 0\n%end 7 1 0\n");
    t.feed("%begin 7 2 0\ncan't find session: nope\n%error 7 2 0\n");
    t.feed(replyTo(firstLine ?? "", ["$0 a"], "end", 3));
    t.feed(replyTo(secondLine ?? "", ["@0 zsh"], "end", 4));

    await expect(first).resolves.toMatchObject({ output: ["$0 a"] });
    await expect(second).resolves.toMatchObject({ output: ["@0 zsh"] });
    expect(unsolicited).toEqual([
      { commandNumber: 1, timestamp: 7, output: [], success: true },
      {
        commandNumber: 2,
        timestamp: 7,
        output: ["can't find session: nope"],
        success: false,
      },
    ]);

    t.feed("%exit\n");
    t.triggerClose({ kind: "exit", code: 1 });
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: undefined });
  });

  it("the startup command's own failed reply is announced as well as ending the connection", () => {
    const { t, unsolicited } = connect();

    t.feed("%begin 7 1 0\ncan't find session: nope\n%error 7 1 0\n");

    expect(unsolicited).toEqual([
      {
        commandNumber: 1,
        timestamp: 7,
        output: ["can't find session: nope"],
        success: false,
      },
    ]);
  });

  it("an after-hook's block between two callers' replies takes neither", async () => {
    const { t, client, unsolicited } = connect();
    t.feed(STARTUP_GREETING);
    unsolicited.length = 0;

    const rename = client.execute("rename-window x");
    const renameLine = lastSent(t);
    const show = client.execute("display-message -p ok");
    const showLine = lastSent(t);
    // The hook's block comes after rename-window's and before its sentinel's.
    t.feed("%begin 7 5 1\n%end 7 5 1\n");
    t.feed("%begin 7 6 0\nhook ran\n%end 7 6 0\n");
    t.feed(sentinelBlock(6, renameLine));
    t.feed(replyTo(showLine, ["ok"], "end", 7));

    await expect(rename).resolves.toMatchObject({ output: [] });
    await expect(show).resolves.toMatchObject({ output: ["ok"] });
    expect(unsolicited).toEqual([
      { commandNumber: 6, timestamp: 7, output: ["hook ran"], success: true },
    ]);
  });

  it("a block the transport closed inside is not announced", () => {
    const { t, unsolicited } = connect();
    t.feed(STARTUP_GREETING);
    unsolicited.length = 0;

    t.feed("%begin 7 2 0\nhalf a reply\n");
    t.triggerClose();

    expect(unsolicited).toEqual([]);
  });
});

describe("TmuxClient — 'closed' is terminal", () => {
  it("a chunk delivered after close does not resurrect 'ready'", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const states: ConnectionState[] = [];
    client.on("connection-state", (ev) => states.push(ev.state));

    t.feed("%begin 1 1 0\n%end 1 1 0\n");
    t.triggerClose();
    t.feed("%begin 2 2 0\n%end 2 2 0\n");

    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "exit",
    });
    expect(states.at(-1)).toEqual({ status: "closed", reason: "exit" });
  });

  it("a %exit that arrives after transport close does not re-emit 'exit'", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    // Close arrives first (tmux never got to send %exit) and synthesizes one.
    t.triggerClose({
      kind: "error",
      operation: "spawn",
      cause: new Error("ENOENT"),
    });
    // A late chunk containing %exit — a delayed/chaotic-delivery race — must
    // not dispatch through handleMessage at all once closed is terminal.
    t.feed("%exit lost tty\n");

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: "transport spawn failed: ENOENT",
    });
  });
});

// tmux-lifecycle-zng.4: a truncated %end/%error mid-block used to wedge the
// parser in output-routing mode for the rest of the connection (the parser's
// `msg === null` branch skipped the malformed terminator without resetting
// activeCommandNumber). The parser now force-closes the block and surfaces a
// `protocol-error`; this suite proves TmuxClient settles the affected command
// with it and that correlation for every command after it proceeds normally.
describe("TmuxClient — malformed guard terminator settles instead of wedging", () => {
  it("rejects the inflight command with TmuxProtocolError and keeps routing after it", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);

    const protocolErrors = vi.fn();
    client.on("protocol-error", protocolErrors);
    const notifications = vi.fn();
    client.on("window-add", notifications);

    const call = client.execute("list-windows");
    const callLine = lastSent(t);
    t.feed("%begin 5 1 1\n");
    // Output tmux produced before the wire corrupted — this must survive on
    // the rejection, not be discarded (the diagnostic value TmuxCommandError
    // already preserves for a well-formed %error).
    t.feed("@2 editor\n");
    // Truncated %end: only 2 of the 3 required fields (SPEC.md §5).
    t.feed("%end 5 1\n");
    // Real traffic after the malformed terminator — must route as a
    // notification, not misroute as this command's output.
    t.feed("%window-add @9\n");
    // The line's sentinel settles it with the block's failure.
    t.feed(sentinelBlock(6, callLine));

    await expect(call).rejects.toBeInstanceOf(TmuxProtocolError);
    await expect(call).rejects.toMatchObject({
      commandNumber: 1,
      line: "%end 5 1",
      output: ["@2 editor"],
    });
    expect(protocolErrors).toHaveBeenCalledTimes(1);
    expect(protocolErrors).toHaveBeenCalledWith({
      type: "protocol-error",
      kind: "terminator",
      commandNumber: 1,
      line: "%end 5 1",
    });
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveBeenCalledWith({
      type: "window-add",
      windowId: 9,
    });

    // The connection is not wedged: a subsequent command still correlates.
    const second = client.execute("list-panes");
    t.feed(replyTo(lastSent(t), [], "end", 7));
    await expect(second).resolves.toMatchObject({ success: true });
  });

  it.each(["%end", "%end 2", "%end 2 2 1 extra", "%error 2 99 1"])(
    "recovers a reply ending in %s at the sentinel, before another request",
    async (damaged) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);
      const events: (string | number)[] = [];
      client.on("window-add", ({ windowId }) => events.push(windowId));
      client.on("unguarded-line", ({ line }) => events.push(line));
      const call = client.execute('run-shell "echo unguarded-marker"');
      t.feed("%begin 2 2 1\na\n" + damaged + "\n");
      t.feed("%window-add @7\nunguarded-marker\n");
      t.feed(sentinelBlock(3, lastSent(t)));
      t.feed("%window-add @8\n");
      // [LAW:behavior-not-structure] No later request can rescue this one.
      expect(events).toEqual([7, "unguarded-marker", 8]);
      await expect(call).rejects.toMatchObject({
        commandNumber: 2,
        output: ["a"],
        line: damaged,
      });
      const next = client.execute("list-panes");
      t.feed(replyTo(lastSent(t), ["%9"], "end", 4));
      await expect(next).resolves.toMatchObject({ output: ["%9"] });
    },
  );
});

// 6sp.xih: a known-type line the parser cannot read is reported, never
// delivered with NaN in a number field. What else it settles depends on what
// the line was.
describe("TmuxClient — a line the parser cannot read", () => {
  it("reports an unreadable notification and leaves the command in flight", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const protocolErrors = vi.fn();
    client.on("protocol-error", protocolErrors);
    const outputs = vi.fn();
    client.on("*", (msg) => {
      if (msg.type === "window-add") outputs(msg);
    });

    const call = client.execute("list-windows");
    t.feed("%window-add @x\n");
    t.feed(replyTo(lastSent(t), ["@2 editor"], "end", 5));

    await expect(call).resolves.toMatchObject({ output: ["@2 editor"] });
    expect(protocolErrors).toHaveBeenCalledWith({
      type: "protocol-error",
      kind: "line",
      line: "%window-add @x",
    });
    expect(outputs).not.toHaveBeenCalled();
    expect(client.connectionState).toEqual({ status: "ready" });
  });
});

// A listener or sink may close() at any transition, and runs only once the
// message that caused it has committed (6sp.9f7).
describe("TmuxClient — consumer code runs between messages", () => {
  // A transport whose close() reports its close at once, recording what it
  // was sent.
  function closingTransport() {
    const t = createFakeTransport();
    const sent: string[] = [];
    return {
      ...t,
      sent,
      send(command: string) {
        sent.push(command);
        return { ok: true } as const;
      },
      close() {
        t.triggerClose();
      },
    };
  }

  it("a ready listener's close() rejects the bootstrap sent before it, leaves nothing pending, and reports no topology-error", async () => {
    const t = closingTransport();
    const client = new TmuxClient(t);
    const topologyErrors = vi.fn();
    client.on("topology-error", topologyErrors);
    client.attachBytesSink(
      { write() {}, end() {} },
      { scope: sessionScope(1) },
    );
    client.on("connection-state", (ev) => {
      if (ev.state.status === "ready") client.close();
    });

    t.feed(STARTUP_GREETING);
    await new Promise((r) => setTimeout(r, 0));

    expect(t.sent.map((line) => line.split("\n")[0])).toContain(
      listPaneTopology(),
    );
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
    expect(topologyErrors).not.toHaveBeenCalled();
    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportClosedError,
    );
  });

  it("keeps named and wildcard peers in wire order through faults and re-registration", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const namedFault = new Error("named listener");
    const wildcardFault = new Error("wildcard listener");
    const seen: string[] = [];
    const named = ({ windowId }: TmuxEventMap["window-add"]) =>
      seen.push("named:" + windowId);
    const wildcard = (ev: EmitterMessage) => {
      if (ev.type === "window-add") seen.push("wildcard:" + ev.windowId);
    };

    client.on("window-add", ({ windowId }) => {
      if (windowId !== 1) return;
      client.off("window-add", named);
      client.on("window-add", named);
      client.on("window-add", () => seen.push("new named"));
      client.off("*", wildcard);
      client.on("*", wildcard);
      client.on("*", (ev) => seen.push("new wildcard:" + ev.type));
      throw namedFault;
    });
    client.on("window-add", named);
    client.on("window-add", named);
    client.on("window-add", ({ windowId }) => seen.push("peer:" + windowId));
    client.on("*", (ev) => {
      if (ev.type === "window-add" && ev.windowId === 1) throw wildcardFault;
    });
    client.on("*", wildcard);
    client.on("*", wildcard);
    client.on("*", (ev) => seen.push("forward:" + ev.type));

    const errors = captureHostErrors(() => {
      t.feed("%window-add @1\n%window-add @2\n%window-close @2\n");
    });

    expect(seen).toEqual([
      "peer:1",
      "forward:window-add",
      "peer:2",
      "named:2",
      "new named",
      "forward:window-add",
      "wildcard:2",
      "new wildcard:window-add",
      "forward:window-close",
      "new wildcard:window-close",
    ]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(namedFault);
    expect(errors[1]).toBe(wildcardFault);
  });

  it("'exit' is heard before 'closed'", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const heard: string[] = [];
    client.on("*", (ev) =>
      heard.push(
        ev.type === "connection-state" ? `state:${ev.state.status}` : ev.type,
      ),
    );

    t.triggerClose({ kind: "signal", signal: "SIGTERM" });

    expect(heard).toEqual(["exit", "state:closed"]);
  });

  it("a sink a listener attaches or disposes takes effect from the next message of the same read", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const decoder = new TextDecoder();
    const heardBy = (log: string[]) => ({
      write: (c: { data: Uint8Array }) => log.push(decoder.decode(c.data)),
      end: () => {},
    });
    const old: string[] = [];
    const fresh: string[] = [];
    const disposeOld = client.attachBytesSink(heardBy(old), {
      scope: paneScope(7),
    });
    client.on("window-add", () => {
      disposeOld();
      client.attachBytesSink(heardBy(fresh), { scope: paneScope(7) });
    });

    t.feed("%output %7 before\n%window-add @3\n%output %7 after\n");

    expect(old).toEqual(["before"]);
    expect(fresh).toEqual(["after"]);
  });

  it("resolves mock commands FIFO after raw subscriber faults and a nested send", async () => {
    const command = (name: string) => "display-message -p " + name;
    const server = new MockTmuxServer({
      respond: (line) => ({ kind: "ok", output: [line] }),
    });
    const firstFault = new Error("notification listener");
    const rawFault = new Error("raw subscriber");
    let nested!: Promise<CommandResponse>;
    server.onData((chunk) => {
      if (chunk !== command("first") + "\n") return;
      nested = client.execute(command("nested"));
      void nested.catch(() => undefined);
      throw rawFault;
    });
    const client = new TmuxClient(server);
    server.start();
    const replies: string[] = [];
    server.onData((chunk) => {
      if (chunk.startsWith("display-message")) replies.push(chunk.trimEnd());
    });
    let first!: Promise<CommandResponse>;
    client.on("window-add", () => {
      first = client.execute(command("first"));
      void first.catch(() => undefined);
      throw firstFault;
    });

    const errors = captureHostErrors(() => {
      server.emit({ type: "window-add", windowId: 2 });
    });
    const later = client.execute(command("later"));
    expect(replies).toEqual(["first", "nested", "later"].map(command));
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(firstFault);
    expect(errors[1]).toBe(rawFault);
    await expect(first).resolves.toMatchObject({ output: [command("first")] });
    await expect(nested).resolves.toMatchObject({
      output: [command("nested")],
    });
    await expect(later).resolves.toMatchObject({ output: [command("later")] });
  });
});

describe("TmuxClient — topology reply order", () => {
  it.each(["one read", "split reads"])(
    "uses the counted listing at its wire position in %s",
    (delivery) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      const received: string[] = [];
      for (const windowId of [5, 6]) {
        client.attachBytesSink(
          {
            write: ({ data }) =>
              received.push(`@${windowId}: ${bytesToLatin1(data)}`),
            end: () => undefined,
          },
          { scope: windowScope(windowId) },
        );
      }
      t.feed(STARTUP_GREETING);
      const listing = lastSent(t);
      expect(listing.split("\n")[0]).toBe(listPaneTopology());

      const wire =
        "%window-pane-changed @5 %7\n" +
        "%output %7 before\n" +
        replyTo(listing, ["%7 @6 $1"], "end", 2) +
        "%output %7 after\n";
      const reads =
        delivery === "one read" ? [wire] : wire.match(/[\s\S]{1,11}/g)!;
      for (const read of reads) t.feed(read);

      expect(received).toEqual(["@5: before", "@6: after"]);
      client.close();
    },
  );

  it("finishes decoder histories at the counted empty listing", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const sessionLines: string[] = [];
    const paneLines: string[] = [];
    attachLineSink(client, ({ line }) => sessionLines.push(line), {
      scope: sessionScope(1),
    });
    attachLineSink(client, ({ line }) => paneLines.push(line), {
      scope: paneScope(6),
    });
    t.feed(STARTUP_GREETING);
    t.feed(replyTo(lastSent(t), ["%5 @2 $1"]));

    t.feed("%sessions-changed\n");
    const listing = lastSent(t);
    expect(listing.split("\n")[0]).toBe(listPaneTopology());
    t.feed("%output %5 tail\n%output %6 first seen during listing\n");
    expect(sessionLines).toEqual([]);
    expect(paneLines).toEqual([]);

    t.feed(replyTo(listing, [], "end", 3));
    expect(sessionLines).toEqual(["tail"]);
    expect(paneLines).toEqual(["first seen during listing"]);
    client.close();
    expect(sessionLines).toEqual(["tail"]);
    expect(paneLines).toEqual(["first seen during listing"]);
  });
});

describe("TmuxClient — a transport refusing a send", () => {
  // tmux died: writes fail (EPIPE) but output already sent still arrives, and
  // the close follows with the true reason.
  function dyingTransport() {
    const t = createFakeTransport();
    const sent: string[] = [];
    let death: string | undefined;
    return {
      ...t,
      sent,
      send(command: string) {
        sent.push(command);
        return death === undefined
          ? ({ ok: true } as const)
          : ({ ok: false, reason: death, closing: true } as const);
      },
      die(reason: string): void {
        death = reason;
      },
    };
  }

  it("a refusal that is not the transport ending rejects at once", async () => {
    const t = createFakeTransport();
    t.send = () => ({
      ok: false,
      reason: "websocket not open (readyState 0)",
      closing: false,
    });
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportSendError,
    );
  });

  it("a window event read after tmux died sends no recovery query and reports no topology-error", async () => {
    const t = dyingTransport();
    const client = new TmuxClient(t);
    const topologyErrors = vi.fn();
    client.on("topology-error", topologyErrors);
    const states: string[] = [];
    client.on("connection-state", (ev) => states.push(ev.state.status));
    client.attachBytesSink(
      { write() {}, end() {} },
      { scope: sessionScope(1) },
    );

    t.feed(STARTUP_GREETING);
    // The bootstrap is answered: the topology is live.
    t.feed(replyTo(lastSent(t)));
    await new Promise((r) => setTimeout(r, 0));

    t.die("stdin failed: EPIPE");
    // Buffered in stdout before the death; read after it.
    t.feed("%window-add @5\n");
    await new Promise((r) => setTimeout(r, 0));
    const afterWindowAdd = t.sent.length;

    t.triggerClose({ kind: "exit", code: 1 });
    await new Promise((r) => setTimeout(r, 0));

    expect(topologyErrors).not.toHaveBeenCalled();
    // The refresh the window-add asked for was the last query sent: no
    // recovery bootstrap followed its refusal.
    expect(lastSent(t).split("\n")[0]).toBe(listPaneTopology({ windowId: 5 }));
    expect(t.sent.length).toBe(afterWindowAdd);
    expect(states.at(-1)).toBe("closed");
  });
});

describe("TmuxClient — a line's reply ends at its sentinel", () => {
  function ready(): { t: FakeTransport; client: TmuxClient } {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    return { t, client };
  }

  it("returns a name inferred from an earlier write to the failing caller", async () => {
    const { t, client } = ready();
    const first = client.execute("display -p first");
    const prior = lastSent(t);
    t.feed(replyTo(prior, ["first"]));
    await expect(first).resolves.toMatchObject({ output: ["first"] });

    const guess = sentinelOf(prior).replace(/-1$/, "-2");
    const failure = client.execute(guess);
    const sent = lastSent(t);
    const next = client.execute("display -p next");
    const diagnostic = "parse error: unknown command: " + guess;
    t.feed(
      block(3, "error", [diagnostic]) +
        block(4, "error", ["unknown verb " + sentinelOf(sent)]) +
        replyTo(lastSent(t), ["next"], "end", 5),
    );
    await expect(failure).rejects.toMatchObject({
      name: "TmuxCommandError",
      output: [diagnostic],
    });
    await expect(next).resolves.toMatchObject({ output: ["next"] });
    expect(client.connectionState.status).toBe("ready");
  });

  it.each([
    "commande inconnue WORD",
    "Unbekannter Befehl: ‘WORD’.",
    "unknown:[WORD]!",
  ])("recognizes the issued word in the diagnostic %j", async (diagnostic) => {
    const { t, client } = ready();
    const call = client.execute("# a comment");
    const word = sentinelOf(lastSent(t));
    const bytes = new TextEncoder().encode(diagnostic.replace("WORD", word));
    t.feed(block(1, "error", [bytesToLatin1(bytes)]));
    await expect(call).resolves.toMatchObject({ output: [], commandNumber: 1 });
  });

  it.each(["prefixWORD", "WORD-suffix", "WORD_suffix", "éWORD"])(
    "keeps a failure whose diagnostic contains the issued word inside %j",
    async (token) => {
      const { t, client } = ready();
      const failed = client.execute("nonsense");
      const sent = lastSent(t);
      const diagnostic = "unknown: " + token.replace("WORD", sentinelOf(sent));
      const bytes = new TextEncoder().encode(diagnostic);
      t.feed(replyTo(sent, [bytesToLatin1(bytes)], "error"));
      await expect(failed).rejects.toMatchObject({
        name: "TmuxCommandError",
        output: [diagnostic],
      });
      expect(client.connectionState.status).toBe("ready");
    },
  );

  it("keeps another client's pending word as command failure output", async () => {
    const a = ready();
    const b = ready();
    const aReply = a.client.execute("display-message -p a");
    const aSent = lastSent(a.t);
    const word = sentinelOf(aSent);
    const failed = b.client.execute(word);
    const diagnostic = `unknown: '${word}'`;
    b.t.feed(replyTo(lastSent(b.t), [diagnostic], "error"));

    await expect(failed).rejects.toMatchObject({
      name: "TmuxCommandError",
      output: [diagnostic],
    });
    expect(b.client.connectionState.status).toBe("ready");
    a.t.feed(replyTo(aSent, ["a"]));
    await expect(aReply).resolves.toMatchObject({ output: ["a"] });
  });

  it("commits a malformed orphan guard before notifying a listener that writes", async () => {
    const { t, client } = ready();
    const pending = client.execute("list-sessions").catch((error) => error);
    const before = [...t.sent];
    const attempts: Promise<unknown>[] = [];
    const states: ConnectionState[] = [];
    const protocolError = vi.fn(() => {
      states.push(client.connectionState);
      attempts.push(client.execute("list-windows").catch((error) => error));
    });
    client.on("protocol-error", protocolError);

    t.feed("%error broken\n");

    const closed = {
      status: "closed",
      reason: "protocol-error",
      detail: 'missing %begin before "%error broken"',
    };
    expect(client.connectionState).toEqual(closed);
    expect(states).toEqual([closed]);
    expect(t.sent).toEqual(before);
    expect(protocolError).toHaveBeenCalledExactlyOnceWith({
      type: "protocol-error",
      kind: "line",
      line: "%error broken",
    });
    expect(await pending).toBeInstanceOf(TransportClosedError);
    expect(await attempts[0]).toBeInstanceOf(TransportClosedError);
  });

  it.each([
    ["%end 2 2 1", "%end 2 2 1"],
    ["%error broken", "%error broken"],
    ["%begin 1 2 0\nhook\n%end 1 2", "%end 1 2"],
  ])(
    "ends outstanding calls on lost framing in %s",
    async (input, diagnostic) => {
      const { t, client } = ready();
      const first = client.execute("list-sessions");
      const second = client.execute("list-clients");
      const lost = Promise.allSettled([first, second]);
      t.feed(input + "\n" + replyTo(lastSent(t), ["unowned"]));
      for (const outcome of await lost) {
        expect(outcome).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({
            name: "TransportClosedError",
            reason: expect.stringContaining(diagnostic),
          }),
        });
      }
      expect(client.connectionState).toMatchObject({
        status: "closed",
        reason: "protocol-error",
        detail: expect.stringContaining(diagnostic),
      });
    },
  );

  it.each(["", "\r"])(
    "rejects an ambiguous capture and keeps the next caller's reply with %j before LF",
    async (cr) => {
      const { t, client } = ready();
      const unsolicited = vi.fn();
      const protocolError = vi.fn();
      client.on("unsolicited-response", unsolicited);
      client.on("protocol-error", protocolError);

      const capture = client.execute("capture-pane -p").catch((error) => error);
      const captureLine = lastSent(t);
      const next = client.execute("display-message -p next");
      const transcript =
        "%begin 10 1 1\nHEAD\n%end 10 1 1\n%begin 10 2 0\nMIDDLE\n" +
        "%end 10 1 1\n%begin 10 2 0\nTAIL\n%end 10 2 0\n" +
        sentinelBlock(3, captureLine) +
        replyTo(lastSent(t), ["next"], "end", 4);
      t.feed(transcript.replaceAll("\n", cr + "\n"));

      const error = await capture;
      expect(error).toBeInstanceOf(TmuxProtocolError);
      expect(error).toMatchObject({
        commandNumber: 1,
        message: expect.stringContaining(
          "ambiguous guard boundary for command 1",
        ),
        line: "%end 10 1 1" + cr,
        output: ["HEAD", "MIDDLE", "%end 10 1 1", "%begin 10 2 0", "TAIL"].map(
          (row) => row + cr,
        ),
      });
      expect(protocolError).toHaveBeenCalledExactlyOnceWith({
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 1,
        line: "%end 10 1 1" + cr,
      });
      expect(unsolicited).not.toHaveBeenCalled();
      await expect(next).resolves.toMatchObject({ output: ["next" + cr] });
      expect(client.connectionState.status).toBe("ready");
    },
  );

  it("a line of two commands resolves with both outputs; the next caller gets its own", async () => {
    const { t, client } = ready();
    const list = client.execute("display -p a ; display -p b");
    const listLine = lastSent(t);
    const next = client.execute("display -p c");
    t.feed(
      block(1, "end", ["a"]) +
        block(2, "end", ["b"]) +
        sentinelBlock(3, listLine),
    );
    t.feed(replyTo(lastSent(t), ["c"], "end", 4));

    await expect(list).resolves.toEqual({
      commandNumber: 1,
      timestamp: 1,
      output: ["a", "b"],
      success: true,
    });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
  });

  it("a line tmux runs no command for resolves, numbered by its sentinel", async () => {
    const { t, client } = ready();
    const hidden = client.execute("%hidden X=1");
    const hiddenLine = lastSent(t);
    const next = client.execute("display -p c");
    t.feed(sentinelBlock(5, hiddenLine));
    t.feed(replyTo(lastSent(t), ["c"], "end", 6));

    await expect(hidden).resolves.toEqual({
      commandNumber: 5,
      timestamp: 5,
      output: [],
      success: true,
    });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
  });

  it("a line rejects with its first failing command; the next caller gets its own", async () => {
    const { t, client } = ready();
    const list = client.execute("display -p a ; kill-session -t nope");
    const listLine = lastSent(t);
    const next = client.execute("display -p c");
    t.feed(block(1, "end", ["a"]));
    t.feed(block(2, "error", ["can't find session: nope"]));
    t.feed(sentinelBlock(3, listLine));
    t.feed(replyTo(lastSent(t), ["c"], "end", 4));

    await expect(list).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(list).rejects.toMatchObject({
      message: "can't find session: nope",
      response: { commandNumber: 2, output: ["can't find session: nope"] },
    });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
  });

  it("listeners hear each command's block, never the sentinel's", () => {
    const { t, client } = ready();
    const guards: string[] = [];
    client.on("*", (ev) => {
      if (ev.type === "begin" || ev.type === "end" || ev.type === "error") {
        guards.push(`${ev.type} ${ev.commandNumber}`);
      }
    });
    void client.execute("display -p a").catch(() => {});
    const aLine = lastSent(t);
    void client.execute("nonsense").catch(() => {});
    const bLine = lastSent(t);
    t.feed(replyTo(aLine, ["a"], "end", 1));
    t.feed(replyTo(bLine, ["unknown command: nonsense"], "error", 2));

    expect(guards).toEqual(["begin 1", "end 1", "begin 2", "error 2"]);
  });

  it("a sentinel that arrives with CRLF still ends the line", async () => {
    const { t, client } = ready();
    const call = client.execute("display -p a");
    t.feed(
      block(1, "end", ["a"]) +
        sentinelBlock(2, lastSent(t)).replaceAll("\n", "\r\n"),
    );

    await expect(call).resolves.toMatchObject({ output: ["a"] });
  });

  it.each(["%error 2 2", "%error", "%error 2", "%error 2 99 1"])(
    "a sentinel ending in %s still ends the line, and says so",
    async (damaged) => {
      const { t, client } = ready();
      const protocolErrors = vi.fn();
      client.on("protocol-error", protocolErrors);
      const call = client.execute("display -p a");
      const callLine = lastSent(t);
      t.feed(block(1, "end", ["a"]));
      t.feed(sentinelBlock(2, callLine).replace("%error 2 2 1", damaged));

      await expect(call).resolves.toMatchObject({ output: ["a"] });
      const next = client.execute("display -p c");
      t.feed(replyTo(lastSent(t), ["c"], "end", 3));
      await expect(next).resolves.toMatchObject({ output: ["c"] });
      expect(protocolErrors).toHaveBeenCalledWith({
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 2,
        line: damaged,
      });
    },
  );

  it.each(["3.6", "3.8"])(
    "keeps the pane from a damaged receipt when %s drops before the creation sentinel",
    async (version) => {
      const { t, client } = ready();
      // Use a synchronous fake at send, so no timers or scheduling assumptions
      // can slip a sentinel into the connection before the disconnect.
      t.send = (line) => {
        if (line.startsWith("display-message"))
          t.feed(replyTo(line, [version]));
        else if (version === "3.6" && line.startsWith("new-window"))
          t.feed(replyTo(line, ["@8\t%2\t"]));
        else {
          if (version === "3.6") t.feed(block(3, "end", []));
          t.feed(block(4, "end", ["diagnostic", "@8\t%3\t\r"]));
          t.triggerClose({
            kind: "error",
            operation: "read",
            cause: new Error("EOF"),
          });
        }
        return { ok: true };
      };
      const created = newWindow(client, {
        sessionId: 0,
        command: ["true"],
        keepOnExit: "always",
      });
      await expect(created).rejects.toBeInstanceOf(WindowSetupError);
      await expect(created).rejects.toMatchObject({
        created: { windowId: 8, paneId: 3 },
        cause: expect.any(TransportClosedError),
      });
    },
  );

  it("keeps the temporary pane when the transport closes after only the pre-split option", async () => {
    const { t, client } = ready();
    t.send = (line) => {
      if (line.startsWith("display-message")) t.feed(replyTo(line, ["3.6"]));
      else if (line.startsWith("new-window"))
        t.feed(replyTo(line, ["@8\t%2\t"], "end", 3));
      else {
        t.feed(block(5, "end", ["@8\t%3\t"]));
        t.triggerClose({
          kind: "error",
          operation: "read",
          cause: new Error("EOF"),
        });
      }
      return { ok: true };
    };
    const attempt = newWindow(client, {
      sessionId: 0,
      command: ["true"],
      keepOnExit: "always",
    });
    await expect(attempt).rejects.toBeInstanceOf(WindowSetupError);
    await expect(attempt).rejects.toMatchObject({
      created: { windowId: 8, paneId: 2 },
      cause: expect.any(TransportClosedError),
    });
    await expect(attempt).rejects.toMatchObject({
      cause: {
        reason: "transport read failed: EOF",
        completed: [{ output: ["@8\t%3\t"] }],
      },
    });
  });

  it("a transport that closes before the sentinel's reply rejects the line: tmux may not have run it all", async () => {
    const { t, client } = ready();
    const call = client.execute("display -p a ; display -p b");
    t.feed(block(1, "end", ["a"]));
    t.triggerClose({ kind: "signal", signal: "SIGTERM" });

    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("a transport that closes before the sentinel's reply rejects with the line's failure when one came", async () => {
    const { t, client } = ready();
    const call = client.execute("display -p a ; kill-session -t nope");
    t.feed(block(1, "end", ["a"]));
    t.feed(block(2, "error", ["can't find session: nope"]));
    t.triggerClose({ kind: "signal", signal: "SIGTERM" });

    await expect(call).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(call).rejects.toMatchObject({
      message: "can't find session: nope",
    });
  });

  it("announces nothing tmux writes after a reply that ended the connection", () => {
    const { t, client } = ready();
    const heard = vi.fn();
    client.on("*", heard);

    t.feed(block(1, "end", ["stray"]) + "'false' returned 1\n%window-add @7\n");

    expect(heard.mock.calls.map(([ev]) => ev.type)).toEqual([
      "begin",
      "end",
      "exit",
      "connection-state",
    ]);
  });

  it("a parse error naming the sentinel without a line number is that line's own failure", async () => {
    const { t, client } = ready();
    const forged = client.execute(
      'display -p a ; tmux-control-mode-js-sentin"el"',
    );
    const forgedLine = lastSent(t);
    const next = client.execute("display -p c");
    const forgery =
      "parse error: unknown command: tmux-control-mode-js-sentinel";
    t.feed(block(1, "error", [forgery]));
    t.feed(sentinelBlock(2, forgedLine));
    t.feed(replyTo(lastSent(t), ["c"], "end", 3));

    await expect(forged).rejects.toMatchObject({ message: forgery });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
    expect(client.connectionState).toEqual({ status: "ready" });
  });

  it("output that reads as the line's sentinel reply, closed by %end, is the command's output", async () => {
    const { t, client } = ready();
    const title = client.execute("display -p '#{pane_title}'");
    const titleLine = lastSent(t);
    const next = client.execute("display -p c");
    const forgery = `parse error: unknown command: ${sentinelOf(titleLine)}`;
    t.feed(replyTo(titleLine, [forgery]));
    t.feed(replyTo(lastSent(t), ["c"], "end", 3));

    await expect(title).resolves.toMatchObject({ output: [forgery] });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
    expect(client.connectionState).toEqual({ status: "ready" });
  });
});

describe("native attach and shutdown", () => {
  it("bounds the handshake from construction even without an initial waiter", async () => {
    vi.useFakeTimers();
    try {
      const t = createFakeTransport();
      const close = vi.spyOn(t, "close");
      const client = new TmuxClient(t);
      const pending = client.execute("list-windows");
      t.feed("%begin 1 1 0\npartial\n");
      vi.advanceTimersByTime(9999);
      expect(client.connectionState.status).toBe("connecting");
      const waiting = client.waitForStartup();
      vi.advanceTimersByTime(1);
      await expect(waiting).rejects.toBeInstanceOf(TmuxStartupTimeoutError);
      await expect(client.waitForStartup()).rejects.toBeInstanceOf(
        TmuxStartupTimeoutError,
      );
      await expect(pending).rejects.toMatchObject({
        reason: expect.stringContaining("10s"),
      });
      t.feed("%end 1 1 0\n");
      client.close();
      expect(close).toHaveBeenCalledOnce();
      expect(client.connectionState).toMatchObject({
        status: "closed",
        reason: "startup-timeout",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "%begin 1 1 0\ncan't find session: work\n%error 1 1 0\n",
      "startup-error",
      "can't find session: work",
    ],
    ["%begin 1 1 0\n%end 1 2 0\n", "protocol-error", "%end 1 2 0"],
    ["banner\n%begin broken\n", "protocol-error", "%begin broken"],
    ["before\nsecond\n%exit\n", "exit", "before\nsecond"],
    [STARTUP_GREETING + "%exit detached\n", "exit", "detached"],
  ])(
    "keeps the cause for early and late observers of %j",
    async (wire, category, diagnostic) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      const states: string[] = [];
      const exits: (string | undefined)[] = [];
      client.on("connection-state", ({ state }) => states.push(state.status));
      client.on("exit", ({ reason }) => exits.push(reason));
      const waiting = client.waitForStartup();
      const cmd = client.execute("list-panes");
      t.feed(wire);
      t.triggerClose();
      await expect(waiting).rejects.toThrow(diagnostic);
      await expect(client.waitForStartup()).rejects.toThrow(diagnostic);
      await expect(cmd).rejects.toMatchObject({
        reason: expect.stringContaining(diagnostic),
      });
      expect(client.connectionState).toEqual({
        status: "closed",
        reason: category,
        detail: expect.stringContaining(diagnostic),
      });
      expect(exits).toEqual([expect.stringContaining(diagnostic)]);
      if (category !== "exit") expect(states).not.toContain("ready");
    },
  );

  it("admits no writes after exit but still delivers an earlier command's reply", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed("discard this banner\n" + STARTUP_GREETING);
    const accepted = client.execute("list-sessions");
    const line = lastSent(t);
    t.feed("%exit detached\n");
    expect(client.connectionState.status).toBe("closing");
    await expect(client.execute("list-windows")).rejects.toMatchObject({
      reason: "detached",
    });
    expect(t.sent).toEqual([line]);
    t.feed(replyTo(line, ["work"]));
    await expect(accepted).resolves.toMatchObject({ output: ["work"] });
    t.triggerClose({
      kind: "error",
      operation: "write",
      cause: new Error("EPIPE"),
    });
    client.close();
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
      detail: "detached",
    });
  });

  it("closes incomplete and queued lines once without a transport callback", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const close = vi.spyOn(t, "close");
    t.feed(STARTUP_GREETING);
    const partial = client.execute("list-panes ; list-windows");
    const queued = client.execute("list-sessions");
    t.feed(block(1, "end", ["%1"]) + "%begin 2 2 1\npartial\n");
    client.close();
    client.close();
    await expect(partial).rejects.toMatchObject({
      completed: [expect.objectContaining({ output: ["%1"] })],
    });
    await expect(queued).rejects.toBeInstanceOf(TransportClosedError);
    await expect(client.execute("list-clients")).rejects.toBeInstanceOf(
      TransportClosedError,
    );
    expect(t.sent).toHaveLength(2);
    expect(close).toHaveBeenCalledOnce();
    t.triggerClose({ kind: "exit", code: 1, stderr: "late" });
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
  });

  it.each(["throw", "undefined", "refuse"])(
    "preserves an immediate nested reply when the outer send fails (%s)",
    async (mode) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);
      const failure = new Error("pipe broke");
      let nested: Promise<CommandResponse> | undefined;
      // [LAW:no-ambient-temporal-coupling] A transport may deliver a notification
      // whose listener writes a second command before the first send returns.
      client.on("window-add", () => {
        nested = client.execute("list-windows");
      });
      vi.spyOn(t, "send")
        .mockImplementationOnce(() => {
          t.feed("%window-add @3\n");
          if (mode === "throw") throw failure;
          if (mode === "refuse")
            return { ok: false, closing: false, reason: "busy" };
          // @ts-expect-error A JavaScript transport forgot to return a SendResult.
          const missing: ReturnType<typeof t.send> = undefined;
          return missing;
        })
        .mockImplementationOnce((sent) => {
          t.feed(replyTo(sent, ["@3"]));
          return { ok: true };
        });
      const outer = client.execute("list-clients");
      if (mode === "refuse")
        await expect(outer).rejects.toBeInstanceOf(TransportSendError);
      else {
        await expect(outer).rejects.toBeInstanceOf(TransportThrewError);
        await expect(outer).rejects.toMatchObject({
          cause: mode === "throw" ? failure : expect.any(TypeError),
        });
      }
      await expect(nested).resolves.toMatchObject({ output: ["@3"] });
    },
  );

  it.each(["malformed begin", "wrong line number", "later line's marker"])(
    "ends an untrustworthy reply stream on %s",
    async (kind) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);
      const first = client.execute("list-panes");
      const next = client.execute("list-windows");
      const exits = vi.fn();
      client.on("exit", exits);
      const bad =
        kind === "malformed begin"
          ? "%begin broken\n"
          : kind === "wrong line number"
            ? sentinelBlock(2, t.sent[0], 999)
            : sentinelBlock(2, t.sent[1]);
      t.feed(bad + replyTo(lastSent(t), ["wrong"]));
      await expect(first).rejects.toBeInstanceOf(TransportClosedError);
      await expect(next).rejects.toBeInstanceOf(TransportClosedError);
      expect(client.connectionState).toMatchObject({
        status: "closed",
        reason: "protocol-error",
        detail: expect.any(String),
      });
      expect(exits).toHaveBeenCalledOnce();
    },
  );
});

describe("control stream with a closed write side", () => {
  const broken = () => ({ ok: false, closing: true, reason: "EPIPE" }) as const;

  it.each(["before", "after"])(
    "routes tail bytes to scoped readers with a listing answered %s refusal",
    async (timing) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      const window: string[] = [];
      const session: string[] = [];
      for (const [scope, seen] of [
        [windowScope(3), window],
        [sessionScope(1), session],
      ] as const) {
        client.attachBytesSink(
          {
            write: ({ data }) => seen.push(new TextDecoder().decode(data)),
            end: () => seen.push("end"),
          },
          { scope },
        );
      }
      t.feed(STARTUP_GREETING);
      const listing = replyTo(lastSent(t), ["%5 @3 $1 0"]);
      if (timing === "before") {
        t.feed(listing);
      }
      t.send = broken;
      await expect(client.execute("list-clients")).rejects.toMatchObject({
        reason: "EPIPE",
      });
      t.feed("%output %5 tail\n");
      if (timing === "after") t.feed(listing);
      t.triggerClose();
      expect(window).toEqual(["tail", "end"]);
      expect(session).toEqual(["tail", "end"]);
    },
  );

  it("shares the accepted listing when another reader joins before a write failure", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const seen: string[] = [];
    const late = vi.fn();
    client.attachBytesSink(
      {
        write: ({ data }) => seen.push(new TextDecoder().decode(data)),
        end: () => seen.push("end"),
      },
      { scope: windowScope(3) },
    );
    t.feed(STARTUP_GREETING);
    const listing = replyTo(lastSent(t), ["%5 @3 $1 0"]);
    t.feed("%output %5 tail\n");
    t.send = broken;
    client.attachBytesSink(
      { write: late, end: vi.fn() },
      { scope: sessionScope(1) },
    );
    await expect(client.execute("list-clients")).rejects.toMatchObject({
      reason: "EPIPE",
    });
    t.feed(listing);
    t.feed("%output %5 last\n");
    t.triggerClose();
    expect(seen).toEqual(["tail", "last", "end"]);
    expect(late).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(late.mock.calls[0][0].data)).toBe("last");
  });

  it.each([
    "command attach-session: unknown flag -Z\n%exit\n",
    "%begin 1 1 0\ncommand attach-session: unknown flag -Z\n%error 1 1 0\n",
  ])(
    "keeps an attach diagnostic buffered behind a refused command",
    async (wire) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.send = broken;
      await expect(client.execute("list-panes")).rejects.toMatchObject({
        reason: "EPIPE",
      });
      t.feed(wire);
      t.triggerClose({ kind: "exit", code: 1 });
      await expect(client.waitForStartup()).rejects.toThrow("unknown flag -Z");
      expect(client.connectionState).toMatchObject({
        status: "closed",
        detail: expect.stringContaining("unknown flag -Z"),
      });
    },
  );

  it("reports lost framing even if writes already failed", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const call = client.execute("list-windows");
    t.send = broken;
    await expect(client.execute("list-panes")).rejects.toMatchObject({
      reason: "EPIPE",
    });
    t.feed("%begin broken\n");
    await expect(call).rejects.toThrow("malformed %begin");
    expect(client.connectionState).toMatchObject({
      status: "closed",
      reason: "protocol-error",
    });
  });

  it("cancels the startup deadline when the handshake succeeds", async () => {
    vi.useFakeTimers();
    try {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);
      await client.waitForStartup();
      expect(vi.getTimerCount()).toBe(0);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

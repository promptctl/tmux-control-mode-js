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
import type { TmuxTransport } from "../../src/transport/types.js";
import type { ConnectionState } from "../../src/connection-state.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  TmuxCommandError,
  TmuxInvalidCommandError,
  TmuxProtocolError,
  TransportClosedError,
  TransportSendError,
} from "../../src/errors.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { paneScope, sessionScope } from "../../src/pane-output.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import {
  block,
  lineNumberOf,
  replyTo,
  sentinelBlock,
} from "./_helpers/wire.js";

interface FakeTransport extends TmuxTransport {
  // What execute() wrote, one entry per command line.
  readonly sent: string[];
  feed(chunk: string): void;
  triggerClose(reason?: string): void;
}

// The line the client wrote last.
function lastSent(t: { readonly sent: readonly string[] }): string {
  const line = t.sent.at(-1);
  if (line === undefined) throw new Error("nothing was sent");
  return line;
}

function createFakeTransport(): FakeTransport {
  const dataCallbacks: ((chunk: string) => void)[] = [];
  const closeCallbacks: ((reason?: string) => void)[] = [];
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
    triggerClose(reason): void {
      closeCallbacks.forEach((cb) => cb(reason));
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
      sentinelBlock(3, lineNumberOf(lastSent(t))) +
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
      sentinelBlock(4, lineNumberOf(lastSent(t))),
  );
  await pending;
  expect(gaps).toEqual([1, 2]);
  const quoted = client.execute(
    `refresh-client -B "sub::x ; refresh-client -A %3:off ; y" ; refresh-client -A %4:off`,
  );
  t.feed(
    block(5, "end", []) +
      block(6, "end", []) +
      sentinelBlock(7, lineNumberOf(lastSent(t))),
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
        sentinelBlock(3, lineNumberOf(lastSent(t))),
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
    t.triggerClose("child exited");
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
    t.triggerClose("ENOENT");

    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
    await expect(call).rejects.toMatchObject({ reason: "ENOENT" });
  });

  it("rejects an inflight command (%begin arrived, %end/%error never did)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);

    const call = client.execute("list-windows");
    t.feed("%begin 1 1 1\n");
    t.triggerClose("ENOENT");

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
      t.feed(sentinelBlock(1, lineNumberOf(lastSent(t))));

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
  it("prefers tmux's %exit reason over the transport's raw close reason", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    t.feed("%exit lost tty\n");
    t.triggerClose("EPIPE");

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: "lost tty" });
    // The 'exit' event's dedup and connectionState's reason classification
    // are independent computations over the same onClose call — tmux's own
    // %exit reason won the 'exit' event above, but connectionState still
    // classifies by the transport's own raw close reason, which here still
    // carried an error (EPIPE) even though tmux exited gracefully.
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
    });
  });

  it("falls back to the transport's reason when tmux never sent %exit", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    t.triggerClose("ENOENT");

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: "ENOENT" });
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

// tmux-server-events-6sp.sik: a failed attach's text used to be discarded and
// the caller got only `exit 1`. The wire traces are real tmux 3.8's.
describe("TmuxClient — why the connection ended reaches 'exit' and every rejection", () => {
  it.each([
    {
      ended: "with the startup command's %error text",
      wire: "%begin 1 1 0\ncan't find session: nope\n%error 1 1 0\n%exit\n",
      close: "exit 1",
      reason: "can't find session: nope",
      ready: true,
    },
    {
      ended: "with the line tmux writes for a startup command it cannot parse",
      wire: "command attach-session: unknown flag -Z\n%exit\n",
      close: "exit 1",
      reason: "command attach-session: unknown flag -Z",
      ready: false,
    },
    {
      ended: "with the transport's reason when tmux wrote nothing",
      wire: "",
      close: "no server running on /tmp/tmux-501/idle",
      reason: "no server running on /tmp/tmux-501/idle",
      ready: false,
    },
    {
      ended: "with tmux's %exit reason, not the process's exit code",
      wire: "%exit server exited unexpectedly\n",
      close: "exit 1",
      reason: "server exited unexpectedly",
      ready: false,
    },
    {
      ended: "with no reason on a bare %exit, whatever the exit code",
      wire: STARTUP_GREETING + "%exit\n",
      close: "exit 1",
      reason: undefined,
      ready: true,
    },
    {
      ended: "with no reason when the only unguarded line was run-shell's",
      wire: STARTUP_GREETING + "'false' returned 1\n%exit\n",
      close: "exit 1",
      reason: undefined,
      ready: true,
    },
    {
      ended:
        "with no reason when an unguarded line came before a startup reply that succeeded",
      wire: "Last login: Fri\n" + STARTUP_GREETING + "%exit\n",
      close: "exit 1",
      reason: undefined,
      ready: true,
    },
    {
      ended:
        "with no reason when an unguarded line came before a startup reply whose terminator was malformed",
      wire: "Last login: Fri\n%begin 1 1 0\n%end\n%exit\n",
      close: "exit 1",
      reason: undefined,
      ready: true,
    },
    {
      ended:
        "with no reason on a `-CC` stream, whose startup reply follows the DCS introducer",
      wire: "\x1bP1000p%begin 1 1 0\r\n%end 1 1 0\r\n%exit\r\n\x1b\\",
      close: "exit 1",
      reason: undefined,
      ready: true,
    },
  ])("$ended", async ({ wire, close, reason, ready }) => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);
    const states: ConnectionState[] = [];
    client.on("connection-state", (ev) => states.push(ev.state));

    const pending = client.execute("list-sessions");
    t.feed(wire);
    t.triggerClose(close);

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason });
    await expect(pending).rejects.toBeInstanceOf(TransportClosedError);
    await expect(pending).rejects.toMatchObject({ reason });
    expect(states.some((s) => s.status === "ready")).toBe(ready);

    const late = client.execute("list-sessions");
    // Issued after the close, it gets the answer a command pending at the
    // close got.
    await expect(late).rejects.toBeInstanceOf(TransportClosedError);
    await expect(late).rejects.toMatchObject({ reason });
  });

  it("retains the failed startup reply before exit and across later unsolicited replies", () => {
    const transport = createFakeTransport();
    const client = new TmuxClient(transport);
    transport.feed("%begin 1 1 0\ncan't find session: nope\n%error 1 1 0\n");
    transport.feed("%begin 2 2 0\n%end 2 2 0\n");
    expect(client.startupState).toEqual({
      status: "failed",
      reason: "can't find session: nope",
    });
    transport.feed("%exit\n");
    transport.triggerClose("exit 1");
    expect(client.startupState).toEqual({
      status: "ended",
      reason: "can't find session: nope",
    });
  });

  it.each(["%end 2 1 0", "%end 1 2 0", "%error 1 1 1", "%end 1"])(
    "rejects %s as a startup terminator and recovers for later commands",
    (end) => {
      const transport = createFakeTransport();
      const client = new TmuxClient(transport);
      expect(client.startupState).toEqual({ status: "pending" });
      const replies = vi.fn();
      client.on("unsolicited-response", replies);
      transport.feed(`%begin 1 1 0\n${end}\n%begin 2 3 0\n%end 2 3 0\n`);
      expect(client.startupState).toEqual({
        status: "failed",
        reason: expect.stringContaining(end),
      });
      expect(replies).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          response: expect.objectContaining({
            commandNumber: 3,
            success: true,
          }),
        }),
      );
    },
  );

  it("keeps every line written before tmux refuses its start, in order", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);
    const pending = client.execute("list-sessions");
    t.feed("first line\n\nsecond line\n%exit\n");
    t.triggerClose("exit 1");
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
    t.triggerClose("exit 1");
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
    t.feed(sentinelBlock(6, lineNumberOf(renameLine)));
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
    t.triggerClose("ENOENT");
    // A late chunk containing %exit — a delayed/chaotic-delivery race — must
    // not dispatch through handleMessage at all once closed is terminal.
    t.feed("%exit lost tty\n");

    expect(exits).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledWith({ type: "exit", reason: "ENOENT" });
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
    t.feed(sentinelBlock(6, lineNumberOf(callLine)));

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
      t.feed(sentinelBlock(3, lineNumberOf(lastSent(t))));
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

  it("a malformed terminator on the startup greeting itself still reaches 'ready'", () => {
    // The startup reply settles like any other block, so every subsequent
    // guard block correlates normally.
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const states: ConnectionState[] = [];
    client.on("connection-state", (ev) => states.push(ev.state));
    const protocolErrors = vi.fn();
    client.on("protocol-error", protocolErrors);
    const unsolicited = vi.fn();
    client.on("unsolicited-response", unsolicited);

    t.feed("%begin 0 0 0\n");
    t.feed("%end 0 0\n"); // truncated greeting terminator

    expect(client.connectionState).toEqual({ status: "ready" });
    // No response to announce: 'protocol-error' is the report.
    expect(unsolicited).not.toHaveBeenCalled();
    expect(states).toContainEqual({ status: "ready" });
    expect(protocolErrors).toHaveBeenCalledWith({
      type: "protocol-error",
      kind: "terminator",
      commandNumber: 0,
      line: "%end 0 0",
    });

    // The connection correlates normally from here on.
    const call = client.execute("list-windows");
    t.feed(replyTo(lastSent(t)));
    return expect(call).resolves.toMatchObject({ success: true });
  });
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

  it("ends the connection on an unreadable %begin, so no reply reaches the wrong command", async () => {
    const t = createFakeTransport();
    const close = vi.spyOn(t, "close");
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    const exits = vi.fn();
    client.on("exit", exits);
    const notifications = vi.fn();
    client.on("*", (msg) => {
      if (msg.type === "window-add") notifications(msg);
    });
    // Every listener the end is announced to issues a command; none of them
    // may reach tmux, whose replies no longer reach their callers.
    const later: Promise<CommandResponse>[] = [];
    const order: string[] = [];
    client.on("*", (msg) => {
      if (
        msg.type === "protocol-error" ||
        msg.type === "exit" ||
        msg.type === "connection-state"
      ) {
        order.push(msg.type);
        later.push(client.execute("list-sessions"));
      }
    });

    const first = client.execute("list-windows");
    const second = client.execute("list-panes");
    const send = vi.spyOn(t, "send");
    // One chunk: the unreadable %begin, its block's body (one line looks like
    // a notification), its %end, then the well-formed reply that answers
    // `second` — which must not be handed to anyone.
    t.feed(
      "%begin 5 x 1\n" +
        "%window-add @7\n" +
        "@2 editor\n" +
        "%end 5 1 1\n" +
        "%begin 6 2 1\n%end 6 2 1\n",
    );

    const line = "%begin 5 x 1";
    await expect(first).rejects.toBeInstanceOf(TransportClosedError);
    await expect(second).rejects.toBeInstanceOf(TransportClosedError);
    // The report comes first, so a bridge still forwards it before 'closed'.
    expect(order).toEqual(["protocol-error", "exit", "connection-state"]);
    expect(send).not.toHaveBeenCalled();
    for (const refused of later) {
      await expect(refused).rejects.toBeInstanceOf(TransportClosedError);
    }
    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: `malformed %begin: ${JSON.stringify(line)}`,
    });
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(notifications).not.toHaveBeenCalled();

    // The transport's own close, arriving later, changes nothing.
    t.triggerClose("killed");
    expect(exits).toHaveBeenCalledTimes(1);
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
    });
  });

  it("an unreadable startup %begin is the exit's reason, not a line before it", () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t);
    const exits = vi.fn();
    client.on("exit", exits);

    t.feed("Last login: Thu Nov 12 09:00:00\n%begin 0 x 0\n");

    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: 'malformed %begin: "%begin 0 x 0"',
    });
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

    expect(t.sent.some((s) => s.startsWith("list-panes -a"))).toBe(true);
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "disposed",
    });
    expect(topologyErrors).not.toHaveBeenCalled();
    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportClosedError,
    );
  });

  it("a listener that throws mid-read leaves the rest of the read delivered, and its error reported", () => {
    const reported: (() => void)[] = [];
    vi.stubGlobal("queueMicrotask", (fn: () => void) => reported.push(fn));
    try {
      const t = createFakeTransport();
      const client = new TmuxClient(t);
      t.feed(STARTUP_GREETING);
      const boom = new Error("listener broke");
      client.on("window-add", () => {
        throw boom;
      });
      const adds = vi.fn();
      const all = vi.fn();
      client.on("window-add", adds);
      client.on("*", all);
      const closes = vi.fn();
      client.on("window-close", closes);

      expect(() => t.feed("%window-add @1\n%window-close @1\n")).not.toThrow();
      expect(adds).toHaveBeenCalledTimes(1);
      expect(all).toHaveBeenCalledWith(
        expect.objectContaining({ type: "window-add" }),
      );
      expect(closes).toHaveBeenCalledTimes(1);
      expect(reported).toHaveLength(1);
      expect(() => reported[0]?.()).toThrow(boom);
    } finally {
      vi.unstubAllGlobals();
    }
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

    t.triggerClose("killed");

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

  it("over ./mock, a command a throwing listener sends still resolves, and the mock keeps serving", async () => {
    vi.stubGlobal("queueMicrotask", () => {});
    try {
      const server = new MockTmuxServer({
        greeting: [{ type: "window-add", windowId: 2 }],
        respond: (cmd) =>
          cmd.startsWith("list-windows")
            ? { kind: "ok", output: ["@2 editor"] }
            : undefined,
      });
      const client = new TmuxClient(server);
      let sent: Promise<CommandResponse> | undefined;
      client.on("window-add", () => {
        sent = client.execute("list-windows");
        throw new Error("listener broke");
      });

      server.start();

      await expect(sent).resolves.toMatchObject({ output: ["@2 editor"] });
      await expect(client.execute("list-windows")).resolves.toMatchObject({
        output: ["@2 editor"],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("TmuxClient — a dying transport's refusal waits for its close", () => {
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

  it("a command refused while closing settles at close with the connection's end", async () => {
    const t = dyingTransport();
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);
    t.die("stdin failed: EPIPE");

    let settled = false;
    const call = client.execute("list-windows");
    void call.catch(() => undefined).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    t.feed("%exit server exited\n");
    t.triggerClose("exit 1");
    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
    await expect(call).rejects.toMatchObject({ reason: "server exited" });
  });

  it("a held refusal claims no reply, even from a transport that accepts a later send", async () => {
    let refuse = true;
    const t = createFakeTransport();
    t.send = () =>
      refuse
        ? { ok: false, reason: "stdin failed: EPIPE", closing: true }
        : { ok: true };
    const client = new TmuxClient(t);
    t.feed(STARTUP_GREETING);

    const held = client.execute("list-windows");
    void held.catch(() => undefined);
    // A transport breaking its promise that every later send is refused.
    refuse = false;
    const sent = client.execute("list-sessions");
    // list-sessions is line 2: the held refusal was numbered 1 and never sent.
    t.feed(block(2, "end", ["$0 main"]) + sentinelBlock(3, 2));

    await expect(sent).resolves.toMatchObject({ output: ["$0 main"] });
    t.triggerClose("exit 1");
    await expect(held).rejects.toBeInstanceOf(TransportClosedError);
  });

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

    t.triggerClose("exit 1");
    await new Promise((r) => setTimeout(r, 0));

    expect(topologyErrors).not.toHaveBeenCalled();
    // The refresh the window-add asked for was the last query sent: no
    // recovery bootstrap followed its refusal.
    expect(t.sent.at(-1)).toMatch(/^list-panes -t @5/);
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

  it("a line of two commands resolves with both outputs; the next caller gets its own", async () => {
    const { t, client } = ready();
    const list = client.execute("display -p a ; display -p b");
    const listLine = lastSent(t);
    const next = client.execute("display -p c");
    t.feed(
      block(1, "end", ["a"]) +
        block(2, "end", ["b"]) +
        sentinelBlock(3, lineNumberOf(listLine)),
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
    t.feed(sentinelBlock(5, lineNumberOf(hiddenLine)));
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
    t.feed(sentinelBlock(3, lineNumberOf(listLine)));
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
        sentinelBlock(2, lineNumberOf(lastSent(t))).replaceAll("\n", "\r\n"),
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
      t.feed(
        sentinelBlock(2, lineNumberOf(callLine)).replace(
          "%error 2 2 1",
          damaged,
        ),
      );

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
    "keeps the confirmed pane when %s drops before the creation sentinel",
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
          t.feed(block(4, "end", ["@8\t%3\t"]));
          t.triggerClose("EOF");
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

  it("a transport that closes before the sentinel's reply rejects the line: tmux may not have run it all", async () => {
    const { t, client } = ready();
    const call = client.execute("display -p a ; display -p b");
    t.feed(block(1, "end", ["a"]));
    t.triggerClose("killed");

    await expect(call).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("a transport that closes before the sentinel's reply rejects with the line's failure when one came", async () => {
    const { t, client } = ready();
    const call = client.execute("display -p a ; kill-session -t nope");
    t.feed(block(1, "end", ["a"]));
    t.feed(block(2, "error", ["can't find session: nope"]));
    t.triggerClose("killed");

    await expect(call).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(call).rejects.toMatchObject({
      message: "can't find session: nope",
    });
  });

  it("a sentinel for another line ends the connection, and no caller gets another's reply", async () => {
    const { t, client } = ready();
    const close = vi.spyOn(t, "close");
    const exits = vi.fn();
    client.on("exit", exits);
    const first = client.execute("display -p a");
    const second = client.execute("display -p b");
    const secondLine = lastSent(t);
    // Line 1's sentinel reply was lost: line 2's arrives while line 1 waits.
    t.feed(block(1, "end", ["a"]) + sentinelBlock(2, lineNumberOf(secondLine)));
    t.feed(replyTo(secondLine, ["b"], "end", 3));

    await expect(first).rejects.toBeInstanceOf(TransportClosedError);
    await expect(second).rejects.toBeInstanceOf(TransportClosedError);
    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: `tmux ended command line ${lineNumberOf(secondLine)} while line ${lineNumberOf(secondLine) - 1} was awaiting its reply`,
    });
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a reply to a line nobody is awaiting ends the connection", () => {
    const { t, client } = ready();
    const exits = vi.fn();
    client.on("exit", exits);

    t.feed(block(1, "end", ["stray"]));

    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: "tmux answered a command line while no line was awaiting a reply",
    });
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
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
    t.feed(sentinelBlock(2, lineNumberOf(forgedLine)));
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
    const forgery = `parse error: unknown command: tmux-control-mode-js-sentinel-${lineNumberOf(titleLine)}`;
    t.feed(replyTo(titleLine, [forgery]));
    t.feed(replyTo(lastSent(t), ["c"], "end", 3));

    await expect(title).resolves.toMatchObject({ output: [forgery] });
    await expect(next).resolves.toMatchObject({ output: ["c"] });
    expect(client.connectionState).toEqual({ status: "ready" });
  });
});

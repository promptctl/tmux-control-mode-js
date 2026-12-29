// tests/unit/parser.test.ts
// Fixture-driven and unit tests for TmuxParser

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join, dirname } from "path";
import { TmuxParser, type ReplyBlock } from "../../src/protocol/parser.js";
import { TmuxClient } from "../../src/client.js";
import { TmuxProtocolError } from "../../src/errors.js";
import { MockTmuxServer } from "../../src/mock/server.js";
import { exec } from "../../src/native-command.js";
import { subscribe } from "../../src/native-events.js";
import { unknownCommandReply } from "../../src/protocol/encoder.js";
import { sentinelOf } from "./_helpers/wire.js";
import type {
  ProtocolErrorMessage,
  TmuxMessage,
} from "../../src/protocol/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function fixtureContent(name: string): string {
  return readFileSync(join(__dirname, "../fixtures", name), "utf8");
}

// For a test whose input is well-formed: a protocol-error fails it.
function unexpected(error: ProtocolErrorMessage): never {
  throw new Error(`unexpected protocol-error: ${JSON.stringify(error)}`);
}

function collect(content: string): {
  messages: TmuxMessage[];
  outputLines: { commandNumber: number; line: string }[];
  protocolErrors: ProtocolErrorMessage[];
} {
  const messages: TmuxMessage[] = [];
  const outputLines: { commandNumber: number; line: string }[] = [];
  const protocolErrors: ProtocolErrorMessage[] = [];
  const parser = new TmuxParser(
    (msg) => messages.push(msg),
    (error) => protocolErrors.push(error),
  );
  parser.onOutputLine = (commandNumber, line) =>
    outputLines.push({ commandNumber, line });
  parser.feed(content);
  return { messages, outputLines, protocolErrors };
}

type MessageOf<T extends TmuxMessage["type"]> = Extract<
  TmuxMessage,
  { type: T }
>;

function ofType<T extends TmuxMessage["type"]>(
  messages: TmuxMessage[],
  type: T,
): MessageOf<T>[] {
  return messages.filter((m): m is MessageOf<T> => m.type === type);
}

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what}, found none`);
  return value;
}

function asType<T extends TmuxMessage["type"]>(
  message: TmuxMessage | undefined,
  type: T,
): MessageOf<T> {
  if (message?.type !== type) {
    throw new Error(`expected a ${type} message, got ${message?.type}`);
  }
  return message as MessageOf<T>;
}

// ---------------------------------------------------------------------------
// Fixture: startup.txt
// ---------------------------------------------------------------------------

it("keeps the opening guard private when a JavaScript observer edits its message", () => {
  const parser = new TmuxParser((msg) => {
    if (msg.type === "begin") Object.assign(msg, { commandNumber: 99 });
  }, unexpected);
  const owners: number[] = [];
  parser.onOutputLine = (command) => owners.push(command);
  parser.feed("%begin 1 1 0\nhello\n%end 1 1 0\n");
  expect(owners).toEqual([1]);
});

describe("fixture: startup.txt", () => {
  it("emits expected messages in order", () => {
    const { messages } = collect(fixtureContent("startup.txt"));

    expect(messages[0]).toMatchObject({
      type: "begin",
      timestamp: 1699900000,
      commandNumber: 0,
      flags: 0,
    });
    expect(messages[1]).toMatchObject({
      type: "end",
      timestamp: 1699900000,
      commandNumber: 0,
      flags: 0,
    });
    expect(messages[2]).toMatchObject({
      type: "session-changed",
      sessionId: 1,
      name: "main",
    });
    expect(messages[3]).toMatchObject({ type: "sessions-changed" });
    expect(messages[4]).toMatchObject({ type: "window-add", windowId: 1 });
    expect(messages[5]).toMatchObject({
      type: "window-pane-changed",
      windowId: 1,
      paneId: 1,
    });
    expect(messages[6]).toMatchObject({
      type: "layout-change",
      windowId: 1,
      windowLayout: "4b5a,220x50,0,0,%1",
      windowVisibleLayout: "4b5a,220x50,0,0,%1",
      windowFlags: "*",
    });
    expect(messages[7]).toMatchObject({
      type: "session-window-changed",
      sessionId: 1,
      windowId: 1,
    });
    expect(messages).toHaveLength(8);
  });

  it("emits no output lines (the begin/end block is empty)", () => {
    const { outputLines } = collect(fixtureContent("startup.txt"));
    expect(outputLines).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Fixture: basic-command-response.txt
// ---------------------------------------------------------------------------

describe("fixture: basic-command-response.txt", () => {
  it("emits begin/end guards for each block", () => {
    const { messages } = collect(fixtureContent("basic-command-response.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual(["begin", "end", "begin", "end", "begin", "end"]);
  });

  it("routes output lines to onOutputLine with correct commandNumber", () => {
    const { outputLines } = collect(
      fixtureContent("basic-command-response.txt"),
    );
    // block 1 (commandNumber=1): one output line
    expect(outputLines[0]).toEqual({
      commandNumber: 1,
      line: "0: bash* (1 panes) [220x50] [layout 4b5a,220x50,0,0,%1] @1 (active)",
    });
    // block 2 (commandNumber=2): one output line
    expect(outputLines[1]).toEqual({
      commandNumber: 2,
      line: "0: [220x50] [history 1000/50000, 204800 bytes] %1 (active)",
    });
    // block 3 (commandNumber=3): no output lines
    expect(outputLines).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Fixture: error-response.txt
// ---------------------------------------------------------------------------

describe("fixture: error-response.txt", () => {
  it("emits begin/error guards for each block", () => {
    const { messages } = collect(fixtureContent("error-response.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "begin",
      "error",
      "begin",
      "error",
      "begin",
      "error",
    ]);
  });

  it("routes error output lines to onOutputLine", () => {
    const { outputLines } = collect(fixtureContent("error-response.txt"));
    expect(outputLines[0]).toEqual({
      commandNumber: 4,
      line: "unknown command: bad-command",
    });
    expect(outputLines[1]).toEqual({
      commandNumber: 5,
      line: "no server running on /tmp/tmux-1000/default",
    });
    expect(outputLines[2]).toEqual({
      commandNumber: 6,
      line: "can't find window: @99",
    });
    expect(outputLines).toHaveLength(3);
  });

  it("error guard commandNumbers match begin commandNumbers", () => {
    const { messages } = collect(fixtureContent("error-response.txt"));
    expect(messages[0]).toMatchObject({ type: "begin", commandNumber: 4 });
    expect(messages[1]).toMatchObject({ type: "error", commandNumber: 4 });
    expect(messages[2]).toMatchObject({ type: "begin", commandNumber: 5 });
    expect(messages[3]).toMatchObject({ type: "error", commandNumber: 5 });
    expect(messages[4]).toMatchObject({ type: "begin", commandNumber: 6 });
    expect(messages[5]).toMatchObject({ type: "error", commandNumber: 6 });
  });
});

// ---------------------------------------------------------------------------
// Fixture: output-octal-escapes.txt
// ---------------------------------------------------------------------------

describe("fixture: output-octal-escapes.txt", () => {
  it("emits output messages for each line", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    const outputs = messages.filter((m) => m.type === "output");
    expect(outputs).toHaveLength(12);
  });

  it("decodes \\012 as newline in first output", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    const first = found(
      ofType(messages, "output").find((m) => m.paneId === 1),
      "a matching output message",
    );
    // "hello\012" → hello + newline
    expect(first.data[5]).toBe(10);
  });

  it("decodes ANSI escape: \\033[1;32m", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    // "green bold" line: starts with ESC
    const ansiMsg = found(
      ofType(messages, "output").find((m) => m.data[0] === 27),
      "a matching output message",
    );
    expect(ansiMsg.data[0]).toBe(27); // ESC
  });

  it("decodes \\134 as backslash", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    // "\\134backslash\\134test\\012" — first byte is 0x5c
    const backslashMsg = found(
      ofType(messages, "output").find((m) => m.data[0] === 0x5c),
      "a matching output message",
    );
    expect(backslashMsg.data[0]).toBe(0x5c);
  });

  it("\\000 null byte decodes correctly", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    const nullMsg = ofType(messages, "output").find((m) => m.data[0] === 0);
    expect(nullMsg).toBeDefined();
  });

  it("\\377 high byte on pane 2 decodes to 0xff", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    const pane2Msgs = ofType(messages, "output").filter((m) => m.paneId === 2);
    expect(pane2Msgs).toHaveLength(1);
    expect(pane2Msgs[0].data[0]).toBe(0xff);
  });

  it("substitutes ? for an out-of-range octal escape and keeps adjacent bytes", () => {
    const { messages, protocolErrors } = collect(
      "%output %0 A\\377\\400B\\4\r00\\777C\\015\r\n",
    );
    expect(protocolErrors).toEqual([]);
    expect(messages).toEqual([
      {
        type: "output",
        paneId: 0,
        data: new Uint8Array([0x41, 0xff, 0x3f, 0x42, 0x3f, 0x3f, 0x43, 0x0d]),
      },
    ]);
  });

  it("pane 3 VT sequence starts with ESC", () => {
    const { messages } = collect(fixtureContent("output-octal-escapes.txt"));
    const pane3Msg = found(
      ofType(messages, "output").find((m) => m.paneId === 3),
      "a matching output message",
    );
    expect(pane3Msg.data[0]).toBe(27); // ESC from \033
  });
});

// ---------------------------------------------------------------------------
// Fixture: extended-output.txt
// ---------------------------------------------------------------------------

describe("fixture: extended-output.txt", () => {
  it("emits extended-output messages", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    expect(messages.every((m) => m.type === "extended-output")).toBe(true);
    expect(messages).toHaveLength(5);
  });

  it("first entry: paneId=1, age=1000, data starts with h", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    const first = asType(messages[0], "extended-output");
    expect(first.paneId).toBe(1);
    expect(first.age).toBe(1000);
    // "hello\012" — first byte is 'h'
    expect(first.data[0]).toBe(104); // 'h'
  });

  it("second entry: paneId=2, age=2500, data starts with ESC (bold)", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    const second = asType(messages[1], "extended-output");
    expect(second.paneId).toBe(2);
    expect(second.age).toBe(2500);
    expect(second.data[0]).toBe(27); // ESC
  });

  it("third entry: paneId=1, age=0, plain text", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    const third = asType(messages[2], "extended-output");
    expect(third.paneId).toBe(1);
    expect(third.age).toBe(0);
    // "plain output no escapes\012" — first byte is 'p'
    expect(third.data[0]).toBe(112); // 'p'
  });

  it("fourth entry: paneId=3, age=999999, backslash decoded", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    const fourth = asType(messages[3], "extended-output");
    expect(fourth.paneId).toBe(3);
    expect(fourth.age).toBe(999999);
    expect(fourth.data[0]).toBe(0x5c); // backslash from \134
  });

  it("fifth entry: paneId=1, age=500, null and 0xff bytes", () => {
    const { messages } = collect(fixtureContent("extended-output.txt"));
    const fifth = asType(messages[4], "extended-output");
    expect(fifth.paneId).toBe(1);
    expect(fifth.age).toBe(500);
    expect(fifth.data[0]).toBe(0); // \000
    expect(fifth.data[1]).toBe(0xff); // \377
  });
});

// ---------------------------------------------------------------------------
// Fixture: pause-continue.txt
// ---------------------------------------------------------------------------

describe("fixture: pause-continue.txt", () => {
  it("emits output, pause, continue messages in order", () => {
    const { messages } = collect(fixtureContent("pause-continue.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "output", // first chunk
      "output", // second chunk
      "output", // third chunk
      "pause", // %pause %1
      "output", // output after pause
      "continue", // %continue %1
      "output", // resumed output
      "output", // pane two
      "pause", // %pause %2
      "continue", // %continue %2
      "output", // pane two resumed
    ]);
  });

  it("pause for pane 1", () => {
    const { messages } = collect(fixtureContent("pause-continue.txt"));
    const pause = ofType(messages, "pause")[0];
    expect(pause.paneId).toBe(1);
  });

  it("continue for pane 1", () => {
    const { messages } = collect(fixtureContent("pause-continue.txt"));
    const cont = ofType(messages, "continue")[0];
    expect(cont.paneId).toBe(1);
  });

  it("pane 2 pause and continue", () => {
    const { messages } = collect(fixtureContent("pause-continue.txt"));
    const pauses = ofType(messages, "pause");
    const continues = ofType(messages, "continue");
    expect(pauses[1].paneId).toBe(2);
    expect(continues[1].paneId).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Fixture: exit.txt
// ---------------------------------------------------------------------------

describe("fixture: exit.txt", () => {
  it("emits begin, end, then exit with no reason", () => {
    const { messages } = collect(fixtureContent("exit.txt"));
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ type: "begin", commandNumber: 10 });
    expect(messages[1]).toMatchObject({ type: "end", commandNumber: 10 });
    expect(messages[2]).toMatchObject({ type: "exit" });
    expect(asType(messages[2], "exit").reason).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fixture: exit-with-reason.txt
// ---------------------------------------------------------------------------

describe("fixture: exit-with-reason.txt", () => {
  it("emits begin, end, then exit with reason 'detached'", () => {
    const { messages } = collect(fixtureContent("exit-with-reason.txt"));
    expect(messages[0]).toMatchObject({ type: "begin", commandNumber: 20 });
    expect(messages[1]).toMatchObject({ type: "end", commandNumber: 20 });
    expect(messages[2]).toMatchObject({ type: "exit", reason: "detached" });
    expect(messages).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Fixture: window-lifecycle.txt
// ---------------------------------------------------------------------------

describe("fixture: window-lifecycle.txt", () => {
  it("emits correct types in order", () => {
    const { messages } = collect(fixtureContent("window-lifecycle.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "window-add", // @1
      "window-pane-changed", // @1 %1
      "layout-change", // @1 *
      "window-renamed", // @1 bash
      "window-add", // @2
      "window-pane-changed", // @2 %2
      "layout-change", // @2 -
      "layout-change", // @1 *
      "window-renamed", // @2 vim
      "window-pane-changed", // @1 %1
      "layout-change", // @2 -
      "layout-change", // @1 *
      "window-close", // @2
      "layout-change", // @1 *
      "window-add", // @3
      "window-pane-changed", // @3 %3
      "layout-change", // @3 -
      "window-renamed", // @3 zsh
      "window-close", // @3
    ]);
  });

  it("window-add has correct windowId", () => {
    const { messages } = collect(fixtureContent("window-lifecycle.txt"));
    const adds = ofType(messages, "window-add");
    expect(adds.map((m) => m.windowId)).toEqual([1, 2, 3]);
  });

  it("window-close has correct windowId", () => {
    const { messages } = collect(fixtureContent("window-lifecycle.txt"));
    const closes = ofType(messages, "window-close");
    expect(closes.map((m) => m.windowId)).toEqual([2, 3]);
  });

  it("window-renamed carries name", () => {
    const { messages } = collect(fixtureContent("window-lifecycle.txt"));
    const renames = ofType(messages, "window-renamed");
    expect(renames[0]).toMatchObject({ windowId: 1, name: "bash" });
    expect(renames[1]).toMatchObject({ windowId: 2, name: "vim" });
    expect(renames[2]).toMatchObject({ windowId: 3, name: "zsh" });
  });
});

// ---------------------------------------------------------------------------
// Fixture: subscription-changed.txt
// ---------------------------------------------------------------------------

describe("fixture: subscription-changed.txt", () => {
  it("emits 6 subscription-changed messages", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages.every((m) => m.type === "subscription-changed")).toBe(true);
    expect(messages).toHaveLength(6);
  });

  it("first entry: full IDs, pane-value", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages[0]).toMatchObject({
      type: "subscription-changed",
      name: "my-sub",
      sessionId: 1,
      windowId: 1,
      windowIndex: 0,
      paneId: 1,
      value: "pane-value",
    });
  });

  it("uses null for a window report without a pane", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages[1]).toMatchObject({
      name: "window-sub",
      sessionId: 1,
      windowId: 1,
      windowIndex: 0,
      paneId: null,
      value: "window-title",
    });
  });

  it("uses null for window and pane fields in a session report", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages[2]).toMatchObject({
      name: "session-sub",
      sessionId: 1,
      windowId: null,
      windowIndex: null,
      paneId: null,
      value: "session-name",
    });
  });

  it("uses null for every subject field in a global report", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages[3]).toMatchObject({
      name: "global-sub",
      sessionId: null,
      windowId: null,
      windowIndex: null,
      paneId: null,
      value: "global-value",
    });
  });

  it("fifth entry: value with spaces", () => {
    const { messages } = collect(fixtureContent("subscription-changed.txt"));
    expect(messages[4]).toMatchObject({
      name: "multi-sub",
      sessionId: 2,
      windowId: 3,
      windowIndex: 1,
      paneId: 5,
      value: "complex value with spaces",
    });
  });
});

// ---------------------------------------------------------------------------
// Fixture: client-events.txt
// ---------------------------------------------------------------------------

describe("fixture: client-events.txt", () => {
  it("emits client-session-changed and client-detached messages", () => {
    const { messages } = collect(fixtureContent("client-events.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "client-session-changed",
      "client-session-changed",
      "client-session-changed",
      "client-detached",
      "client-session-changed",
      "client-detached",
    ]);
  });

  it("first client-session-changed: clientName, sessionId, name", () => {
    const { messages } = collect(fixtureContent("client-events.txt"));
    expect(messages[0]).toMatchObject({
      type: "client-session-changed",
      clientName: "/dev/pts/0",
      sessionId: 1,
      name: "main",
    });
  });

  it("client-detached: clientName", () => {
    const { messages } = collect(fixtureContent("client-events.txt"));
    const detached = ofType(messages, "client-detached");
    expect(detached[0].clientName).toBe("/dev/pts/1");
    expect(detached[1].clientName).toBe("/dev/pts/0");
  });
});

// ---------------------------------------------------------------------------
// Fixture: layout-change.txt
// ---------------------------------------------------------------------------

describe("fixture: layout-change.txt", () => {
  it("emits layout-change and window-pane-changed messages", () => {
    const { messages } = collect(fixtureContent("layout-change.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "layout-change",
      "window-pane-changed",
      "layout-change",
      "window-pane-changed",
      "layout-change",
      "window-pane-changed",
      "layout-change",
      "layout-change",
      "layout-change",
    ]);
  });

  it("first layout-change: windowId=1, flags=*", () => {
    const { messages } = collect(fixtureContent("layout-change.txt"));
    expect(messages[0]).toMatchObject({
      type: "layout-change",
      windowId: 1,
      windowFlags: "*",
    });
  });

  it("layout-change @2 has windowId=2", () => {
    const { messages } = collect(fixtureContent("layout-change.txt"));
    const win2 = found(
      ofType(messages, "layout-change").find((m) => m.windowId === 2),
      "a matching layout-change message",
    );
    expect(win2.windowId).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Fixture: message-config-error.txt
// ---------------------------------------------------------------------------

describe("fixture: message-config-error.txt", () => {
  it("emits config-error, message, and pane-mode-changed messages", () => {
    const { messages } = collect(fixtureContent("message-config-error.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "config-error",
      "config-error",
      "message",
      "message",
      "message",
      "pane-mode-changed",
      "pane-mode-changed",
      "pane-mode-changed",
    ]);
  });

  it("config-error carries error string", () => {
    const { messages } = collect(fixtureContent("message-config-error.txt"));
    expect(messages[0]).toMatchObject({
      type: "config-error",
      error: "Unknown option: foo",
    });
    expect(messages[1]).toMatchObject({
      type: "config-error",
      error: "Invalid value for option bar: baz",
    });
  });

  it("message carries message string", () => {
    const { messages } = collect(fixtureContent("message-config-error.txt"));
    expect(messages[2]).toMatchObject({
      type: "message",
      message: "Window @1 created",
    });
  });

  it("pane-mode-changed carries paneId", () => {
    const { messages } = collect(fixtureContent("message-config-error.txt"));
    const modes = ofType(messages, "pane-mode-changed");
    expect(modes[0].paneId).toBe(1);
    expect(modes[1].paneId).toBe(2);
    expect(modes[2].paneId).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Fixture: multiple-notifications.txt
// ---------------------------------------------------------------------------

describe("fixture: multiple-notifications.txt", () => {
  it("% lines inside response blocks are routed to onOutputLine (SPEC §4)", () => {
    // SPEC_MANIFEST §4: a notification will never occur inside a response
    // block. The fixture interleaves %-prefixed lines that LOOK like
    // notifications (%window-renamed, %window-pane-changed, %session-changed)
    // between %begin and %end. Per the spec invariant the parser must treat
    // those as command output, not notifications.
    const { messages, outputLines } = collect(
      fixtureContent("multiple-notifications.txt"),
    );

    const outputTypes = messages.map((m) => m.type);
    expect(outputTypes).toContain("begin");
    expect(outputTypes).toContain("end");

    // The %-prefixed in-block lines surface verbatim as output lines.
    const captured = outputLines.map((ol) => ol.line);
    expect(captured).toContain("%window-renamed @1 zsh");
    expect(captured).toContain("%window-pane-changed @1 %1");
    expect(captured).toContain("%session-changed $1 main");
  });

  it("output lines have correct commandNumbers", () => {
    const { outputLines } = collect(
      fixtureContent("multiple-notifications.txt"),
    );
    // All output lines should have the commandNumber of the enclosing begin
    for (const ol of outputLines) {
      expect(typeof ol.commandNumber).toBe("number");
      expect(ol.commandNumber).toBeGreaterThanOrEqual(0);
    }
  });

  it("%-prefixed lines inside response block are NOT emitted as notifications", () => {
    // Regression: prior parser dispatched %-prefixed lines through the
    // notification table even inside response blocks, which silently dropped
    // unknown types and falsely synthesized known ones. Per SPEC §4 these
    // lines are command output and must not appear in the messages stream.
    const { messages } = collect(fixtureContent("multiple-notifications.txt"));
    expect(messages.find((m) => m.type === "window-renamed")).toBeUndefined();
    expect(
      messages.find((m) => m.type === "window-pane-changed"),
    ).toBeUndefined();
    // session-changed appears once OUTSIDE any block in the fixture? — no,
    // both occurrences are in-block in this fixture. The outside %window-add
    // and %layout-change should still arrive as notifications.
    expect(messages.find((m) => m.type === "session-changed")).toBeUndefined();
  });

  it("window-add and layout-change outside response block ARE notifications", () => {
    const { messages } = collect(fixtureContent("multiple-notifications.txt"));
    expect(messages.find((m) => m.type === "window-add")).toBeDefined();
    expect(messages.find((m) => m.type === "layout-change")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Fixture: paste-buffer.txt
// ---------------------------------------------------------------------------

describe("fixture: paste-buffer.txt", () => {
  it("emits paste-buffer-changed and paste-buffer-deleted messages", () => {
    const { messages } = collect(fixtureContent("paste-buffer.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "paste-buffer-changed",
      "paste-buffer-changed",
      "paste-buffer-changed",
      "paste-buffer-deleted",
      "paste-buffer-changed",
      "paste-buffer-deleted",
      "paste-buffer-deleted",
    ]);
  });

  it("first changed: name=buffer0", () => {
    const { messages } = collect(fixtureContent("paste-buffer.txt"));
    expect(messages[0]).toMatchObject({
      type: "paste-buffer-changed",
      name: "buffer0",
    });
  });

  it("deleted messages have correct names", () => {
    const { messages } = collect(fixtureContent("paste-buffer.txt"));
    const deleted = ofType(messages, "paste-buffer-deleted");
    expect(deleted[0].name).toBe("buffer0");
    expect(deleted[1].name).toBe("buffer1");
    expect(deleted[2].name).toBe("default");
  });

  it("keeps the full paste buffer name", () => {
    const { messages } = collect(
      "%paste-buffer-changed my draft 2\r\n%paste-buffer-deleted my draft 2\r\n",
    );
    expect(messages).toEqual([
      { type: "paste-buffer-changed", name: "my draft 2" },
      { type: "paste-buffer-deleted", name: "my draft 2" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Fixture: session-events.txt
// ---------------------------------------------------------------------------

describe("fixture: session-events.txt", () => {
  it("emits correct types in order", () => {
    const { messages } = collect(fixtureContent("session-events.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "session-changed",
      "sessions-changed",
      "session-window-changed",
      "session-renamed",
      "sessions-changed",
      "session-changed",
      "sessions-changed",
      "session-window-changed",
      "session-changed",
      "sessions-changed",
      "session-window-changed",
      "session-window-changed",
    ]);
  });

  it("session-renamed: sessionId=1, name=work", () => {
    const { messages } = collect(fixtureContent("session-events.txt"));
    const renamed = ofType(messages, "session-renamed")[0];
    expect(renamed).toMatchObject({ sessionId: 1, name: "work" });
  });

  it("session-window-changed: multiple sessions and windows", () => {
    const { messages } = collect(fixtureContent("session-events.txt"));
    const swc = ofType(messages, "session-window-changed");
    expect(swc[0]).toMatchObject({ sessionId: 1, windowId: 1 });
    expect(swc[1]).toMatchObject({ sessionId: 1, windowId: 2 });
    expect(swc[2]).toMatchObject({ sessionId: 2, windowId: 3 });
    expect(swc[3]).toMatchObject({ sessionId: 1, windowId: 1 });
  });
});

// ---------------------------------------------------------------------------
// Fixture: unlinked-windows.txt
// ---------------------------------------------------------------------------

describe("fixture: unlinked-windows.txt", () => {
  it("emits unlinked-window-add, unlinked-window-renamed, unlinked-window-close", () => {
    const { messages } = collect(fixtureContent("unlinked-windows.txt"));
    const types = messages.map((m) => m.type);
    expect(types).toEqual([
      "unlinked-window-add",
      "unlinked-window-renamed",
      "unlinked-window-add",
      "unlinked-window-renamed",
      "unlinked-window-close",
      "unlinked-window-close",
      "unlinked-window-add",
      "unlinked-window-renamed",
    ]);
  });

  it("unlinked-window-renamed carries name", () => {
    const { messages } = collect(fixtureContent("unlinked-windows.txt"));
    const renames = ofType(messages, "unlinked-window-renamed");
    expect(renames[0]).toMatchObject({ windowId: 5, name: "scratch" });
    expect(renames[1]).toMatchObject({ windowId: 6, name: "logs" });
    expect(renames[2]).toMatchObject({ windowId: 7, name: "background-task" });
  });

  it("unlinked-window-close has correct windowIds", () => {
    const { messages } = collect(fixtureContent("unlinked-windows.txt"));
    const closes = ofType(messages, "unlinked-window-close");
    expect(closes[0].windowId).toBe(5);
    expect(closes[1].windowId).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Chunked feeding test
// ---------------------------------------------------------------------------

describe("chunked feeding (one byte at a time)", () => {
  it("startup.txt produces same messages as full feed", () => {
    const content = fixtureContent("startup.txt");
    const messages: TmuxMessage[] = [];
    const parser = new TmuxParser((msg) => messages.push(msg), unexpected);
    for (const char of content) {
      parser.feed(char);
    }
    expect(messages[0]).toMatchObject({ type: "begin", commandNumber: 0 });
    expect(messages[1]).toMatchObject({ type: "end", commandNumber: 0 });
    expect(messages[2]).toMatchObject({
      type: "session-changed",
      sessionId: 1,
    });
    expect(messages).toHaveLength(8);
  });
});

describe("callback failures during feed", () => {
  function feedError(parser: TmuxParser, chunk: string): unknown {
    try {
      parser.feed(chunk);
    } catch (error) {
      return error;
    }
    throw new Error("expected feed to report a callback failure");
  }

  it("finishes the output and later messages before rethrowing, retaining the partial tail", () => {
    const seen: string[] = [];
    const failure = new Error("output listener");
    const parser = new TmuxParser((msg) => seen.push(msg.type), unexpected);
    parser.onOutputLine = (_, line) => {
      seen.push(line);
      if (line === "%end 1 9 1") throw failure;
    };
    parser.feed("%begin 1 2 1\n%end 1 9 1\nrow\n");
    const error = feedError(parser, "%end 1 2 1\n%window-add @1\n%session");
    expect(error).toBe(failure);
    expect(seen).toEqual(["begin", "%end 1 9 1", "row", "end", "window-add"]);
    seen.length = 0;
    parser.feed("s-changed\n");
    expect(seen).toEqual(["sessions-changed"]);
  });

  it("replays notifications and opens the next block despite multiple failures", () => {
    const seen: string[] = [];
    const report = new Error("protocol listener");
    const event = new Error("window listener");
    const parser = new TmuxParser(
      (msg) => {
        seen.push(msg.type);
        if (msg.type === "window-add") throw event;
      },
      (error) => {
        seen.push(error.kind);
        throw report;
      },
    );
    parser.feed(
      "%begin 1 2 1\n%end 1 9 1\n%window-add @3\n%sessions-changed\n",
    );
    const error = feedError(parser, "%begin 2 3 1\n%end 2 3 1\n");
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([report, event]);
    expect(seen).toEqual([
      "begin",
      "terminator",
      "window-add",
      "sessions-changed",
      "begin",
      "end",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Malformed input / fuzz tests
// ---------------------------------------------------------------------------

// 6sp.xih: a number field used to be read with parseInt, so `%x5` became
// NaN and `%12abc` became 12 in a message typed `number`. Every unreadable
// line of a known type now yields no message and one report.
describe("malformed input: a known-type line the parser cannot read", () => {
  it.each([
    { where: "directly", prefix: "", prior: [] },
    {
      where: "during replay",
      prefix: "%begin 1 2 1\n%end 1 9 1\n",
      prior: ["begin", "%end 1 9 1"],
    },
  ])(
    "an unreadable %begin seen $where stops delivery across feeds until reset",
    ({ prefix, prior }) => {
      const seen: string[] = [];
      const parser = new TmuxParser(
        (msg) => seen.push(msg.type),
        (error) => seen.push(error.line),
      );
      parser.onOutputLine = (_, line) => seen.push(line);
      parser.onUnguardedLine = (line) => seen.push(line);
      parser.feed(
        prefix + "%begin bad\n%window-add @3\n%begin 2 3 1\nrow\n%end 2 3 1\n",
      );
      parser.feed("%sessions-changed\n");
      expect(seen).toEqual([...prior, "%begin bad"]);
      parser.reset();
      parser.feed("%window-close @4\n");
      expect(seen.at(-1)).toBe("window-close");
    },
  );

  const layout = "b25d,80x24,0,0,1";
  it.each([
    // too few fields
    ["%output %1nospace", "line"],
    ["%extended-output %1 100 value-no-colon", "line"],
    ["%layout-change @1 4b5a", "line"],
    ["%begin 1699900000 0", "begin"],
    // pane / window / session ids
    ["%output %x5 data", "line"],
    ["%output %12abc data", "line"],
    ["%output %4294967296 data", "line"],
    ["%output 5 data", "line"],
    ["%pause %", "line"],
    ["%window-add @NaN", "line"],
    ["%window-close @1.5", "line"],
    ["%window-add @4294967296", "line"],
    ["%window-pane-changed @1 %-2", "line"],
    [`%layout-change @z ${layout} ${layout} *`, "line"],
    ["%session-changed $abc main", "line"],
    ["%session-renamed $4294967296 main", "line"],
    ["%session-window-changed $1 @", "line"],
    ["%client-session-changed /dev/ttys001 $1e3 main", "line"],
    // optional ids and the optional window index
    ["%subscription-changed s $x @1 0 %1 : v", "line"],
    ["%subscription-changed s $1 @1 one %1 : v", "line"],
    ["%subscription-changed s $1 @1 0 %+1 : v", "line"],
    ["%subscription-changed s $4294967296 - - - : v", "line"],
    ["%subscription-changed s $1 @4294967296 0 - : v", "line"],
    ["%subscription-changed s $1 @1 0 %4294967296 : v", "line"],
    // guard fields and %extended-output's age
    ["%begin 1699900000 NaN 1", "begin"],
    ["%begin 1699900000 7 one", "begin"],
    ["%end 16999x 7 1", "line"],
    ["%error 1699900000 7 99999999999999999999", "line"],
    ["%extended-output %1 old : data", "line"],
  ] as const)("%s reports kind %s and emits no message", (line, kind) => {
    const { messages, outputLines, protocolErrors } = collect(`${line}\n`);
    expect(messages).toEqual([]);
    expect(outputLines).toEqual([]);
    expect(protocolErrors).toEqual([{ type: "protocol-error", kind, line }]);
  });

  it("keeps zero and the largest resource ID alongside an absent field", () => {
    const { messages, protocolErrors } = collect(
      "%subscription-changed label $0 @4294967295 0 - : v\n",
    );
    expect(protocolErrors).toEqual([]);
    expect(messages).toEqual([
      {
        type: "subscription-changed",
        name: "label",
        sessionId: 0,
        windowId: 4294967295,
        windowIndex: 0,
        paneId: null,
        value: "v",
      },
    ]);
  });
});

describe("malformed guard terminator mid-block (tmux-lifecycle-zng.4)", () => {
  it("truncated %end force-closes the block instead of wedging it", () => {
    // Before the fix: parseGuard returns null for "%end 1699900000 7" (only 2
    // of the required 3 fields), and the old `msg === null` branch just
    // skipped the line — leaving activeCommandNumber set forever. Every line
    // for the rest of the connection, including this %window-add, would then
    // misroute as output for command 7.
    const input =
      "%begin 1699900000 7 0\n" +
      "%end 1699900000 7\n" + // malformed: flags field truncated
      "%window-add @9\n";
    const { messages, outputLines, protocolErrors } = collect(input);

    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 7,
        line: "%end 1699900000 7",
      },
    ]);
    // The block is closed — no output line captured for the malformed
    // terminator or for anything after it.
    expect(outputLines).toHaveLength(0);
    // Line-routing mode resumed: the following notification is a real event.
    expect(messages).toContainEqual({ type: "window-add", windowId: 9 });
  });

  it("truncated %error force-closes the block the same way as %end", () => {
    const input =
      "%begin 1699900000 3 0\n" +
      "%error 1699900000\n" + // malformed: only 1 of 3 required fields
      "%sessions-changed\n";
    const { messages, outputLines, protocolErrors } = collect(input);

    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 3,
        line: "%error 1699900000",
      },
    ]);
    expect(outputLines).toHaveLength(0);
    expect(messages).toContainEqual({ type: "sessions-changed" });
  });

  it("a malformed %end outside any block closes nothing: it is reported as a line", () => {
    // No block was open, so there is nothing to force-close and no command
    // number to report.
    const { messages, protocolErrors } = collect("%end 1699900000 0\n");
    expect(messages).toHaveLength(0);
    expect(protocolErrors).toEqual([
      { type: "protocol-error", kind: "line", line: "%end 1699900000 0" },
    ]);
  });

  it("a terminator whose number is unreadable still closes its block", () => {
    const { messages, outputLines, protocolErrors } = collect(
      "%begin 1699900000 4 1\n" +
        "%end 1699900000 four 1\n" +
        "%window-add @2\n",
    );
    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 4,
        line: "%end 1699900000 four 1",
      },
    ]);
    expect(outputLines).toEqual([]);
    expect(messages.map((m) => m.type)).toEqual(["begin", "window-add"]);
  });

  it("preserves block purity: no notification is observed while the block was still open", () => {
    // The comment left on tmux-lifecycle-zng.3 asks that recovery not let a
    // notification interleave inside what was still an open block. The
    // malformed terminator itself is the only thing "inside" the block here
    // (block-purity routing already excluded it from output before the parse
    // attempt) — assert it surfaces as a protocol-error, never as some other
    // notification type, and that ordering is exactly [begin, protocol-error,
    // window-add], not [begin, window-add, protocol-error] or interleaved.
    const input =
      "%begin 1699900000 2 0\n" + "%end 1699900000 2\n" + "%window-add @4\n";
    const seenTypes: string[] = [];
    const parser = new TmuxParser(
      (msg) => seenTypes.push(msg.type),
      (error) =>
        seenTypes.push(
          `protocol-error:${error.kind === "terminator" ? error.commandNumber : error.kind}`,
        ),
    );
    parser.feed(input);
    expect(seenTypes).toEqual(["begin", "protocol-error:2", "window-add"]);
  });
});

describe("unguarded lines", () => {
  it("reports unrecognized lines outside blocks and preserves them as raw rows inside blocks", () => {
    const unguarded: string[] = [];
    const output: string[] = [];
    const types: string[] = [];
    const parser = new TmuxParser((msg) => types.push(msg.type), unexpected);
    parser.onUnguardedLine = (line) => unguarded.push(line);
    parser.onOutputLine = (_commandNumber, row) => output.push(row);
    parser.feed(
      "command attach-session: unknown flag -Z\r\n" +
        "%begin 1 7 0\n%future-notice inside\r\r\n%end 1 7 0\n" +
        "%future-notice outside\r\r\n%window-add @0\n",
    );
    expect(unguarded).toEqual([
      "command attach-session: unknown flag -Z",
      "%future-notice outside",
    ]);
    expect(output).toEqual(["%future-notice inside\r\r"]);
    expect(types).toEqual(["begin", "end", "window-add"]);
  });
});

// The first bytes of a real `tmux -CC` (3.8) stream.
describe("-CC DCS introducer", () => {
  it.each([
    { where: "the stream's first line", before: "" },
    {
      where: "a line after a PTY's login banner",
      before: "Last login: Fri\r\n",
    },
  ])("is dropped from $where, whose message is parsed", ({ before }) => {
    const messages: TmuxMessage[] = [];
    const parser = new TmuxParser((msg) => messages.push(msg), unexpected);
    parser.feed(
      before + "\x1bP1000p%begin 1794601662 315 0\r\n%end 1794601662 315 0\r\n",
    );
    expect(messages.map((msg) => msg.type)).toEqual(["begin", "end"]);
  });

  it("is a block's own output when it opens a line inside one", () => {
    const output: string[] = [];
    const parser = new TmuxParser(() => {}, unexpected);
    parser.onOutputLine = (_commandNumber, line) => output.push(line);
    parser.feed("%begin 1 7 1\n\x1bP1000p%end 1 7 1\n%end 1 7 1\n");
    expect(output).toEqual(["\x1bP1000p%end 1 7 1"]);
  });
});

describe("very long line", () => {
  it("does not crash", () => {
    const longLine = "%unknown-type " + "x".repeat(50000) + "\n";
    expect(() => collect(longLine)).not.toThrow();
  });

  it("very long valid output line does not crash", () => {
    const longData = "a".repeat(50000);
    const line = `%output %1 ${longData}\n`;
    const { messages } = collect(line);
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe("output");
  });
});

describe("inside-block routing (SPEC §4 invariant)", () => {
  it("delivers the original guards and raw rows to onBlock even when a listener edits %begin", () => {
    const blocks: ReplyBlock[] = [];
    const messages: string[] = [];
    const parser = new TmuxParser(
      (msg) => {
        messages.push(msg.type);
        if (msg.type === "begin") Object.assign(msg, { commandNumber: 99 });
      },
      unexpected,
      (block) => blocks.push(block),
    );
    parser.feed("%begin 1 2 1\n%end 1 9 1\r\n%exit fake\r\n");
    expect(messages).toEqual(["begin"]);
    expect(blocks).toEqual([]);
    parser.feed("%error 1 2 1\r\n%begin 2 3 1\nrow\r\n%end 2 3\r\n");
    expect(messages).toEqual(["begin", "begin"]);
    expect(blocks).toEqual([
      {
        begin: { type: "begin", timestamp: 1, commandNumber: 2, flags: 1 },
        output: ["%end 1 9 1\r", "%exit fake\r"],
        terminator: { type: "error", timestamp: 1, commandNumber: 2, flags: 1 },
      },
      {
        begin: { type: "begin", timestamp: 2, commandNumber: 3, flags: 1 },
        output: ["row\r"],
        terminator: {
          type: "protocol-error",
          kind: "terminator",
          commandNumber: 3,
          line: "%end 2 3\r",
        },
      },
    ]);
  });

  it("keeps guard-like output in exec and never delivers its fake notifications", async () => {
    const rows = [
      "%error words",
      "a real output line",
      "%exit fake",
      "%output %0 fabricated",
      "%end",
      "%error",
      "%end 12345 678 1",
      "%window-add @9",
      "%begin 12345 679 0",
      "%end 12345 679 0",
    ];
    const server = new MockTmuxServer({
      respond: (command) => ({
        kind: "ok",
        output: command === "capture-pane -p" ? rows : ["next"],
      }),
    });
    const client = new TmuxClient(server);
    server.start();
    const events: unknown[] = [];
    const unsubscribe = subscribe(client, "exit", (message) =>
      events.push(message),
    );
    subscribe(client, "output", (message) => events.push(message));
    subscribe(client, "window-add", (message) => events.push(message));
    client.on("protocol-error", (message) => events.push(message));
    const replies = Promise.all([
      exec(client, "capture-pane -p"),
      exec(client, "list-panes"),
    ]);
    unsubscribe();
    server.close();
    await expect(replies).resolves.toEqual([rows, ["next"]]);
    expect(events).toEqual([]);
  });

  it("preserves raw mismatches across chunks until the matching guard", () => {
    const messages: TmuxMessage[] = [];
    const output: string[] = [];
    const parser = new TmuxParser(
      (message) => messages.push(message),
      unexpected,
    );
    parser.onOutputLine = (_command, line) => output.push(line);
    const lines = [
      "%end not a guard",
      "%error 10 7 1",
      "%exit fake",
      "%end 11 8 1",
      "%output %0 fabricated",
      "%error 11 7 0\r",
      "%begin words",
      "%end 11 7 1 extra",
      "%end 1 2 0",
      "%error 9 7 1",
    ];
    parser.feed("%begin 11 7 1\n");
    for (const line of lines) parser.feed(line + "\n");
    parser.feed("%error 11 7 1\r\n%window-add @9\n");
    expect(output).toEqual(lines);
    expect(messages.map((m) => m.type)).toEqual([
      "begin",
      "error",
      "window-add",
    ]);
  });

  it.each(["together", "split"])(
    "preserves the capture fixture's guard-shaped rows when replies arrive %s",
    (arrival) => {
      const messages: TmuxMessage[] = [];
      const blocks: ReplyBlock[] = [];
      const outputLines: { commandNumber: number; line: string }[] = [];
      const parser = new TmuxParser(
        (message) => messages.push(message),
        unexpected,
        (block) => blocks.push(block),
      );
      parser.onOutputLine = (commandNumber, line) =>
        outputLines.push({ commandNumber, line });
      // These guard-shaped capture rows occur in capture-framing.test.ts.
      const rows = [
        "before guards",
        "%end",
        "%error words",
        "%end 12345 678 1",
        "%window-add @9",
        "%begin 12345 679 0",
        "%output %0 fabricated\r",
        "%exit fabricated",
        "%end 12345 679 0",
        "after guards\r",
      ];
      const opening = "%begin 17 25 1\n";
      const body = rows.join("\n") + "\n";
      const closing = "%end 17 25 1\n";
      const next = "%window-add @10\n%begin 17 26 1\nnext\n%end 17 26 1\n";
      if (arrival === "split") {
        parser.feed(opening + body.slice(0, -1));
        expect(messages.map((message) => message.type)).toEqual(["begin"]);
        expect(blocks).toEqual([]);
        expect(outputLines[0]).toEqual({
          commandNumber: 25,
          line: "before guards",
        });
        parser.feed(body.slice(-1) + closing + next);
      } else {
        parser.feed(opening + body + closing + next);
      }

      expect(messages).toEqual([
        { type: "begin", timestamp: 17, commandNumber: 25, flags: 1 },
        { type: "window-add", windowId: 10 },
        { type: "begin", timestamp: 17, commandNumber: 26, flags: 1 },
      ]);
      expect(blocks).toEqual([
        {
          begin: messages[0],
          output: rows,
          terminator: {
            type: "end",
            timestamp: 17,
            commandNumber: 25,
            flags: 1,
          },
        },
        {
          begin: messages[2],
          output: ["next"],
          terminator: {
            type: "end",
            timestamp: 17,
            commandNumber: 26,
            flags: 1,
          },
        },
      ]);
      expect(outputLines).toEqual([
        ...rows.map((line) => ({ commandNumber: 25, line })),
        { commandNumber: 26, line: "next" },
      ]);
    },
  );

  it("replays intervening notifications in order once the new block closes", () => {
    const steps: (TmuxMessage | ReplyBlock)[] = [];
    const parser = new TmuxParser(
      (message) => steps.push(message),
      unexpected,
      (block) => steps.push(block),
    );
    const first = { type: "begin", timestamp: 7, commandNumber: 1, flags: 1 };
    const second = { type: "begin", timestamp: 8, commandNumber: 2, flags: 1 };
    parser.feed(
      "%begin 7 1 1\nrow\n%end 7 99 1\n%window-add @9\r\n" +
        "%begin 8 2 1\n%sessions-changed\r\n",
    );
    expect(steps).toEqual([first]);

    parser.feed("%end 8 2 1\n%window-close @9\n");
    expect(steps).toEqual([
      first,
      {
        begin: first,
        output: ["row"],
        terminator: {
          type: "protocol-error",
          kind: "terminator",
          commandNumber: 1,
          line: "%end 7 99 1",
        },
      },
      { type: "window-add", windowId: 9 },
      second,
      {
        begin: second,
        output: ["%sessions-changed\r"],
        terminator: { type: "end", timestamp: 8, commandNumber: 2, flags: 1 },
      },
      { type: "window-close", windowId: 9 },
    ]);
  });

  it.each([
    {
      scenario: "both terminators lack their fields",
      capture: [],
      markerClose: "%error",
    },
    {
      scenario: "a damaged marker terminator identifies both openings",
      capture: [],
      markerClose: "%error 0 damaged 1",
    },
    {
      scenario: "the marker terminator names the original command",
      capture: [],
      markerClose: "%error 0 2 1",
    },
    {
      scenario: "the shortened marker terminator names the original command",
      capture: [],
      markerClose: "%error 0 2",
    },
    {
      scenario: "the command has no terminator",
      capture: ["row"],
      commandClose: "",
      diagnostic: "%begin 0 3 1",
      markerClose: "%error 0 3 1",
    },
    {
      scenario: "a fake candidate precedes the command's damaged terminator",
      capture: [
        "%end 12345 678 1",
        "%window-add @9",
        "%begin 12345 679 0",
        "%exit fake",
        "%end 12345 679 0",
      ],
      markerClose: "%error 0 3 1",
    },
  ])(
    "an active marker settles a damaged reply even when $scenario",
    async ({
      capture,
      markerClose,
      commandClose = "%end\n",
      diagnostic = "%end",
    }) => {
      const server = new MockTmuxServer({
        respond: (command) => ({
          kind: "ok",
          output: command === "capture-pane -p" ? capture : ["next"],
        }),
      });
      const onData = server.onData.bind(server);
      server.onData = (callback) =>
        onData((chunk) =>
          callback(
            chunk === "%end 0 2 1\n"
              ? commandClose
              : chunk === "%error 0 3 1\n"
                ? markerClose + "\n"
                : chunk,
          ),
        );
      const client = new TmuxClient(server);
      server.start();
      try {
        const diagnostics: ProtocolErrorMessage[] = [];
        client.on("protocol-error", (error) => diagnostics.push(error));
        const damaged = client.execute("capture-pane -p");
        const rejected =
          expect(damaged).rejects.toBeInstanceOf(TmuxProtocolError);
        expect(diagnostics.map(({ line }) => line)).toEqual([
          diagnostic,
          ...(markerClose === "%error 0 3 1" ? [] : [markerClose]),
        ]);
        await rejected;
        await expect(
          client.execute("display-message -p next"),
        ).resolves.toMatchObject({
          output: ["next"],
        });
      } finally {
        server.close();
      }
    },
  );

  it("keeps issued marker text in successful command output", async () => {
    let rows: string[] = [];
    const server = new MockTmuxServer({
      respond: () => ({ kind: "ok", output: rows }),
    });
    const send = server.send.bind(server);
    server.send = (line) => {
      const markerText = unknownCommandReply(sentinelOf(line));
      rows = line.startsWith("capture-pane")
        ? ["%begin 12345 679 1", markerText, "%end 12345 679 1"]
        : [markerText];
      return send(line);
    };
    const client = new TmuxClient(server);
    server.start();
    try {
      await expect(
        client.execute("display-message -p title"),
      ).resolves.toMatchObject({
        commandNumber: 2,
        output: rows,
      });
      await expect(client.execute("capture-pane -p")).resolves.toMatchObject({
        commandNumber: 4,
        output: rows,
      });
    } finally {
      server.close();
    }
  });

  it("replays a healthy block and its notification after a damaged reply by the issued marker", async () => {
    const healthyRows = ["%begin 12345 679 0", "%end 12345 679 0", "next"];
    const server = new MockTmuxServer({
      respond: (command) => ({
        kind: "ok",
        output: command === "capture-pane -p" ? ["damaged"] : healthyRows,
      }),
    });
    const onData = server.onData.bind(server);
    server.onData = (callback) =>
      onData((chunk) =>
        callback(chunk === "%end 0 2 1\n" ? "%end\n%window-add @9\n" : chunk),
      );
    const client = new TmuxClient(server);
    server.start();
    try {
      const steps: string[] = [];
      client.on("protocol-error", (error) => steps.push(error.line));
      client.on("window-add", ({ windowId }) =>
        steps.push(`window ${windowId}`),
      );
      client.on("end", ({ commandNumber }) =>
        steps.push(`end ${commandNumber}`),
      );
      await expect(
        client.execute("capture-pane -p ; display-message -p next"),
      ).rejects.toBeInstanceOf(TmuxProtocolError);
      expect(steps).toEqual(["%end", "window 9", "end 3"]);
      await expect(
        client.execute("display-message -p next"),
      ).resolves.toMatchObject({
        output: healthyRows,
      });
    } finally {
      server.close();
    }
  });

  it("keeps a hook's printed text inside its own flags-zero reply after startup", () => {
    const { messages, outputLines, protocolErrors } = collect(
      "%begin 0 1 0\n%end 0 1 0\n%begin 2 3 0\n%error words\n%exit fake\n%end 2 3 0\n",
    );
    expect(messages.map((m) => m.type)).toEqual([
      "begin",
      "end",
      "begin",
      "end",
    ]);
    expect(outputLines.map(({ line }) => line)).toEqual([
      "%error words",
      "%exit fake",
    ]);
    expect(protocolErrors).toEqual([]);
  });

  it("recovers a damaged numeric guard before the next complete block", () => {
    const { messages, outputLines, protocolErrors } = collect(
      "%begin 7 1 1\nrow\n%end 7 99 1\n%begin 8 2 1\n" +
        "%begin 12345 679 0\n%end 12345 679 0\nnext\n%end 8 2 1\n",
    );
    expect(outputLines).toEqual([
      { commandNumber: 1, line: "row" },
      { commandNumber: 2, line: "%begin 12345 679 0" },
      { commandNumber: 2, line: "%end 12345 679 0" },
      { commandNumber: 2, line: "next" },
    ]);
    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 1,
        line: "%end 7 99 1",
      },
    ]);
    expect(messages.map((m) => m.type)).toEqual(["begin", "begin", "end"]);
  });

  it("non-% lines inside response block go to onOutputLine", () => {
    const input =
      "%begin 1699900000 7 0\nsome output line\n%end 1699900000 7 0\n";
    const { messages, outputLines } = collect(input);
    expect(outputLines[0].line).toBe("some output line");
    expect(messages.find((m) => m.type === "begin")).toBeDefined();
    expect(messages.find((m) => m.type === "end")).toBeDefined();
  });

  it("%-prefixed lines inside response block route to onOutputLine, not the notification path", () => {
    // SPEC_MANIFEST §4: notifications never occur inside a response block,
    // so a %-prefixed line between %begin and %end is command output —
    // even if its name happens to match a known notification type.
    const input =
      "%begin 1699900000 8 0\n%sessions-changed\n%end 1699900000 8 0\n";
    const { messages, outputLines } = collect(input);
    expect(messages.map((m) => m.type)).not.toContain("sessions-changed");
    expect(outputLines.map((o) => o.line)).toContain("%sessions-changed");
  });

  it("bare %N pane-id lines from list-panes -F '#{pane_id}' arrive as output", () => {
    // Regression for the example workaround: list-panes -F '#{pane_id}'
    // emits lines like "%5" inside the response block. Pre-fix, the parser
    // tried to dispatch them as unknown notifications and silently dropped
    // them, forcing the example to prefix the format with "id=". Now the
    // bare ID survives the round-trip as an output line.
    const input = "%begin 1699900000 9 0\n%5\n%7\n%11\n%end 1699900000 9 0\n";
    const { outputLines } = collect(input);
    expect(outputLines.map((o) => o.line)).toEqual(["%5", "%7", "%11"]);
  });

  it("only %end and %error close the block; other %-lines remain output", () => {
    const input =
      "%begin 1699900000 1 0\n" +
      "%output %2 hello\n" + // looks like a notification, but it's output
      "%end 1699900000 1 0\n" +
      "%output %2 world\n"; // outside any block — real notification
    const { messages, outputLines } = collect(input);
    expect(outputLines.map((o) => o.line)).toEqual(["%output %2 hello"]);
    expect(messages.filter((m) => m.type === "output")).toHaveLength(1);
  });
});

describe("empty feed", () => {
  it("emits no messages and does not crash", () => {
    const { messages } = collect("");
    expect(messages).toHaveLength(0);
  });
});

describe("reset() clears state", () => {
  it("partial input then reset then valid input yields only valid messages", () => {
    const messages: TmuxMessage[] = [];
    const parser = new TmuxParser((msg) => messages.push(msg), unexpected);
    // Feed partial line (no newline yet, so nothing processed)
    parser.feed("%begin 1699900000 0 0");
    // reset clears the buffer
    parser.reset();
    // Feed valid complete input
    parser.feed("%sessions-changed\n");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: "sessions-changed" });
  });

  it("reset after partial response block closes the block", () => {
    const outputLines: { commandNumber: number; line: string }[] = [];
    const messages: TmuxMessage[] = [];
    const parser = new TmuxParser((msg) => messages.push(msg), unexpected);
    parser.onOutputLine = (commandNumber, line) =>
      outputLines.push({ commandNumber, line });
    // Enter a response block
    parser.feed("%begin 1699900000 42 0\n");
    expect(messages[0]).toMatchObject({ type: "begin", commandNumber: 42 });
    // Reset clears the active command number
    parser.reset();
    // Non-% line now — should be ignored (not in response block anymore)
    parser.feed("this line is outside\n");
    expect(outputLines).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Response block tracking: onOutputLine callback
// ---------------------------------------------------------------------------

describe("onOutputLine receives correct commandNumber and line", () => {
  it("multiple blocks with different commandNumbers", () => {
    const input =
      [
        "%begin 1699900000 10 0",
        "line one",
        "line two",
        "%end 1699900000 10 0",
        "%begin 1699900000 11 0",
        "line three",
        "%end 1699900000 11 0",
      ].join("\n") + "\n";

    const { outputLines } = collect(input);
    expect(outputLines).toHaveLength(3);
    expect(outputLines[0]).toEqual({ commandNumber: 10, line: "line one" });
    expect(outputLines[1]).toEqual({ commandNumber: 10, line: "line two" });
    expect(outputLines[2]).toEqual({ commandNumber: 11, line: "line three" });
  });
});

describe("lines outside response blocks without % are ignored", () => {
  it("stray plain lines produce no messages and no output lines", () => {
    const input = "stray line\n%sessions-changed\nanother stray\n";
    const { messages, outputLines } = collect(input);
    expect(outputLines).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe("sessions-changed");
  });
});

describe("trailing \\r scoping (tmux-parser-7zv.t1y)", () => {
  // SPEC.md §5.4: response-block output (e.g. capture-pane -p) is delivered
  // via control_write(), which carries no octal-escaping guarantee — unlike
  // %output/%extended-output (SPEC.md §10). A captured row may legitimately
  // end in a raw \r byte; feed() must preserve it rather than treating it as
  // CRLF-transport noise.
  it("a response-block output line ending in a real \\r keeps the \\r", () => {
    const input =
      "%begin 1699900000 1 0\r\ncaptured row\r\n%end 1699900000 1 0\r\n";
    const { outputLines } = collect(input);
    expect(outputLines).toHaveLength(1);
    expect(outputLines[0]).toEqual({
      commandNumber: 1,
      line: "captured row\r",
    });
  });

  it("notification lines outside any block still get CRLF-stripped", () => {
    const input = "%sessions-changed\r\n";
    const { messages } = collect(input);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({ type: "sessions-changed" });
  });

  it("the opening %begin guard outside any block still gets CRLF-stripped", () => {
    const input = "%begin 1699900000 2 0\r\n%end 1699900000 2 0\r\n";
    const { messages } = collect(input);
    expect(messages[0]).toMatchObject({
      type: "begin",
      commandNumber: 2,
      timestamp: 1699900000,
      flags: 0,
    });
  });

  it("a block terminator arriving over CRLF still closes the block correctly", () => {
    // The terminator itself is no longer \r-stripped by feed() (the block is
    // still open when it arrives), so this exercises parseGuard's parseInt
    // leniency on a trailing \r in the flags field instead.
    const input =
      "%begin 1699900000 3 0\r\nrow\r\n%end 1699900000 3 0\r\n%sessions-changed\r\n";
    const { messages, outputLines } = collect(input);
    // "row" itself arrived over the CRLF transport mid-block, so its trailing
    // \r is preserved too — it's indistinguishable from a real data byte,
    // which is exactly the point of this fix.
    expect(outputLines).toEqual([{ commandNumber: 3, line: "row\r" }]);
    expect(messages.find((m) => m.type === "end")).toMatchObject({
      type: "end",
      commandNumber: 3,
      timestamp: 1699900000,
      flags: 0,
    });
    // The block closed correctly, so the following notification is routed
    // as a real message, not swallowed as still-open-block output.
    expect(messages.find((m) => m.type === "sessions-changed")).toBeDefined();
  });

  it("a truncated, space-less %end\\r over CRLF still force-closes the block", () => {
    // Regression: a malformed terminator with no space at all (every field
    // lost, not just the flags field — e.g. "%end\r") has no argsStr, so
    // typeStr used to be line.slice(1) verbatim: "end\r". Since this line
    // arrives inside an open block, feed() no longer strips that \r, and
    // "end\r" !== "end" made isBlockTerminator false — the malformed-guard-
    // terminator recovery (onProtocolError) never fired, wedging the block
    // open forever and swallowing every line after it, including real
    // notifications, as output for a command that will never settle.
    const input = "%begin 1699900000 5 0\r\n%end\r\n%sessions-changed\r\n";
    const { messages, outputLines, protocolErrors } = collect(input);
    // `line` itself still carries the raw \r — only the internal `typeStr`
    // comparison is \r-tolerant; the surfaced error line is byte-faithful.
    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 5,
        line: "%end\r",
      },
    ]);
    expect(outputLines).toHaveLength(0);
    expect(messages.find((m) => m.type === "sessions-changed")).toBeDefined();
  });

  it("tolerates a doubled trailing \\r\\r on a truncated terminator too", () => {
    // A single stray strip (`endsWith("\r") ? slice(0, -1) : ...`) only
    // removes one \r, so "%end\r\r" would still fail `typeStr === "end"` and
    // wedge exactly like the single-\r case above. The fix strips the whole
    // trailing \r run, not just one.
    const input = "%begin 1699900000 6 0\r\n%end\r\r\n%sessions-changed\r\n";
    const { messages, outputLines, protocolErrors } = collect(input);
    expect(protocolErrors).toEqual([
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 6,
        line: "%end\r\r",
      },
    ]);
    expect(outputLines).toHaveLength(0);
    expect(messages.find((m) => m.type === "sessions-changed")).toBeDefined();
  });
});

describe("%layout-change pane geometry", () => {
  it("carries the parsed geometry of both layouts", () => {
    const { messages } = collect(
      "%layout-change @0 8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1} b25d,80x24,0,0,0 *Z\n",
    );
    expect(messages).toEqual([
      {
        type: "layout-change",
        windowId: 0,
        windowLayout: "8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1}",
        windowVisibleLayout: "b25d,80x24,0,0,0",
        windowFlags: "*Z",
        layout: {
          kind: "parsed",
          panes: [
            { paneId: 0, width: 40, height: 24, x: 0, y: 0 },
            { paneId: 1, width: 39, height: 24, x: 41, y: 0 },
          ],
        },
        visibleLayout: {
          kind: "parsed",
          panes: [{ paneId: 0, width: 80, height: 24, x: 0, y: 0 }],
        },
      },
    ]);
  });

  it("still delivers the message when a layout is malformed, with its failure arm", () => {
    const { messages } = collect(
      "%layout-change @3 ffff,80x24,0,0,0 b25d,80x24,0,0,0 *\n",
    );
    expect(messages).toMatchObject([
      {
        type: "layout-change",
        windowId: 3,
        windowLayout: "ffff,80x24,0,0,0",
        layout: { kind: "malformed" },
        visibleLayout: { kind: "parsed" },
      },
    ]);
  });
});

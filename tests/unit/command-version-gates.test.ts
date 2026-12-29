// tests/unit/command-version-gates.test.ts
//
// [LAW:verifiable-goals] The library supports tmux 3.2+, but some commands are
// newer: `requestReport` emits `refresh-client -r` (tmux 3.5), and
// `queryClipboard` emits `refresh-client -l`, which kills the control client on
// tmux 3.2. Each command probes the live tmux version over the control-mode
// connection and rejects with a typed precondition error below its floor,
// never sending the command. These tests pin that behavior with a fake
// connection, so the rejection is verified without owning an old tmux binary.

import { describe, it, expect } from "vitest";
import {
  requestReport,
  queryClipboard,
  queryTmuxVersion,
  checkTmuxVersion,
  getServerPid,
  getOwnClient,
  listPanes,
  listSessions,
  paneCwd,
  newEmptyWindow,
  respawnPane,
  WindowSetupError,
} from "../../src/commands/index.js";
import {
  PaneCwdUnavailableError,
  TmuxReplyFormatError,
  TmuxCommandError,
  UnrecognizedTmuxVersionError,
  UnsupportedTmuxVersionError,
} from "../../src/errors.js";
import type { TmuxConnection } from "../../src/client.js";
import {
  displayMessageOwnClient,
  displayMessagePaneCwd,
  displayMessageServerPid,
  displayMessageVersion,
  listSessionsCommand,
} from "../../src/protocol/encoder.js";
import type { CommandResponse } from "../../src/protocol/types.js";

// Minimal TmuxConnection fake: records every command string and answers the
// version probe with a configurable version line. Every other command resolves
// to `otherReply` (a successful empty reply by default). on/off/attachBytesSink
// are unused by the command free-functions and are inert here.
function fakeConnection(
  versionReply: string | string[],
  otherReply: string[] = [],
  { versionOk = true, otherOk = true } = {},
): {
  conn: TmuxConnection;
  sent: string[];
} {
  const sent: string[] = [];
  const respond = (output: string[], success: boolean): CommandResponse => ({
    commandNumber: sent.length,
    timestamp: 0,
    output,
    success,
  });
  const conn: TmuxConnection = {
    execute(command: string): Promise<CommandResponse> {
      sent.push(command);
      if (command.includes("#{version}")) {
        return Promise.resolve(
          respond(
            typeof versionReply === "string" ? [versionReply] : versionReply,
            versionOk,
          ),
        );
      }
      return Promise.resolve(respond(otherReply, otherOk));
    },
    on() {},
    off() {},
    attachBytesSink() {
      return () => {};
    },
    connectionState: { status: "ready" },
  };
  return { conn, sent };
}

describe("requestReport version gate", () => {
  it("rejects on tmux 3.4 with UnsupportedTmuxVersionError and never sends refresh-client -r", async () => {
    const { conn, sent } = fakeConnection("3.4");

    await expect(
      requestReport(conn, 1, "\x1b]10;?\x07"),
    ).rejects.toBeInstanceOf(UnsupportedTmuxVersionError);

    // The probe was sent; the report command was NOT.
    expect(sent.some((c) => c.includes("#{version}"))).toBe(true);
    expect(sent.some((c) => c.startsWith("refresh-client -r"))).toBe(false);
  });

  it("carries the required and actual versions on the error", async () => {
    const { conn } = fakeConnection("3.2");
    await requestReport(conn, 1, "report").catch((err: unknown) => {
      expect(err).toBeInstanceOf(UnsupportedTmuxVersionError);
      const e = err as UnsupportedTmuxVersionError;
      expect(e.required).toEqual({ major: 3, minor: 5 });
      expect(e.actual).toEqual({ major: 3, minor: 2 });
    });
  });

  it("proceeds to send refresh-client -r on tmux 3.5", async () => {
    const { conn, sent } = fakeConnection("3.5");

    await requestReport(conn, 7, "report-body");

    expect(sent.some((c) => c.startsWith("refresh-client -r '%7:"))).toBe(true);
  });

  it("accepts a version suffix (3.5a) — parse ignores trailing letters", async () => {
    const { conn, sent } = fakeConnection("3.5a");
    await requestReport(conn, 2, "r");
    expect(sent.some((c) => c.startsWith("refresh-client -r"))).toBe(true);
  });

  it("proceeds on a newer major (4.0) even though its minor is below 5", async () => {
    const { conn, sent } = fakeConnection("4.0");
    await requestReport(conn, 3, "r");
    expect(sent.some((c) => c.startsWith("refresh-client -r"))).toBe(true);
  });

  it("queryTmuxVersion rejects loudly when the reply carries no version", async () => {
    const { conn } = fakeConnection("no version here");
    await expect(queryTmuxVersion(conn)).rejects.toThrow(
      UnrecognizedTmuxVersionError,
    );
  });

  it("queryTmuxVersion refuses a progname prefix — #{version} is always bare", async () => {
    const { conn } = fakeConnection("tmux 3.5");
    await expect(queryTmuxVersion(conn)).rejects.toThrow(
      UnrecognizedTmuxVersionError,
    );
  });

  it.each([[[]], [["3.5", "3.4"]]])(
    "queryTmuxVersion treats a reply of %j as a reply-shape error, not a version",
    async (reply) => {
      const { conn } = fakeConnection(reply);
      await expect(queryTmuxVersion(conn)).rejects.toThrow(
        TmuxReplyFormatError,
      );
    },
  );

  it("refuses a vendor version tag (openbsd-7.4) with the raw reply and never sends the gated command", async () => {
    const { conn, sent } = fakeConnection("openbsd-7.4");
    const err: unknown = await requestReport(conn, 1, "r").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnrecognizedTmuxVersionError);
    expect((err as UnrecognizedTmuxVersionError).reported).toEqual([
      "openbsd-7.4",
    ]);
    expect(sent.some((c) => c.startsWith("refresh-client -r"))).toBe(false);
  });
});

describe("checkTmuxVersion", () => {
  const floor = { major: 3, minor: 4 };

  it("gives the live version when it meets the floor", async () => {
    const { conn } = fakeConnection("3.4a");
    await expect(checkTmuxVersion(conn, floor)).resolves.toEqual({
      kind: "meets",
      version: { major: 3, minor: 4 },
    });
  });

  it("gives the floor and the live version when it is short", async () => {
    const { conn } = fakeConnection("3.3a");
    await expect(checkTmuxVersion(conn, floor)).resolves.toEqual({
      kind: "short",
      required: floor,
      actual: { major: 3, minor: 3 },
    });
  });

  it("rejects a reply that holds no version", async () => {
    const { conn } = fakeConnection("openbsd-7.4");
    await expect(checkTmuxVersion(conn, floor)).rejects.toThrow(
      UnrecognizedTmuxVersionError,
    );
  });
});

describe("getServerPid", () => {
  it.each(["4000", "4000\r"])(
    "reads the server's pid from %j in one probe",
    async (line) => {
      const { conn, sent } = fakeConnection("3.8", [line]);
      await expect(getServerPid(conn)).resolves.toBe(4000);
      expect(sent).toEqual([displayMessageServerPid()]);
    },
  );

  it.each([[[]], [["40x"]], [["4000", "4001"]]])(
    "treats a reply of %j as a reply-shape error, not a pid",
    async (reply) => {
      const { conn } = fakeConnection("3.8", reply);
      const attempt = getServerPid(conn);
      await expect(attempt).rejects.toBeInstanceOf(TmuxReplyFormatError);
      await expect(attempt).rejects.toMatchObject({ output: reply });
    },
  );
});

describe("queryClipboard version gate", () => {
  it("rejects on tmux 3.2 with the 3.3 requirement and never sends refresh-client -l", async () => {
    const { conn, sent } = fakeConnection("3.2a");

    const err: unknown = await queryClipboard(conn).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnsupportedTmuxVersionError);
    expect((err as UnsupportedTmuxVersionError).required).toEqual({
      major: 3,
      minor: 3,
    });
    expect(sent.some((c) => c.startsWith("refresh-client -l"))).toBe(false);
  });

  it("proceeds to send refresh-client -l on tmux 3.3", async () => {
    const { conn, sent } = fakeConnection("3.3a");
    await queryClipboard(conn);
    expect(sent.some((c) => c.startsWith("refresh-client -l"))).toBe(true);
  });
});

describe("newEmptyWindow version gate", () => {
  it("rejects below tmux 3.8 with the 3.8 requirement and never sends new-window", async () => {
    const { conn, sent } = fakeConnection("3.7b", ["@3\t%7"]);

    const err: unknown = await newEmptyWindow(conn, { sessionId: 4 }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(UnsupportedTmuxVersionError);
    expect((err as UnsupportedTmuxVersionError).required).toEqual({
      major: 3,
      minor: 8,
    });
    expect(sent).toEqual([displayMessageVersion()]);
  });

  it("on tmux 3.8 opens a window with no process (-E) and returns its ids", async () => {
    const { conn, sent } = fakeConnection("3.8", ["@3\t%7\t"]);

    await expect(
      newEmptyWindow(conn, { sessionId: 4, select: true }),
    ).resolves.toEqual({ windowId: 3, paneId: 7 });
    expect(sent.slice(1)).toEqual([
      "new-window -t '$4:' -P -F '#{window_id}\t#{pane_id}\t' -E",
    ]);
  });

  it("reports possible creation when the empty window reply contains no receipt", async () => {
    const { conn, sent } = fakeConnection("3.8");
    const attempt = newEmptyWindow(conn, { sessionId: 4 });
    await expect(attempt).rejects.toBeInstanceOf(TmuxReplyFormatError);
    await expect(attempt).rejects.toMatchObject({
      command: "new-window",
      message: expect.stringContaining("no reliable creation IDs"),
    });
    expect(sent).toHaveLength(2);
  });

  it("reports the empty window address when extra rows invalidate its reply", async () => {
    const output = ["@3\t%7\t", "diagnostic"];
    const { conn, sent } = fakeConnection("3.8", output);
    const attempt = newEmptyWindow(conn, { sessionId: 4 });
    await expect(attempt).rejects.toBeInstanceOf(WindowSetupError);
    await expect(attempt).rejects.toMatchObject({
      created: { windowId: 3, paneId: 7 },
      cause: expect.objectContaining({
        name: "TmuxReplyFormatError",
        command: "new-window",
        output,
      }),
    });
    expect(sent).toHaveLength(2);
  });
});

describe("respawnPane version gate", () => {
  it("rejects below tmux 3.8 with the 3.8 requirement and never sends respawn-pane", async () => {
    const { conn, sent } = fakeConnection("3.7b");

    const err: unknown = await respawnPane(conn, 7, { command: "top" }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(UnsupportedTmuxVersionError);
    expect((err as UnsupportedTmuxVersionError).required).toEqual({
      major: 3,
      minor: 8,
    });
    expect(sent).toEqual([displayMessageVersion()]);
  });

  it("on tmux 3.8 sends respawn-pane", async () => {
    const { conn, sent } = fakeConnection("3.8");

    await respawnPane(conn, 7, { command: "top" });

    expect(sent.slice(1)).toEqual(["respawn-pane -t '%7' -- 'top'"]);
  });
});

describe("paneCwd version gate", () => {
  it("rejects below tmux 3.7 with the 3.7 requirement and never reads the path", async () => {
    const { conn, sent } = fakeConnection("3.6b", ["/srv"]);

    const err: unknown = await paneCwd(conn, 4).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnsupportedTmuxVersionError);
    expect((err as UnsupportedTmuxVersionError).required).toEqual({
      major: 3,
      minor: 7,
    });
    expect(sent.some((c) => c.includes("#{pane_current_path}"))).toBe(false);
  });

  it("reads the target pane's path once on tmux 3.7, decoded from latin1", async () => {
    // "/srv/café" as tmux sends it: UTF-8 bytes in a latin1 container.
    const { conn, sent } = fakeConnection("3.7", ["/srv/cafÃ©\t"]);

    await expect(paneCwd(conn, 4)).resolves.toBe("/srv/café");
    expect(sent.filter((c) => c.includes("#{pane_current_path}"))).toEqual([
      displayMessagePaneCwd(4),
    ]);
  });

  it("reads a path holding a tab, a newline and a backslash from its escaped form", async () => {
    const { conn } = fakeConnection("3.8", ["/srv/a\\tb\\nc\\\\d\t"]);
    await expect(paneCwd(conn, 4)).resolves.toBe("/srv/a\tb\nc\\d");
  });

  it("reads a path ending in a carriage return whole", async () => {
    const { conn } = fakeConnection("3.7\r", ["/srv\r\t\r"]);
    await expect(paneCwd(conn, 4)).resolves.toBe("/srv\r");
  });

  it("drops CRLF residue after the path's record", async () => {
    const { conn } = fakeConnection("3.7", ["/srv\t\r"]);
    await expect(paneCwd(conn, 4)).resolves.toBe("/srv");
  });

  it("rejects tmux's empty can't-read-cwd reply as PaneCwdUnavailableError", async () => {
    const { conn } = fakeConnection("3.7", ["\t"]);
    await expect(paneCwd(conn, 4)).rejects.toThrow(PaneCwdUnavailableError);
  });

  it.each([[[]], [["/a", "b"]]])(
    "treats a reply of %j as a reply-shape error, not a path",
    async (reply) => {
      const { conn } = fakeConnection("3.8", reply);
      await expect(paneCwd(conn, 1)).rejects.toThrow(TmuxReplyFormatError);
    },
  );
});

describe("typed tmux replies", () => {
  it.each(["", "\r"])(
    "reads a complete own-client name with reply suffix %j",
    async (suffix) => {
      const line = `4242\tattached,control-mode,UTF-8\t/dev/caf\xc3\xa9 path\\t\\n\\\\\r\t${suffix}`;
      const { conn } = fakeConnection("3.6", [line]);
      await expect(getOwnClient(conn)).resolves.toEqual({
        pid: 4242,
        flags: ["attached", "control-mode", "UTF-8"],
        name: "/dev/café path\t\n\\\r",
      });
    },
  );

  it.each([
    "4242\tattached\tclient-4242",
    "4242\tattached\tclient-4242\textra\t",
    "4x\tattached\tclient-4242\t",
    "4242\tattached\tclient-\xff\t",
  ])(
    "rejects an unreadable own-client record %j with its command",
    async (line) => {
      const { conn } = fakeConnection("3.6", [line]);
      await expect(getOwnClient(conn)).rejects.toMatchObject({
        name: "TmuxReplyFormatError",
        command: displayMessageOwnClient(),
      });
    },
  );

  it("returns an empty list and rejects a bad row instead of returning a partial list", async () => {
    const empty = fakeConnection("3.6");
    await expect(listSessions(empty.conn)).resolves.toEqual([]);

    const { conn } = fakeConnection("3.6", [
      "$0\tmain\t0\t0\t",
      "$4294967296\tother\t1\t0\t\r",
    ]);
    await expect(listSessions(conn)).rejects.toMatchObject({
      name: "TmuxReplyFormatError",
      command: listSessionsCommand(),
    });
  });

  it("retains zero IDs, empty text, and the title tmux rendered", async () => {
    const line = "$0\tmain\t@0\twin\t%0\t0\t/tmp\t12\t\t\t80\t24\ttitle\\t\t\r";
    const { conn } = fakeConnection("3.6", [line]);
    await expect(listPanes(conn)).resolves.toEqual([
      expect.objectContaining({
        sessionId: 0,
        windowId: 0,
        paneId: 0,
        startCommand: "",
        process: { state: "running", pid: 12, cwd: "/tmp", currentCommand: "" },
        title: "title\\t",
      }),
    ]);
  });

  it("reports invalid UTF-8 in a path as a format failure for the pane cwd command", async () => {
    const { conn } = fakeConnection("3.7", ["/srv/\xc3x\t"]);
    await expect(paneCwd(conn, 4)).rejects.toMatchObject({
      name: "TmuxReplyFormatError",
      command: displayMessagePaneCwd(4),
    });
  });

  it("preserves fulfilled refusals even when their output looks like data", async () => {
    const version = fakeConnection("3.7\r", [], { versionOk: false });
    await expect(queryTmuxVersion(version.conn)).rejects.toBeInstanceOf(
      TmuxCommandError,
    );

    const list = fakeConnection("3.7", [], { otherOk: false });
    await expect(listSessions(list.conn)).rejects.toBeInstanceOf(
      TmuxCommandError,
    );

    const path = fakeConnection("3.7", ["/srv/\xff\t\r"], { otherOk: false });
    const refusal = paneCwd(path.conn, 4);
    await expect(refusal).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(refusal).rejects.toMatchObject({
      response: { output: ["/srv/\xff\t\r"], success: false },
    });
  });
});

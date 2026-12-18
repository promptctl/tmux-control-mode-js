// tests/unit/commands-capture-pane.test.ts
// Unit coverage for capturePane's own pure logic — join, line count, and the
// latin1-container byte boundary — against a fake TmuxConnection. The
// tmux-side wire behavior (does `-J` really avoid the trailing-artifact line
// seed-builder.ts has to strip for the no-`-J` capture, does `-t %<id>`
// actually address the right pane) is adapter behavior, verified separately
// against a real tmux in tests/integration/client.test.ts's CMD-04.

import { describe, it, expect } from "vitest";
import type { TmuxConnection } from "../../src/client.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import { capturePane } from "../../src/commands/index.js";

function fakeConnection(
  rows: readonly string[],
  footer = "0\t",
): {
  client: TmuxConnection;
  lastCommand: () => string;
} {
  let lastCommand = "";
  const client: Pick<TmuxConnection, "execute"> = {
    execute: (command: string): Promise<CommandResponse> => {
      lastCommand = command;
      return Promise.resolve({
        commandNumber: 1,
        timestamp: Date.now(),
        output: [...rows, footer],
        success: true,
      });
    },
  };
  return { client: client as TmuxConnection, lastCommand: () => lastCommand };
}

describe("capturePane", () => {
  it("rejoins response.output with \\n and sets lineCount to the line count", async () => {
    const { client } = fakeConnection(["line one", "line two", "line three"]);
    const capture = await capturePane(client, 3);

    expect(new TextDecoder().decode(capture.bytes)).toBe(
      "line one\nline two\nline three",
    );
    expect(capture.lineCount).toBe(3);
  });

  it("requests styled joined history from the given pane", async () => {
    const { client, lastCommand } = fakeConnection([""]);
    await capturePane(client, 7);

    expect(lastCommand()).toContain("capture-pane -peJ -S - -t %7");
    expect(lastCommand()).toContain("capture-pane -peFTN -S - -t %7");
  });

  it("keeps ANSI and wrapped spaces while restoring logical CRLF boundaries", async () => {
    const { client } = fakeConnection(
      ["W \x1b[31m%s \r", "- caf\xc3\xa9\x1b[0m\r", "- \r", "W tail\r"],
      "1\t\r",
    );
    const capture = await capturePane(client, 1);

    expect(new TextDecoder().decode(capture.bytes)).toBe(
      "\x1b[31m%s café\x1b[0m\r\n\r\ntail\r",
    );
    expect(capture.lineCount).toBe(3);
  });

  it("counts a final blank hard row and omits an empty wrapped tail", async () => {
    const { client } = fakeConnection(["- %error", "- ", "W "], "1\t");
    const capture = await capturePane(client, 1);
    expect(new TextDecoder().decode(capture.bytes)).toBe("%error\n");
    expect(capture.lineCount).toBe(2);

    const blank = await capturePane(fakeConnection(["W "], "1\t").client, 1);
    expect(blank.bytes.length).toBe(0);
    expect(blank.lineCount).toBe(1);
  });

  it("is byte-faithful: every latin1 code unit round-trips through bytes unchanged", async () => {
    // One line carrying every byte value 0x00-0xFF as a latin1-container
    // code unit, exactly the shape `CommandResponse.output` lines take.
    let line = "";
    for (let b = 0; b <= 0xff; b++) line += String.fromCharCode(b);
    const { client } = fakeConnection([line]);

    const capture = await capturePane(client, 1);

    expect(capture.bytes.length).toBe(256);
    for (let b = 0; b <= 0xff; b++) {
      expect(capture.bytes[b]).toBe(b);
    }
    expect(capture.lineCount).toBe(1);
  });

  // [LAW:comments-carry-meaning] Documents the one case where lineCount is
  // NOT recoverable by decoding bytes and splitting on "\n": "".split("\n")
  // has length 1, but zero captured lines is lineCount 0. lineCount is the
  // authoritative count of logical rows; bytes is a derived join
  // of it, not an independent source — see PaneCapture's doc comment.
  it("lineCount is 0 for an empty capture, though the joined bytes decode to one empty line", async () => {
    const { client } = fakeConnection([]);
    const capture = await capturePane(client, 1);

    expect(capture.bytes.length).toBe(0);
    expect(capture.lineCount).toBe(0);
    expect(new TextDecoder().decode(capture.bytes).split("\n").length).toBe(1);
  });
});

import { expect, it, vi } from "vitest";
import { readPaneText } from "../../dist/pane-screen.js";
import type { PaneId } from "@promptctl/tmux-control-mode-js";
import { capturePaneScreen } from "@promptctl/tmux-control-mode-js/browser";
import {
  TmuxCommandError,
  TmuxReplyFormatError,
} from "@promptctl/tmux-control-mode-js/protocol";

function reply(...output: string[]) {
  return {
    async execute() {
      return { commandNumber: 1, timestamp: 0, success: true, output };
    },
  };
}

function screenReply(metadata: string, ...output: string[]) {
  return {
    execute: vi
      .fn(reply().execute)
      .mockImplementationOnce(reply(metadata).execute)
      .mockImplementationOnce(reply(...output).execute),
  };
}

it.each([
  { history: 1, available: 12, comparison: "#{e|>=:#{history_size},1}" },
  { history: 1, available: 1, comparison: "#{e|>=:#{history_size},1}" },
  { history: 2, available: 1, comparison: "#{==:#{history_size},1}" },
  { history: "all", available: 1, comparison: "#{==:#{history_size},1}" },
] as const)(
  "keeps blank rows and bytes with history $history and $available available",
  async ({ history, available, comparison }) => {
    const client = screenReply(
      `8\t2\t${available}\t`,
      "\xc3\xa9",
      "",
      "",
      "",
      "0\t",
    );
    const result = await capturePaneScreen(client, "%3", { history });
    expect(client.execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(
        `#{&&:#{==:#{pane_width}x#{pane_height},8x2},${comparison}}`,
      ),
    );
    expect(client.execute).toHaveBeenCalledTimes(2);
    expect(result.paneId).toBe("%3");
    expect(result.lines.map((row) => [...row])).toEqual([[0xc3, 0xa9], [], []]);
  },
);

it("keeps every row of a blank screen", async () => {
  expect(
    (await capturePaneScreen(screenReply("8\t2\t0\t", "", "", "0\t"), "%3"))
      .lines,
  ).toEqual([new Uint8Array(), new Uint8Array()]);
});

it("strips framing from each screen row without joining or trimming it", async () => {
  const capture = await capturePaneScreen(
    screenReply("8\t2\t12\t", "W %end \xc3\xa9 ", "- %error", "- ", "1\t"),
    "%3",
    { history: 1 },
  );
  expect(capture.geometry).toEqual({ cols: 8, rows: 2 });
  expect(capture.lines.map((row) => new TextDecoder().decode(row))).toEqual([
    "%end é ",
    "%error",
    "",
  ]);
});

it.each([false, true])(
  "preserves every row byte with framing %s",
  async (framed) => {
    // LF delimits protocol rows. All other bytes, including a final CR, belong
    // to the row even when the metadata and footer have structural CRs.
    const values = Array.from({ length: 256 }, (_, byte) => byte).filter(
      (byte) => byte !== 0x0a,
    );
    const expected = Uint8Array.from([...values, 0x0d]);
    const data = String.fromCharCode(...expected);
    const capture = await capturePaneScreen(
      screenReply(
        "256\t1\t0\t\r",
        framed ? `W ${data}` : data,
        `${Number(framed)}\t\r`,
      ),
      "%0",
    );
    expect(capture.lines).toEqual([expected]);
  },
);

it("rejects an extra framed blank instead of dropping a captured row", async () => {
  await expect(
    capturePaneScreen(screenReply("8\t1\t0\t", "- first", "- ", "1\t"), "%3"),
  ).rejects.toThrow("expected 1 capture rows, received 2");
});

it("refuses a nonnumeric history depth before sending a capture", async () => {
  const execute = vi.fn(reply().execute);
  const history = { mainScreen: 1 } as unknown as number;
  await expect(
    capturePaneScreen({ execute }, "%3", { history }),
  ).rejects.toThrow(RangeError);
  await expect(readPaneText({ execute }, 3, { history })).rejects.toThrow(
    RangeError,
  );
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  3,
  "3",
  "@3",
  "%",
  "%-1",
  "%03",
  "%3.0",
  "%3\n",
  "%4294967296",
  null,
  undefined,
  { paneId: 3 },
])("refuses invalid pane ID %s before sending a capture", async (id) => {
  const execute = vi.fn(reply().execute);
  await expect(
    capturePaneScreen({ execute }, id as unknown as PaneId),
  ).rejects.toThrow(RangeError);
  expect(execute).not.toHaveBeenCalled();
});

it("propagates a failed request without dispatching it again", async () => {
  const refusal = new Error("gone");
  const readMetadata = vi.fn(reply().execute).mockRejectedValueOnce(refusal);
  await expect(capturePaneScreen({ execute: readMetadata }, "%1")).rejects.toBe(
    refusal,
  );
  expect(readMetadata).toHaveBeenCalledTimes(1);

  const denied = await reply("pane disappeared").execute();
  const execute = vi
    .fn(reply().execute)
    .mockImplementationOnce(reply("8\t1\t0\t").execute)
    .mockResolvedValueOnce({ ...denied, success: false });
  await expect(capturePaneScreen({ execute }, "%1")).rejects.toBeInstanceOf(
    TmuxCommandError,
  );
  expect(execute).toHaveBeenCalledTimes(2);
});

it("rejects missing or malformed pane metadata before attempting capture", async () => {
  for (const output of [
    [],
    ["8\t1\t0\t", "8\t1\t0\t"],
    ["8\t1\t0"],
    ["1\t8\t1\t0\t"],
    ["0\t1\t0\t"],
    ["8\t1\tunknown\t"],
  ]) {
    const execute = vi.fn(reply(...output).execute);
    const result = capturePaneScreen({ execute }, "%1");
    await expect(result).rejects.toBeInstanceOf(TmuxReplyFormatError);
    await expect(result).rejects.toThrow("invalid pane screen metadata");
    expect(execute).toHaveBeenCalledTimes(1);
  }
});

it("reports a grid change when tmux skips capture and does not retry", async () => {
  const client = screenReply("20\t6\t0\t");
  const result = capturePaneScreen(client, "%3");
  await expect(result).rejects.toBeInstanceOf(TmuxReplyFormatError);
  await expect(result).rejects.toThrow("pane grid changed before capture");
  expect(client.execute).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("display-message -p -t '%3'"),
  );
  expect(client.execute).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining("#{==:#{pane_width}x#{pane_height},20x6}"),
  );
  expect(client.execute).toHaveBeenCalledTimes(2);
});

it("rejects truncated rows or an invalid framing footer", async () => {
  for (const output of [
    ["row"],
    ["row", "0\t8\t1\t0\t"],
    ["%end", "1\t"],
    ["1\t"],
    ["0\t"],
    ["- row", "2\t"],
  ]) {
    const client = screenReply("8\t1\t0\t", ...output);
    await expect(capturePaneScreen(client, "%1")).rejects.toBeInstanceOf(
      TmuxReplyFormatError,
    );
    expect(client.execute).toHaveBeenCalledTimes(2);
  }
});

it("decodes unstyled rows and preserves real blanks", async () => {
  expect(
    await readPaneText(reply("caf\xc3\xa9  ", "", "end", "", "0\t"), 0),
  ).toBe("café\n\nend\n");
  expect(await readPaneText(reply("", "0\t"), 0)).toBe("");
  await expect(readPaneText(reply(), 0)).rejects.toThrow();
  await expect(readPaneText(reply("a"), 0, { history: -1 })).rejects.toThrow();
});

it("joins written spaces and keeps hard breaks while decoding framed text", async () => {
  const client = reply("W %end ", "- caf\xc3\xa9  ", "- ", "- tail  ", "1\t");
  expect(await readPaneText(client, 0)).toBe("%end café\n\ntail");
  expect(await readPaneText(client, 0, { joinWrapped: false })).toBe(
    "%end\ncafé\n\ntail",
  );
});

it("joins CRLF wraps and keeps the blank hard row before an empty wrapped tail", async () => {
  const client = reply("W ab\r", "- cd\r", "- ", "W ", "1\t\r");
  expect(await readPaneText(client, 0)).toBe("abcd\r\n");
});

it("treats flags-shaped pane text literally on a server without framing", async () => {
  expect(await readPaneText(reply("W text", "- literal", "0\t"), 0)).toBe(
    "W text\n- literal",
  );
});

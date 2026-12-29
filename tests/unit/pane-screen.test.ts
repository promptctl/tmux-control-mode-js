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
it("keeps blank rows, byte values and a bounded history", async () => {
  const result = await capturePaneScreen(
    reply("\xc3\xa9", "", "", "", "0\t8\t2\t12\t"),
    "%3",
    { history: 1 },
  );
  expect(result.paneId).toBe("%3");
  expect(result.lines.map((row) => [...row])).toEqual([[0xc3, 0xa9], [], []]);
  expect(
    (await capturePaneScreen(reply("", "", "0\t8\t2\t0\t"), result.paneId))
      .lines,
  ).toEqual([new Uint8Array(), new Uint8Array()]);
});

it("strips framing from each screen row without joining or trimming it", async () => {
  const capture = await capturePaneScreen(
    reply("W %end \xc3\xa9 ", "- %error", "- ", "1\t8\t2\t12\t"),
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
    // to the row even when the metadata footer has a structural CR.
    const values = Array.from({ length: 256 }, (_, byte) => byte).filter(
      (byte) => byte !== 0x0a,
    );
    const expected = Uint8Array.from([...values, 0x0d]);
    const data = String.fromCharCode(...expected);
    const capture = await capturePaneScreen(
      reply(framed ? `W ${data}` : data, `${Number(framed)}\t256\t1\t0\t\r`),
      "%0",
    );
    expect(capture.lines).toEqual([expected]);
  },
);

it("rejects an extra framed blank instead of dropping a captured row", async () => {
  await expect(
    capturePaneScreen(reply("- first", "- ", "1\t8\t1\t0\t"), "%3"),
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

it("distinguishes a failed or malformed capture from an empty screen", async () => {
  const refusal = new Error("gone");
  await expect(
    capturePaneScreen(
      {
        async execute() {
          throw refusal;
        },
      },
      "%1",
    ),
  ).rejects.toBe(refusal);
  await expect(
    capturePaneScreen(
      {
        async execute() {
          const response = await reply("row", "0\t8\t1\t0\t").execute();
          return { ...response, success: false };
        },
      },
      "%1",
    ),
  ).rejects.toBeInstanceOf(TmuxCommandError);
  for (const bad of [
    reply(),
    reply("0\t0\t3\t0\t"),
    reply("0\t8\t3\t0\t"),
    reply("%end", "1\t8\t1\t0\t"),
    reply("1\t8\t1\t0\t"),
    reply("- row", "2\t8\t1\t0\t"),
  ]) {
    await expect(capturePaneScreen(bad, "%1")).rejects.toBeInstanceOf(
      TmuxReplyFormatError,
    );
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

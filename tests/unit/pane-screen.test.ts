import { expect, it } from "vitest";
import {
  readPaneText,
  capturePaneScreen,
  TmuxCommandError,
  TmuxReplyFormatError,
} from "@promptctl/tmux-control-mode-js/browser";

function reply(...output: string[]) {
  return {
    async execute() {
      return { commandNumber: 1, timestamp: 0, success: true, output };
    },
  };
}
it("keeps blank rows, byte values and a bounded history", async () => {
  const result = await capturePaneScreen(
    reply("\xc3\xa9", "", "", "8\t2\t12\t"),
    3,
    { history: 1 },
  );
  expect(result.lines.map((row) => [...row])).toEqual([[0xc3, 0xa9], [], []]);
  expect(
    (await capturePaneScreen(reply("", "", "8\t2\t0\t"), 3)).lines,
  ).toEqual([new Uint8Array(), new Uint8Array()]);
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
      1,
    ),
  ).rejects.toBe(refusal);
  await expect(
    capturePaneScreen(
      {
        async execute() {
          const response = await reply("row", "8\t1\t0\t").execute();
          return { ...response, success: false };
        },
      },
      1,
    ),
  ).rejects.toBeInstanceOf(TmuxCommandError);
  for (const bad of [reply(), reply("0\t3\t0\t"), reply("8\t3\t0\t")]) {
    await expect(capturePaneScreen(bad, 1)).rejects.toBeInstanceOf(
      TmuxReplyFormatError,
    );
  }
});

it("decodes unstyled rows and preserves real blanks", async () => {
  expect(await readPaneText(reply("caf\xc3\xa9  ", "", "end", ""), 0)).toBe(
    "café\n\nend\n",
  );
  expect(await readPaneText(reply(""), 0)).toBe("");
  await expect(readPaneText(reply(), 0)).rejects.toThrow();
  await expect(readPaneText(reply("a"), 0, { history: -1 })).rejects.toThrow();
});

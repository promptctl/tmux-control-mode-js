import { describe, expect, it } from "vitest";
import type { Executor } from "../../src/client.js";
import { TmuxCommandError, TmuxReplyFormatError } from "../../src/errors.js";
import { bytesToLatin1 } from "../../src/protocol/byte-codec.js";
import { rows } from "../../src/rows.js";

function replying(lines: readonly string[], success = true): Executor {
  const output = lines.map((line) =>
    bytesToLatin1(new TextEncoder().encode(line)),
  );
  return {
    execute: async () => ({ commandNumber: 1, timestamp: 1, output, success }),
  };
}

describe("listing replies", () => {
  it("preserves field names, escaped text, terminal CRs and empty final fields", async () => {
    const result = await rows(
      replying(["\t雪\\t🍎\\\\n\\n\r\t0\t\t\r\r"]),
      ["list-panes"],
      { ["__proto__"]: "#{@project}", "pane.index": "#{pane_index}", "": "" },
    );
    expect(result).toStrictEqual([
      { ["__proto__"]: "雪\t🍎\\n\n\r", "pane.index": "0", "": "" },
    ]);
  });

  it("keeps the keys used for the query even if the caller edits its mapping", async () => {
    const fields: Record<string, string> = { pane: "#{pane_id}" };
    const pending = rows(replying(["\t%4\t"]), ["lsp"], fields);
    delete fields.pane;
    fields.window = "#{window_id}";
    expect(await pending).toEqual([{ pane: "%4" }]);
  });

  it.each([
    ["missing prefix", "value\tsecond\t"],
    ["wrong prefix", "oops\tvalue\tsecond\t"],
    ["missing final tab", "\tvalue\tsecond"],
    ["short row", "\tvalue\t"],
    ["long row", "\tvalue\tsecond\tthird\t"],
    ["unknown escape", "\tvalue\\q\tsecond\t"],
    ["trailing backslash", "\tvalue\tsecond\\\t"],
  ])("rejects the entire reply on a %s", async (_, badRow) => {
    const output = ["\t雪\t0\t", badRow];
    const pending = rows(replying(output), ["list-windows", "-a"], {
      name: "#{window_name}",
      index: "#{window_index}",
    });
    await expect(pending).rejects.toBeInstanceOf(TmuxReplyFormatError);
    await expect(pending).rejects.toMatchObject({ output });
  });

  it("reports a refused listing as a command error with the original text", async () => {
    const output = ["can't find session: 雪"];
    const pending = rows(
      replying(output, false),
      ["list-windows", "-t", "雪"],
      {
        window: "#{window_id}",
      },
    );
    await expect(pending).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(pending).rejects.toMatchObject({ output });
  });

  it.each(["new-window", "set-option", "list-panes ; new-window"])(
    "refuses to append a format to %s",
    async (name) => {
      await expect(rows(replying([]), [name], {})).rejects.toThrow(TypeError);
    },
  );
});

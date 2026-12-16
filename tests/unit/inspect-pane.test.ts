import { expect, it } from "vitest";
import { inspectPane } from "@promptctl/tmux-control-mode-js/browser";
it("distinguishes a retained zero, a signal and an unavailable outcome", async () => {
  const inspect = (...fields: string[]) =>
    inspectPane(
      {
        async execute() {
          return {
            success: true,
            commandNumber: 1,
            timestamp: 0,
            output: [fields.join("\t") + "\t"],
          };
        },
      },
      0,
    );
  expect(await inspect("%0", "1", "34", "0", "")).toEqual({
    status: { state: "dead" },
    exit: { kind: "status", status: 0 },
  });
  expect((await inspect("%0", "1", "", "", "term")).exit).toEqual({
    kind: "signal",
    signal: "term",
  });
  expect((await inspect("%0", "1", "", "", "")).exit).toBeNull();
  expect((await inspect("%0", "0", "0", "", "")).status.state).toBe("empty");
  expect((await inspect("%0", "0", "34", "", "")).status).toEqual({
    state: "running",
    pid: 34,
  });
  await expect(inspect("%1", "1", "", "0", "")).rejects.toThrow();
  await expect(inspect("%0", "1", "", "0", "term")).rejects.toThrow();
});

it("distinguishes a vanished pane from a malformed process reply", async () => {
  const read = (output: string[]) =>
    inspectPane(
      {
        async execute() {
          return { success: true, commandNumber: 1, timestamp: 0, output };
        },
      },
      7,
    );
  await expect(read([])).rejects.toThrow("tmux could not resolve pane %7");
  await expect(read(["\t\t\t\t\t"])).rejects.toThrow(
    "tmux could not resolve pane %7",
  );
  await expect(read(["%7\tbad\t"])).rejects.toMatchObject({
    name: "TmuxReplyFormatError",
  });
});

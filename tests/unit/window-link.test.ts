import { expect, it, type TestContext } from "vitest";
import type { TransportClose } from "../../src/protocol/transport.js";
import { TmuxClient } from "../../src/client.js";
import { PaneActionError } from "../../src/errors.js";
import { bindOrigin, paneSelection, selection } from "../../src/pane-origin.js";
import { linkPaneWindow, WindowLinkError } from "../../src/panes.js";
import { tmuxEscape } from "../../src/protocol/encoder.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { block, replyTo, sentinelBlock } from "./_helpers/wire.js";

function workspace(
  { onTestFinished }: TestContext,
  {
    disconnect = false,
    refusal,
  }: { disconnect?: boolean; refusal?: string } = {},
) {
  const reads: string[] = [];
  const sent: string[] = [];
  let destination = new Set([0, 4, 6]);
  let feed: (bytes: string) => void;
  let close: (end: TransportClose) => void;
  const client = new TmuxClient({
    send(line) {
      sent.push(line);
      if (line.startsWith("list-windows")) {
        reads.push("windows");
        feed(
          replyTo(
            line,
            [...destination].map((index) => `\t4\t${index}\t`),
          ),
        );
      } else if (line.startsWith("if-shell")) {
        feed(
          block(3, "end") +
            block(4, "end", refusal === undefined ? [] : [refusal]),
        );
        // The acknowledged slot is removed and the same window is linked
        // elsewhere before the caller could read tmux again.
        if (refusal === undefined) destination = new Set([...destination, 9]);
        if (disconnect)
          close({
            kind: "exit",
            code: 1,
            stderr: "review observer disconnected",
          });
        else feed(sentinelBlock(5, line));
      } else {
        reads.push("panes");
        feed(replyTo(line, ["\t$1\t@3\t9\t%7\t"], "end", 6));
      }
      return { ok: true };
    },
    onData(callback) {
      feed = callback;
    },
    onClose(callback) {
      close = callback;
    },
    close() {},
  });
  onTestFinished(() => client.close());
  feed!(STARTUP_GREETING);
  bindOrigin(client, { open: async () => client, requireOrigin: () => client });
  const source = selection(client, { sessionId: 0, windowId: 3, paneId: 7 })!;
  return { link: () => linkPaneWindow(client, source, 1), sent, reads };
}

it("keeps the lowest free slot above base-index even when the window is relinked elsewhere after creation", async (context) => {
  const { link, sent, reads } = workspace(context);
  const target = await link();
  expect(reads).toEqual(["windows"]);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("list-windows -t '$1'");
  expect(sent[1]).toContain(tmuxEscape("link-window -d -s '$0:@3' -t '$1:5'"));
  expect(target).toMatchObject({
    session_id: "$1",
    window_id: "@3",
    pane_id: "%7",
    window_index: 5,
  });
  expect(paneSelection(target).windowIndex).toBe(5);
});

it("preserves the confirmed slot and diagnostic when the connection ends before the sentinel", async (context) => {
  const { link, reads } = workspace(context, { disconnect: true });
  const pending = link();
  await expect(pending).rejects.toBeInstanceOf(WindowLinkError);
  await expect(pending).rejects.toMatchObject({
    created: {
      session_id: "$1",
      window_id: "@3",
      pane_id: "%7",
      window_index: 5,
    },
    cause: { reason: "review observer disconnected" },
  });
  expect(reads).toEqual(["windows"]);
});

it("recognizes the guarded link refusal over CRLF", async (context) => {
  const { link } = workspace(context, { refusal: "refused\r" });
  const pending = link();
  await expect(pending).rejects.toBeInstanceOf(PaneActionError);
  await expect(pending).rejects.toMatchObject({ reason: "link-refused" });
});

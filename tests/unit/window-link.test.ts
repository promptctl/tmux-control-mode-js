import { expect, it } from "vitest";
import { TmuxClient } from "../../src/client.js";
import { MockTmuxServer } from "../../src/mock/server.js";
import { selection, bindOrigin } from "../../src/pane-origin.js";
import { linkPaneWindow, WindowLinkError } from "../../src/panes.js";

it("preserves the confirmed address when the destination no longer has the pane", async ({
  onTestFinished,
}) => {
  const tmux = new MockTmuxServer({
    respond(command) {
      if (command.startsWith("if-shell")) return { kind: "ok", output: [] };
      if (command.startsWith("list-panes -s"))
        return { kind: "ok", output: [] };
      return undefined;
    },
  });
  const client = new TmuxClient(tmux);
  onTestFinished(() => client.close());
  tmux.start();
  bindOrigin(client, { open: async () => client, requireOrigin: () => client });
  const source = selection(client, { sessionId: 0, windowId: 3, paneId: 7 })!;
  const pending = linkPaneWindow(client, source, 1);
  await expect(pending).rejects.toBeInstanceOf(WindowLinkError);
  await expect(pending).rejects.toMatchObject({
    created: { session_id: "$1", window_id: "@3", pane_id: "%7" },
    cause: expect.any(Error),
  });
});

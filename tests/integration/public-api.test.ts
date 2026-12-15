import { beforeEach, afterEach, describe, it, expect } from "vitest";
import {
  TmuxClient,
  connect,
  connectWatcher,
  selectSession,
  listPanes,
  sendKeys,
} from "@promptctl/tmux-control-mode-js";
import {
  focusPane,
  selectWindow,
  selectPane,
} from "@promptctl/tmux-control-mode-js/browser";
import { uniqueSocket, tmux } from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";

describe.skipIf(process.env.TMUX_INTEGRATION !== "1")(
  "public API on a private server",
  () => {
    let socketPath: string;
    let client: TmuxClient;
    const run = (...args: string[]) => tmux(socketPath, args);
    const current = async () =>
      (
        await client.execute(
          "display-message -p '#{session_id} #{window_id} #{pane_id}'",
        )
      ).output[0];
    beforeEach(async () => {
      socketPath = uniqueSocket("public");
      run("new-session", "-d", "-s", "work", "sleep 60");
      client = await connect({ socketPath, targetSession: "work" });
    });
    afterEach(() => {
      client?.close();
      killTmuxServer(socketPath);
    });

    it("uses an exact destination, never a session prefix, and returns ready", async () => {
      await expect(
        connectWatcher({ socketPath, targetSession: "wor" }),
      ).rejects.toThrow(/session|wor/);
      const watcher = await connectWatcher({ socketPath, targetSession: 0 });
      try {
        expect((await listPanes(watcher))[0].sessionId).toBe(0);
      } finally {
        watcher.close();
      }
      await expect(
        connect({ socketPath: uniqueSocket("missing") }),
      ).rejects.toThrow(/server|connect/);
    });

    it("follows a link after rename and renumber, without partially switching on a stale hit", async () => {
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("new-window", "-d", "-t", "work", "sleep 60");
      run("split-window", "-d", "-t", "@2", "sleep 60");
      run("link-window", "-d", "-s", "@2", "-t", "other:4");
      const hit = (await listPanes(client)).find(
        (p) => p.sessionId === 1 && p.paneId === 3,
      )!;
      run("rename-session", "-t", "other", "renamed");
      run("move-window", "-s", "renamed:4", "-t", "renamed:7");
      await focusPane(client, hit);
      expect(await current()).toBe("$1 @2 %3");
      await expect(
        focusPane(client, { sessionId: 0, windowId: 2, paneId: 0 }),
      ).rejects.toThrow();
      expect(await current()).toBe("$1 @2 %3");
      await selectPane(client, 2);
      expect(await current()).toBe("$1 @2 %2");
      await selectSession(client, 0);
      expect(await current()).toBe("$0 @0 %0");
      await selectWindow(client, 2, 0);
      expect(await current()).toBe("$0 @2 %2");
      await expect(sendKeys(client, 9999, "ignored")).rejects.toThrow();
    });
  },
);

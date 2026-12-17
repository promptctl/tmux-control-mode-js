import { it, expect } from "vitest";
import {
  PaneAction,
  setPaneAction,
  pressKey,
  readPaneText,
} from "@promptctl/tmux-control-mode-js";
import {
  watchPaneText,
  type PaneTextState,
} from "@promptctl/tmux-control-mode-js/pane-text";
import {
  attachSession,
  uniqueSocket,
  uniqueName,
  getPrimaryPaneId,
  waitForPaneText,
  readUntil,
} from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";

it.runIf(process.env.TMUX_INTEGRATION === "1")(
  "follows the visible prompt, replaces it and recovers after output loss",
  async () => {
    const socket = uniqueSocket("screen");
    const client = await attachSession(socket, uniqueName("work"), {
      newSessionFlags: [
        'stty -echo; for word in "Proceed?" accepted changed recovered; do printf "\\r\\033[2K%s" "$word"; read reply; done',
      ],
    });
    try {
      const id = await getPrimaryPaneId(client);
      await waitForPaneText(client, id, "Proceed?");
      const states: PaneTextState[] = [];
      const watch = watchPaneText(client, id, (s) => states.push(s));
      async function compare(text: string) {
        const rows = await readUntil(
          () => {
            const s = states.at(-1);
            return s?.status === "live" ? s.rows : [];
          },
          (rows) => rows[0]?.trimEnd() === text,
          text,
        );
        expect(rows.map((row) => row.replace(/ +$/, "")).join("\n")).toBe(
          await readPaneText(client, id, { joinWrapped: false }),
        );
      }
      try {
        await compare("Proceed?");
        await pressKey(client, id, "Enter");
        await compare("accepted");
        await pressKey(client, id, "Enter");
        await compare("changed");
        await setPaneAction(client, id, PaneAction.Pause);
        await readUntil(
          () => states.at(-1)?.status,
          (s) => s === "acquiring",
          "lost coverage",
        );
        await pressKey(client, id, "Enter");
        await waitForPaneText(client, id, "recovered");
        expect(states.at(-1)).toEqual({ status: "acquiring" });
        await setPaneAction(client, id, PaneAction.Continue);
        await compare("recovered");
        expect(states.filter((s) => s.status === "error")).toEqual([]);
      } finally {
        watch.dispose();
      }
      expect(await readPaneText(client, id)).toContain("recovered");
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

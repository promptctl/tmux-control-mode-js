import { it, expect } from "vitest";
import { runningTmuxVersion } from "../helpers/running-tmux.js";
import {
  RESPAWN_PANE_MIN_VERSION,
  meetsTmuxVersion,
} from "../../dist/tmux-compat.js";
import { PaneAction } from "@promptctl/tmux-control-mode-js/protocol";
import {
  setPaneAction,
  pressKey,
  setFlags,
  clearFlags,
} from "../../dist/commands/index.js";
import { readPaneText } from "../../dist/pane-screen.js";
import { capturePaneScreen } from "@promptctl/tmux-control-mode-js/browser";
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
        const picture = await capturePaneScreen(client, `%${id}`, {
          format: "plain",
        });
        expect(rows).toEqual([
          text,
          ...Array<string>(picture.geometry.rows - 1).fill(""),
        ]);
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

it.runIf(process.env.TMUX_INTEGRATION === "1")(
  "reads a one-column pane across a split terminal control sequence",
  async () => {
    const socket = uniqueSocket("narrow");
    const client = await attachSession(socket, uniqueName("narrow"), {
      newSessionFlags: [
        "-x",
        "1",
        "-y",
        "4",
        'stty -echo; printf "a\\r\\033["; read reply; printf "2Kbc"; read hold',
      ],
    });
    try {
      const id = await getPrimaryPaneId(client);
      await waitForPaneText(client, id, "a");
      const states: PaneTextState[] = [];
      const view = watchPaneText(client, id, (s) => states.push(s));
      try {
        const rows = () => {
          const s = states.at(-1);
          return s?.status === "live" ? s.rows : [];
        };
        await readUntil(rows, (r) => r[0] === "a", "initial");
        expect(rows()).toEqual(["a", "", "", ""]);
        await pressKey(client, id, "Enter");
        await readUntil(rows, (r) => r[0] === "b", "replacement");
        expect(rows()).toEqual(["b", "c", "", ""]);
      } finally {
        view.dispose();
      }
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

it.runIf(
  process.env.TMUX_INTEGRATION === "1" &&
    meetsTmuxVersion(runningTmuxVersion(), RESPAWN_PANE_MIN_VERSION),
)("withdraws a visible prompt after a silent respawn", async () => {
  const socket = uniqueSocket("respawn");
  const client = await attachSession(socket, uniqueName("quiet"), {
    newSessionFlags: ["printf 'Proceed?'; sleep 60"],
  });
  try {
    const id = await getPrimaryPaneId(client);
    let current: PaneTextState | undefined;
    const view = watchPaneText(client, id, (s) => {
      current = s;
    });
    try {
      await readUntil(
        () => current,
        (s) => s?.status === "live" && s.rows[0] === "Proceed?",
        "initial prompt",
      );
      await client.execute("respawn-pane -k -t %" + id + " 'sleep 60'");
      await readUntil(
        () => current,
        (s) => s?.status === "live" && s.rows.every((row) => row === ""),
        "cleared screen",
      );
    } finally {
      view.dispose();
    }
  } finally {
    client.close();
    killTmuxServer(socket);
  }
});

it
  .runIf(process.env.TMUX_INTEGRATION === "1")
  .each(["pause", "off", "flags", "overlap", "raw"])(
  "waits out %s that began before attachment",
  async (mode) => {
    const socket = uniqueSocket("prior");
    const client = await attachSession(socket, uniqueName("prior"), {
      newSessionFlags: [
        "stty -echo; printf before; read reply; printf after; read hold",
      ],
    });
    try {
      const id = await getPrimaryPaneId(client);
      await waitForPaneText(client, id, "before");
      if (mode === "pause" || mode === "overlap")
        await setPaneAction(client, id, PaneAction.Pause);
      if (mode === "off" || mode === "overlap" || mode === "raw")
        await setPaneAction(client, id, PaneAction.Off);
      if (mode === "flags") await setFlags(client, ["no-output"]);
      const states: PaneTextState[] = [];
      const view = watchPaneText(client, id, (s) => states.push(s));
      try {
        if (mode === "overlap")
          await setPaneAction(client, id, PaneAction.Continue);
        if (mode === "flags") await clearFlags(client, ["no-output"]);
        else if (mode === "raw")
          await client.execute(
            "display-message -p ready ; refresh-client -A '%" + id + ":on'",
          );
        else
          await setPaneAction(
            client,
            id,
            mode === "pause" ? PaneAction.Continue : PaneAction.On,
          );
        if (mode !== "raw")
          await readUntil(
            () => states.at(-1),
            (s) => s?.status === "live" && s.rows[0] === "before",
            "quiet pane after enabling output",
          );
        await pressKey(client, id, "Enter");
        await readUntil(
          () => states.at(-1),
          (s) => s?.status === "live" && s.rows[0] === "beforeafter",
          "resumed",
        );
      } finally {
        view.dispose();
      }
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

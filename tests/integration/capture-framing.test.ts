import { expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { pressKey } from "../../dist/commands/index.js";
import { capturePaneScreen } from "@promptctl/tmux-control-mode-js/browser";
import { readPaneText } from "../../dist/pane-screen.js";
import { watchPane } from "@promptctl/tmux-control-mode-js/pane-stream";
import {
  attachSession,
  getPrimaryPaneId,
  readUntil,
  uniqueName,
  uniqueSocket,
  waitForPaneText,
} from "../helpers/integration.js";
import { rowsOf } from "../helpers/drawn-terminal.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import { tmux, tmuxBytes } from "../helpers/tmux-cli.js";

const integration = process.env.TMUX_INTEGRATION === "1";

it.runIf(integration)(
  "reads joined text and physical history with one native capture each and no display hook",
  async () => {
    const socket = uniqueSocket("capture-hooks");
    const client = await attachSession(socket, uniqueName("capture"), {
      newSessionFlags: ["sh", "-c", "printf CAPTURE-TEXT; read hold"],
    });
    try {
      const paneId = await getPrimaryPaneId(client);
      await waitForPaneText(client, paneId, "CAPTURE-TEXT");
      tmux(socket, ["set-option", "-g", "@capture-hooks", ""]);
      tmux(socket, [
        "set-hook",
        "-g",
        "after-capture-pane",
        "set-option -ag @capture-hooks c",
      ]);
      tmux(socket, [
        "set-hook",
        "-g",
        "after-display-message",
        "set-option -ag @capture-hooks d",
      ]);
      tmux(socket, [
        "set-option",
        "-s",
        "command-alias[99]",
        "if-shell=display-message",
      ]);

      expect(await readPaneText(client, paneId)).toContain("CAPTURE-TEXT");
      expect(
        await readPaneText(client, paneId, {
          history: "all",
          joinWrapped: false,
        }),
      ).toContain("CAPTURE-TEXT");
      expect(tmux(socket, ["show-option", "-gv", "@capture-hooks"])).toBe("cc");
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

it.runIf(integration)(
  "preserves guard-shaped pane rows in public captures and the rendered watcher",
  async () => {
    const socket = uniqueSocket("framed-capture");
    const session = uniqueName("capture");
    const program = [
      "stty -echo",
      "printf START",
      "read start",
      "printf '\\033[3J\\033[2J\\033[H'",
      "for i in 1 2 3; do printf 'history-%s\\n' \"$i\"; done",
      "printf '%s\\n' '%end' '%error words' '%end 12345 678 1' '%window-add @9' '%begin 12345 679 0' '%end 12345 679 0'",
      "printf '\\033[31m%s\\033[0m\\n\\n' 'café 12345678901234567890123456 Étail'",
      "printf CAPTURE-READY",
      "read hold",
    ].join("; ");
    const client = await attachSession(socket, session, {
      newSessionFlags: ["-x", "32", "-y", "10", "sh", "-c", program],
    });
    try {
      const paneId = await getPrimaryPaneId(client);
      const target = `%${paneId}` as const;
      await client.execute(`resize-window -t ${target} -x 32 -y 10`);
      await waitForPaneText(client, paneId, "START");
      await pressKey(client, paneId, "Enter");

      // [LAW:verifiable-goals] Direct tmux stdout supplies the reference
      // without passing the fixture's ambiguous rows through the parser.
      const nativeCapture = (...flags: string[]) =>
        tmuxBytes(socket, [
          "capture-pane",
          "-p",
          ...flags,
          "-t",
          target,
        ]).subarray(0, -1);
      const visible = await readUntil(
        () => nativeCapture().toString("utf8"),
        (text) => text.endsWith("CAPTURE-READY"),
        "tmux parsed the fixture output",
      );
      const guardRows = [
        "%end",
        "%error words",
        "%end 12345 678 1",
        "%window-add @9",
        "%begin 12345 679 0",
        "%end 12345 679 0",
      ];
      expect(visible.split("\n").slice(0, guardRows.length)).toEqual(guardRows);

      const [raw, screen, following] = await Promise.all([
        client.execute(`capture-pane -p -t ${target}`),
        capturePaneScreen(client, target, { history: 1 }),
        client.execute("display-message -p CAPTURE-FOLLOWING"),
      ]);
      expect(raw.output).toEqual(
        nativeCapture().toString("latin1").split("\n"),
      );
      expect(following.output).toEqual(["CAPTURE-FOLLOWING"]);
      expect(screen.geometry).toEqual({ cols: 32, rows: 10 });
      expect(
        screen.lines.map((row) => Buffer.from(row).toString("latin1")),
      ).toEqual(
        nativeCapture("-eN", "-S", "-1").toString("latin1").split("\n"),
      );

      // Plain text removes right padding, including spaces 3.2 adds with -J.
      expect(await readPaneText(client, paneId)).toBe(
        [
          ...guardRows,
          "café 12345678901234567890123456 Étail",
          "",
          "CAPTURE-READY",
        ].join("\n"),
      );
      expect(await readPaneText(client, paneId, { joinWrapped: false })).toBe(
        visible,
      );

      const history = await capturePaneScreen(client, target, {
        history: "all",
      });
      expect(
        history.lines.map((row) => Buffer.from(row).toString("latin1")),
      ).toEqual(nativeCapture("-eN", "-S", "-").toString("latin1").split("\n"));

      const terminal = new Terminal({ allowProposedApi: true });
      const errors: unknown[] = [];
      const watch = watchPane(client, paneId, {
        history: 1,
        onError: (cause) => errors.push(cause),
        sink: {
          resize: (cols, rows) => terminal.resize(cols, rows),
          seed(captured, trailing) {
            terminal.write(captured);
            for (const data of trailing) terminal.write(data);
          },
          write: (data) => terminal.write(data),
        },
      });
      try {
        const rows = await readUntil(
          () => rowsOf(terminal).slice(-screen.geometry.rows),
          (rows) => rows.at(-1)?.trimEnd() === "CAPTURE-READY",
          "watchPane painted the capture",
        );
        expect(rows.map((row) => row.trimEnd())).toEqual(
          visible.split("\n").map((row) => row.trimEnd()),
        );
        expect(errors).toEqual([]);
      } finally {
        watch.dispose();
        terminal.dispose();
      }
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

import { expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { pressKey } from "../../dist/commands/index.js";
import { TmuxReplyFormatError } from "@promptctl/tmux-control-mode-js";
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
  "captures the measured grid or refuses when a hook resizes it before capture",
  async () => {
    const socket = uniqueSocket("capture-resize");
    const session = uniqueName("capture");
    const firstRow = "1234567890123456789";
    const client = await attachSession(socket, session, {
      newSessionFlags: [
        "-n",
        "screen",
        "sh",
        "-c",
        `read start; printf '\\033[2J\\033[H%s' '${firstRow}'; read hold`,
      ],
    });
    try {
      const paneId = await getPrimaryPaneId(client);
      const target = `%${paneId}` as const;
      const resizeWindow = (cols: number) =>
        `resize-window -t ${session}:screen -x ${cols} -y 6`;
      const capture = () =>
        capturePaneScreen(client, target, { format: "plain" });
      const paneSize = () =>
        tmux(socket, [
          "display-message",
          "-p",
          "-t",
          target,
          "#{pane_width}x#{pane_height}",
        ]);

      await client.execute(resizeWindow(20));
      await pressKey(client, paneId, "Enter");
      await waitForPaneText(client, paneId, firstRow);
      const normal = await capture();
      expect(normal.geometry).toEqual({ cols: 20, rows: 6 });
      expect(Buffer.from(normal.lines[0]).toString("latin1")).toBe(
        `${firstRow} `,
      );

      tmux(socket, ["set-hook", "-g", "after-capture-pane", resizeWindow(10)]);
      expect(await capture()).toEqual(normal);
      expect(paneSize()).toBe("10x6");
      tmux(socket, ["set-hook", "-gu", "after-capture-pane"]);
      await client.execute(resizeWindow(20));

      // A capture would undo the resize and conceal it from a later size read.
      tmux(socket, ["set-hook", "-g", "after-capture-pane", resizeWindow(20)]);
      tmux(socket, [
        "set-hook",
        "-g",
        "after-display-message",
        resizeWindow(10),
      ]);
      const attempt = capture();
      await expect(attempt).rejects.toBeInstanceOf(TmuxReplyFormatError);
      await expect(attempt).rejects.toThrow("pane grid changed before capture");

      tmux(socket, ["set-hook", "-gu", "after-display-message"]);
      tmux(socket, ["set-hook", "-gu", "after-capture-pane"]);
      expect(paneSize()).toBe("10x6");
      const subsequent = await capture();
      expect(subsequent.geometry).toEqual({ cols: 10, rows: 6 });
      const native = tmuxBytes(socket, ["capture-pane", "-pN", "-t", target]);
      expect(
        subsequent.lines.map((row) => Buffer.from(row).toString("latin1")),
      ).toEqual(native.toString("latin1").slice(0, -1).split("\n"));
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

it.runIf(integration)(
  "captures a fixed history depth when available history grows past it",
  async () => {
    const socket = uniqueSocket("capture-growing-history");
    const program = [
      "stty -echo",
      "printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 11 12 13 14",
      "read go",
      "printf 'more\\n'",
      "read hold",
    ].join("; ");
    const client = await attachSession(socket, uniqueName("capture"), {
      newSessionFlags: ["-x", "20", "-y", "6", "sh", "-c", program],
    });
    try {
      const paneId = await getPrimaryPaneId(client);
      const target = `%${paneId}` as const;
      const historySize = () =>
        tmux(socket, [
          "display-message",
          "-p",
          "-t",
          target,
          "#{history_size}",
        ]);

      await readUntil(historySize, (size) => size === "9", "initial history");

      const screen = await capturePaneScreen(
        {
          async execute(command) {
            const reply = await client.execute(command);
            if (command.startsWith("display-message ")) {
              // Scroll one line after tmux measures history and before capture.
              await pressKey(client, paneId, "Enter");
              await readUntil(
                historySize,
                (size) => size === "10",
                "history after printing more",
              );
            }
            return reply;
          },
        },
        target,
        { history: 9, format: "plain" },
      );
      const lines = screen.lines.map((row) =>
        Buffer.from(row).toString("latin1").trimEnd(),
      );
      expect(screen.geometry).toEqual({ cols: 20, rows: 6 });
      expect(lines).toHaveLength(15);
      expect(lines[0]).toBe("2");
      expect(lines.slice(-6)).toContain("more");
    } finally {
      client.close();
      killTmuxServer(socket);
    }
  },
);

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

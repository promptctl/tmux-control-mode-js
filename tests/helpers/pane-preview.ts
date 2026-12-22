import { expect } from "vitest";
import {
  watchPane,
  type PaneConnection,
  type PaneAvailability,
} from "@promptctl/tmux-control-mode-js/pane-stream";
import { selectSession } from "../../dist/commands/index.js";
import {
  attachLineSink,
  paneScope,
} from "@promptctl/tmux-control-mode-js/protocol";
import { readUntil, tmux } from "./integration.js";
import { drawnSeed } from "./drawn-terminal.js";

export async function previewAcrossSessions(
  socket: string,
  client: PaneConnection,
  logger: PaneConnection,
) {
  const run = (...args: string[]) => tmux(socket, args);
  const errors: unknown[] = [];
  const lines: (string | number | undefined)[] = [];
  const stop = attachLineSink(logger, ({ line }) => lines.push(line), {
    scope: paneScope(1),
    onGap: (id) => lines.push(id),
  });
  run("new-window", "-d", "stty raw -echo; printf PRE; exec cat");
  run("new-session", "-ds", "other", "sleep 30");
  const capture = () => run("capture-pane", "-p", "-t", "%1");
  const write = (text: string) => run("send-keys", "-t", "%1", "-l", text);
  await readUntil(capture, (text) => text.includes("PRE"), "raw pane");
  function preview() {
    let data: Buffer[] = [];
    let size = { cols: 80, rows: 24 };
    let status: PaneAvailability | undefined;
    const view = watchPane(client, 1, {
      sink: {
        resize(cols, rows) {
          size = { cols, rows };
        },
        seed(bytes, tail) {
          data = [Buffer.from(bytes), ...tail.map((b) => Buffer.from(b))];
        },
        write(bytes) {
          data.push(Buffer.from(bytes));
        },
      },
      onError: (e) => errors.push(e),
      onAvailability: (s) => {
        status = s;
      },
    });
    return {
      dispose: view.dispose,
      wait: (state: PaneAvailability) =>
        readUntil(
          () => status,
          (s) => s === state,
          "expected " + state,
        ),
      row: (text: string) =>
        readUntil(
          async () => (await drawnSeed(Buffer.concat(data), size)).rows[0],
          (s) => s.trimEnd() === text,
          "expected " + text,
        ),
    };
  }
  const open = preview();
  try {
    await open.wait("live");
    await open.row("PRE");
    await selectSession(client, 1);
    await open.wait("snapshot-only");
    write("AWAY");
    await readUntil(
      capture,
      (text) => text.includes("PREAWAY"),
      "missed write",
    );
    await selectSession(client, 0);
    await open.wait("live");
    await open.row("PREAWAY");
    const fresh = preview();
    try {
      await fresh.wait("live");
      await fresh.row("PREAWAY");
      write("AWAYPOST\n");
      await open.row("PREAWAYAWAYPOST");
      await fresh.row("PREAWAYAWAYPOST");
      await readUntil(
        () => lines,
        (ls) => typeof ls.at(-1) === "string",
        "logger",
      );
      // The grid retains PRE, but the recorder lost continuity twice.
      // Both copies of AWAY really were delivered after the return.
      expect(lines).toEqual([1, 1, "AWAYAWAYPOST"]);
      await selectSession(client, 1);
      await open.wait("snapshot-only");
      run("link-window", "-d", "-s", "@1", "-t", "other:5");
      await open.wait("live");
      run("unlink-window", "-t", "other:5");
      await open.wait("snapshot-only");
      run("kill-window", "-t", "@1");
      await open.wait("gone");
      expect(errors).toEqual([]);
    } finally {
      fresh.dispose();
    }
  } finally {
    open.dispose();
    stop();
  }
  expect((await client.execute("display-message -p ok")).output).toEqual([
    "ok",
  ]);
}

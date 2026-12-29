import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it, type TestContext } from "vitest";
import {
  connect,
  PaneLaunchError,
  type FormatState,
} from "@promptctl/tmux-control-mode-js";
import {
  followPane,
  type PaneTextState,
} from "@promptctl/tmux-control-mode-js/pane-text";
import {
  meetsTmuxVersion,
  RESPAWN_PANE_MIN_VERSION,
  RETAIN_EXIT_MIN_VERSION,
} from "../../src/tmux-compat.js";
import {
  hexBytes,
  rawInputCapture,
  readUntil,
  tmux,
  uniqueSocket,
} from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import { runningTmuxVersion } from "../helpers/running-tmux.js";

const version = process.env.TMUX_INTEGRATION === "1" && runningTmuxVersion();
const canRetain = version && meetsTmuxVersion(version, RETAIN_EXIT_MIN_VERSION);

async function workspace({ onTestFinished }: TestContext) {
  const socketPath = uniqueSocket("checked");
  const run = (...args: string[]) => tmux(socketPath, args);
  onTestFinished(() => {
    killTmuxServer(socketPath);
  });
  run("new-session", "-ds", "work", "sleep", "60");
  const attach = async () => {
    const client = await connect({ socketPath, session: "work" });
    onTestFinished(() => client.close());
    return client;
  };
  return { run, attach, client: await attach() };
}

function checkout({ onTestFinished }: TestContext) {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "it's #{pane_id} $-")),
  );
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

describe.skipIf(!version)("checked pane selections", () => {
  it("cannot issue checked operations from a copy of a pane", async (context) => {
    const { client } = await workspace(context);
    const [original] = await client.panes();
    const copy = { ...original };
    // @ts-expect-error Data alone cannot open an attachment.
    await expect(followPane(copy, () => {})).rejects.toThrow();
    // @ts-expect-error The method needs this pane's original connection.
    await expect(copy.readText()).rejects.toThrow();
    // @ts-expect-error Object handlers require the same authority.
    await expect(followPane(copy, { onText() {} })).rejects.toThrow();
    await expect(
      // @ts-expect-error An issued selection cannot be redirected.
      followPane(original, {
        onText() {},
        open: async () => {
          throw new Error("wrong server");
        },
      }),
    ).rejects.toThrow(/already specifies/);
    expect(await original.readText()).toBeTypeOf("string");
  });

  it("keeps duplicate slots distinct and refuses a replaced slot even after the original becomes unique", async (context) => {
    const { client, run } = await workspace(context);
    run("new-session", "-ds", "review", "sleep", "60");
    run("link-window", "-d", "-s", "@0", "-t", "review:5");
    run("link-window", "-d", "-s", "@0", "-t", "review:8");
    const links = () =>
      run("list-windows", "-t", "review", "-F", "#{window_index}=#{window_id}");
    run("set-option", "-pt", "%0", "@project", "雪 and spaces");
    const selected = await client.panes(
      ["-s", "-t", "review", "-f", "#{@project}"],
      {
        project: "#{@project}",
        label: "#S:#I.#P",
        session: "custom",
        ["__proto__"]: "#{window_index}",
      },
    );
    expectTypeOf(selected[0].fields).toEqualTypeOf<{
      readonly project: string;
      readonly label: string;
      readonly session: string;
      readonly __proto__: string;
    }>();
    expect(selected.map((p) => p.window_index).sort()).toEqual([5, 8]);
    const eighth = selected.find((p) => p.window_index === 8)!;
    const fifth = selected.find((p) => p.window_index === 5)!;
    expect(eighth.session_id).toBe("$1");
    expect(eighth.fields).toEqual({
      project: "雪 and spaces",
      label: "review:8.0",
      session: "custom",
      ["__proto__"]: "8",
    });
    run("set-option", "-pt", "%0", "@project", "updated");
    expect(eighth.fields.project).toBe("雪 and spaces");
    const states: string[] = [];
    const view = await followPane(eighth, {
      onText: (s) => states.push(s.status),
    });
    context.onTestFinished(() => view.dispose());
    await readUntil(
      () => states.at(-1),
      (s) => s === "live",
      "slot 8 live",
    );
    await expect(eighth.unlinkWindow()).rejects.toThrow();
    expect(links()).toBe("0=@1\n5=@0\n8=@0");

    // [LAW:behavior-not-structure] A guard that checks only uniqueness
    // would now remove the link at 5 instead of refusing the old selection.
    run("unlink-window", "-t", "review:8");
    run("new-window", "-dt", "review:8", "sleep", "60");
    await readUntil(
      () => states.at(-1),
      (s) => s === "gone",
      "slot 8 gone",
    );
    await expect(followPane(eighth, () => {})).rejects.toThrow(/gone/);
    await readUntil(
      () => run("list-clients"),
      (s) => s.split("\n").length === 1,
      "both previews released",
    );
    await expect(eighth.unlinkWindow()).rejects.toThrow();
    expect(links()).toBe("0=@1\n5=@0\n8=@2");

    run("new-session", "-ds", "sibling", "-t", "review");
    await expect(fifth.unlinkWindow()).rejects.toThrow();
    expect(links()).toBe("0=@1\n5=@0\n8=@2");
    run("kill-session", "-t", "=sibling");
    await fifth.unlinkWindow();
    expect(links()).toBe("0=@1\n8=@2");
    await expect(fifth.readText()).rejects.toThrow();
    const source = (await client.panes()).find((p) => p.pane_id === "%0")!;
    await expect(source.unlinkWindow()).rejects.toMatchObject({
      name: "PaneActionError",
      reason: "unlink-refused",
    });
    expect(run("list-windows", "-t", "work", "-F", "#{window_id}")).toBe("@0");
  });

  it("observes a format on this client and reports remote coverage instead of attaching", async (context) => {
    const { client, run } = await workspace(context);
    run("new-session", "-ds", "other", "sleep", "60");
    run("link-window", "-d", "-s", "@0", "-t", "work:4");
    run("set-option", "-pt", "%0", "@state", "before");
    const local: FormatState[] = [];
    const remote: FormatState[] = [];
    const state = client.watchFormat(
      { target: "%0", format: "#{@state}" },
      (s) => local.push(s),
    );
    const other = client.watchFormat(
      { target: "%1", format: "#{@state}" },
      (s) => remote.push(s),
    );
    const value = (text: string) =>
      readUntil(
        () => local.at(-1),
        (s) => s?.status === "value" && s.value === text,
        text,
      );
    await readUntil(
      () => remote.at(-1),
      (s) => s?.status === "unavailable",
      "remote pane unavailable",
    );
    await value("before");
    run("set-option", "-pt", "%0", "@state", "after");
    await value("after");
    expect(run("list-clients", "-F", "#{session_name}")).toBe("work");
    await state.dispose();
    client.close();
    await readUntil(
      () => remote.at(-1),
      (s) => s?.status === "waiting",
      "client closed",
    );
    expect(local.at(-1)).toMatchObject({ status: "value", value: "after" });
    await other.dispose();
  });

  it("reports every pane and window in the attached session for group targets", async (context) => {
    const { client, run } = await workspace(context);
    run("rename-window", "-t", "@0", "first");
    run("split-window", "-dt", "%0", "sleep", "60");
    run("new-window", "-dt", "work:4", "-n", "second", "sleep", "60");

    const paneValues: string[] = [];
    const windowValues: string[] = [];
    const panes = client.watchFormat(
      { target: "%*", format: "#{window_name}.#{pane_index}" },
      (state) => {
        if (state.status !== "value") return;
        const { sessionId, windowId, windowIndex, paneId } = state.report;
        paneValues.push(
          `$${sessionId} @${windowId}/${windowIndex} %${paneId}: ${state.value}`,
        );
      },
    );
    const windows = client.watchFormat(
      { target: "@*", format: "#{window_name}" },
      (state) => {
        if (state.status !== "value") return;
        const { sessionId, windowId, windowIndex } = state.report;
        windowValues.push(
          `$${sessionId} @${windowId}/${windowIndex}: ${state.value}`,
        );
      },
    );
    try {
      await Promise.all([
        readUntil(
          () => paneValues,
          (values) => values.length >= 3,
          "%* reports",
        ),
        readUntil(
          () => windowValues,
          (values) => values.length >= 2,
          "@* reports",
        ),
      ]);
      expect(paneValues.sort()).toEqual([
        "$0 @0/0 %0: first.0",
        "$0 @0/0 %1: first.1",
        "$0 @1/4 %2: second.0",
      ]);
      expect(windowValues.sort()).toEqual([
        "$0 @0/0: first",
        "$0 @1/4: second",
      ]);
    } finally {
      await Promise.all([panes.dispose(), windows.dispose()]);
    }
  });

  it("delivers a preview and output lines on one selected attachment", async (context) => {
    const { client, run } = await workspace(context);
    run(
      "new-session",
      "-ds",
      "remote",
      "/bin/sh",
      "-c",
      'stty -echo; echo READY; read answer; printf "reply:%s\\nobserved tail" "$answer"; exec sleep 60',
    );
    const [selected] = await client.panes(["-t", "remote:"]);
    const states: PaneTextState[] = [];
    const lines: string[] = [];
    const view = await followPane(selected, {
      onText: (s) => states.push(s),
      onLine: ({ line }) => lines.push(line),
      onGap: () => lines.push("gap"),
    });
    const screen = (text: string) =>
      readUntil(
        () => states.at(-1),
        (s) => s?.status === "live" && s.rows.includes(text),
        text,
      );
    try {
      await screen("READY");
      expect(run("list-clients").split("\n")).toHaveLength(2);
      await selected.sendOnly("yes", { enter: true });
      await screen("observed tail");
      expect(lines).toContain("reply:yes");
      expect(lines).not.toContain("observed tail");
    } finally {
      view.dispose();
    }
    expect(lines.at(-1)).toBe("observed tail");
    await readUntil(
      () => run("list-clients"),
      (s) => s.split("\n").length === 1,
      "preview released",
    );
  });

  it("reads through renumbering but refuses a moved pane even when both old targets still exist", async (context) => {
    const { client, run } = await workspace(context);
    run(
      "new-window",
      "-dt",
      "work:4",
      "/bin/sh",
      "-c",
      "printf 'évidence'; exec sleep 60",
    );
    run("split-window", "-dt", "%1", "sleep", "60");
    const saved = (await client.panes()).find((p) => p.pane_id === "%1")!;
    expect(saved).toMatchObject({
      session_id: "$0",
      window_id: "@1",
      window_index: 4,
    });
    run("move-window", "-s", "work:4", "-t", "work:7");
    await readUntil(
      () => saved.readText(),
      (text) => text.includes("évidence"),
      "text after renumbering",
    );

    run("move-pane", "-d", "-s", "%1", "-t", "%0");
    await expect(saved.readText()).rejects.toThrow();
    expect(run("list-panes", "-t", "@1", "-F", "#{pane_id}")).toBe("%2");
    const moved = (await client.panes()).find((p) => p.pane_id === "%1")!;
    expect(moved.window_id).toBe("@0");
    expect(await moved.readText()).toContain("évidence");
    client.close();
    await expect(moved.readText()).rejects.toThrow();
  });

  it("delivers only to the selected reader and refuses broadcast, movement and disconnection", async (context) => {
    const { client, run } = await workspace(context);
    const a = rawInputCapture();
    const b = rawInputCapture();
    context.onTestFinished(a.dispose);
    context.onTestFinished(b.dispose);
    run("new-window", "-d", ...a.command);
    run("split-window", "-t", "%1", ...b.command);
    for (const target of ["%1", "%2"]) {
      await readUntil(
        () => run("display-message", "-pt", target, "#{pane_current_command}"),
        (command) => command === "cat",
        "input reader " + target,
      );
    }
    const saved = (await client.panes()).find((p) => p.pane_id === "%1")!;
    await saved.sendOnly("yes 雪", { enter: true });
    run("set-option", "-wt", "@1", "synchronize-panes", "on");
    await expect(
      saved.sendOnly("blocked", { enter: true }),
    ).rejects.toMatchObject({
      name: "PaneActionError",
      reason: "input-refused",
    });
    await client.exec(["send-keys", "-t", saved.pane_id, "-l", "--", "native"]);
    run("set-option", "-wt", "@1", "synchronize-panes", "off");
    run("move-pane", "-d", "-s", "%1", "-t", "%0");
    await expect(saved.sendOnly("moved")).rejects.toThrow();
    const moved = (await client.panes()).find((p) => p.pane_id === "%1")!;
    client.close();
    await expect(moved.sendOnly("closed")).rejects.toThrow();

    // [LAW:no-ambient-temporal-coupling] A later delimiter on each pty
    // establishes which bytes reached that reader before the refusals ended.
    run("send-keys", "-t", "%1", "-l", "!");
    run("send-keys", "-t", "%2", "-l", "?");
    await readUntil(a.hex, (h) => h.endsWith("21"), "first reader delimiter");
    await readUntil(b.hex, (h) => h.endsWith("3f"), "second reader delimiter");
    expect(a.hex()).toBe(hexBytes(Buffer.from("yes 雪\rnative!")));
    expect(b.hex()).toBe(hexBytes(Buffer.from("native?")));
  });

  it("borrows an attachment for a live remote preview and releases just that client", async (context) => {
    const { client, run } = await workspace(context);
    run(
      "new-session",
      "-ds",
      "remote",
      "/bin/sh",
      "-c",
      'stty -echo; echo READY; read answer; echo "reply:$answer"; exec sleep 60',
    );
    const remote = (await client.panes()).find((p) => p.session_id === "$1")!;
    const clients = () =>
      run("list-clients", "-F", "#{session_name}").split("\n").sort();
    expect(clients()).toEqual(["work"]);
    const states: PaneTextState[] = [];
    const live = (text: string) =>
      readUntil(
        () => states.at(-1),
        (state) => state?.status === "live" && state.rows.includes(text),
        text,
      );
    const preview = await followPane(remote, (state) => states.push(state));
    try {
      await live("READY");
      expect(clients()).toEqual(["remote", "work"]);
      await remote.sendOnly("yes", { enter: true });
      await live("reply:yes");
    } finally {
      preview.dispose();
    }
    expect(
      await readUntil(clients, (rows) => rows.length === 1, "preview released"),
    ).toEqual(["work"]);
    expect(await client.exec("display-message -p '#{session_name}'")).toEqual([
      "work",
    ]);
  });
});

describe.skipIf(!canRetain)("retained pane launches", () => {
  it("refuses a retained exit after the pane moves and the old window survives", async (context) => {
    const { client, run } = await workspace(context);
    const task = await client.launch({
      session: "$0",
      directory: "/",
      command: ["/bin/sh", "-c", "exit 23"],
    });
    const exit = { kind: "status", status: 23 };
    await expect(task.waitForPaneExit()).resolves.toEqual(exit);
    run("split-window", "-d", "-t", task.pane_id, "sleep", "60");
    run("move-pane", "-d", "-s", task.pane_id, "-t", "%0");
    const moved = (await client.panes()).find(
      (p) => p.pane_id === task.pane_id,
    )!;
    expect(moved.window_id).not.toBe(task.window_id);
    await expect(moved.waitForPaneExit()).resolves.toEqual(exit);
    await expect(task.waitForPaneExit()).rejects.toMatchObject({
      reason: "unresolved",
    });
  });

  it("launches on the original session and server when another project has identical IDs", async (context) => {
    const first = await workspace(context);
    const second = await workspace(context);
    const [choice] = await first.client.panes(["-a"], { session: "#S" });
    const [other] = await second.client.panes();
    expect(choice.pane_id).toBe(other.pane_id);
    expect(choice.session_id).toBe(other.session_id);
    first.run("set-environment", "-t", "work", "SOURCE", "first");
    first.run("new-session", "-ds", "another", "sleep", "60");
    await first.client.exec(["switch-client", "-t", "another"]);
    const program = {
      directory: checkout(context),
      command: [
        "/bin/sh",
        "-c",
        'echo "$SOURCE:$1"',
        "sh",
        "literal $HOME",
      ] as const,
    };
    await expect(
      // @ts-expect-error A checked target cannot have a second session.
      choice.launch({ ...program, session: "another" }),
    ).rejects.toThrow();
    // @ts-expect-error A copy cannot issue a launch.
    await expect({ ...choice }.launch(program)).rejects.toThrow();
    const job = await choice.launch(program);
    expect(job.session_id).toBe(choice.session_id);
    expect(await job.waitForPaneExit()).toEqual({ kind: "status", status: 0 });
    expect(await job.readText({ history: "all" })).toContain(
      "first:literal $HOME",
    );
    first.client.close();
    await expect(choice.launch(program)).rejects.toThrow();
    expect(await second.client.panes()).toHaveLength(1);
  });

  it("rediscovers an immediate failure through both links after the launching client closes", async (context) => {
    const { run, client, attach } = await workspace(context);
    const directory = checkout(context);
    run("new-session", "-ds", "review", "sleep", "60");
    run("set-environment", "-t", "work", "RESULT", "0");
    run("set-environment", "-t", "review", "RESULT", "23");
    const words = ["", "-n", "two words", "$HOME", "it's ; #{pane_id}", "雪"];
    const command = [
      process.execPath,
      "-e",
      "console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)])); process.exitCode = Number(process.env.RESULT)",
      "--",
      ...words,
    ] as const;
    const success = await client.launch({
      session: "$0",
      directory,
      command,
    });
    const failure = await client.launch({
      session: "=review",
      directory,
      command,
    });
    await expect(success.waitForPaneExit()).resolves.toEqual({
      kind: "status",
      status: 0,
    });
    await expect(failure.waitForPaneExit()).resolves.toEqual({
      kind: "status",
      status: 23,
    });
    run("link-window", "-d", "-s", failure.window_id, "-t", "work:9");
    client.close();

    const observer = await attach();
    const found = await observer.panes();
    const failures = found.filter(
      (p) => p.exit?.kind === "status" && p.exit.status !== 0,
    );
    expect(failures.map((p) => p.session_id).sort()).toEqual(["$0", "$1"]);
    for (const pane of failures) {
      expect(pane).toMatchObject({
        window_id: failure.window_id,
        pane_id: failure.pane_id,
        exit: { kind: "status", status: 23 },
      });
      expect(await pane.readText({ history: "all" })).toContain(
        JSON.stringify([directory, ...words]),
      );
    }
    expect(found.find((p) => p.pane_id === success.pane_id)?.exit).toEqual({
      kind: "status",
      status: 0,
    });
    await observer.exec(["kill-window", "-t", failure.window_id]);
    await expect(failures[0].readText()).rejects.toThrow();
  });

  it("reports the signal from tmux without converting it to a status", async (context) => {
    const { client, run } = await workspace(context);
    const pane = await client.launch({
      session: "work",
      directory: "/",
      command: ["/bin/sh", "-c", "kill -TERM $$"],
    });
    const exit = await pane.waitForPaneExit();
    const signal = run(
      "display-message",
      "-pt",
      pane.pane_id,
      "#{pane_dead_signal}",
    );
    expect(signal).not.toBe("");
    expect(exit).toEqual({ kind: "signal", signal });
    expect(
      (await client.panes()).find((p) => p.pane_id === pane.pane_id)?.exit,
    ).toEqual(exit);
  });

  it("rejects relative paths and retains a missing directory diagnostic before the program can run", async (context) => {
    const { client } = await workspace(context);
    const directory = checkout(context);
    const marker = join(directory, "executed");
    const options = {
      session: "work",
      command: ["/usr/bin/touch", marker],
    } as const;
    await expect(
      client.launch({ ...options, directory: "relative" }),
    ).rejects.toThrow();
    expect(await client.panes()).toHaveLength(1);
    const failed = await client.launch({
      ...options,
      directory: join(directory, "missing"),
    });
    const exit = await failed.waitForPaneExit();
    expect(exit.kind === "status" && exit.status > 0).toBe(true);
    expect(await failed.readText({ history: "all" })).toContain("missing");
    expect(existsSync(marker)).toBe(false);
  });

  it("cancels one wait and refuses the lost review link while the original wait continues", async (context) => {
    const { client, run } = await workspace(context);
    const task = await client.launch({
      session: "work",
      directory: "/",
      command: [
        "/bin/sh",
        "-c",
        'echo READY; read answer; echo "reply:$answer"; exit 7',
      ],
    });
    await readUntil(
      () => task.readText(),
      (text) => text.includes("READY"),
      "task waiting for input",
    );
    expect(task.exit).toBeUndefined();
    expect(task.process.state).toBe("running");
    run("new-session", "-ds", "review", "sleep", "60");
    run("link-window", "-d", "-s", task.window_id, "-t", "review:4");
    const review = (await client.panes()).find(
      (p) => p.session_id === "$1" && p.pane_id === task.pane_id,
    )!;
    expect(review.pane_current_path).toBe("/");
    expect(review.pane_current_command).toMatch(/\S/);
    const stop = new AbortController();
    const cancelled = task.waitForPaneExit({ signal: stop.signal });
    const original = task.waitForPaneExit();
    const stale = expect(review.waitForPaneExit()).rejects.toThrow();
    stop.abort();
    await expect(cancelled).rejects.toBe(stop.signal.reason);
    await review.unlinkWindow();
    await task.sendOnly("ok", { enter: true });
    await stale;
    expect(await original).toEqual({ kind: "status", status: 7 });
    expect(await task.readText()).toContain("reply:ok");
  });

  it("reports the confirmed creation when a hook removes the new window before setup", async (context) => {
    const { client, run } = await workspace(context);
    run("set-hook", "-t", "work", "after-new-window", "kill-window -t @1");
    const failed = client.launch({
      session: "work",
      directory: "/",
      command: ["sleep", "60"],
    });
    await expect(failed).rejects.toBeInstanceOf(PaneLaunchError);
    await expect(failed).rejects.toMatchObject({
      created: { session_id: "$0", window_id: "@1", pane_id: "%1" },
    });
    expect(run("list-panes", "-aF", "#{pane_id}")).toBe("%0");
  });

  it.skipIf(version && meetsTmuxVersion(version, RESPAWN_PANE_MIN_VERSION))(
    "reports the running pane when a hook removes its temporary neighbor before cleanup",
    async (context) => {
      const { client, run } = await workspace(context);
      run("set-hook", "-t", "work", "after-split-window", "kill-pane -t %1");
      const failed = client.launch({
        session: "work",
        directory: "/",
        command: ["sleep", "60"],
      });
      await expect(failed).rejects.toBeInstanceOf(PaneLaunchError);
      await expect(failed).rejects.toMatchObject({
        created: { session_id: "$0", window_id: "@1", pane_id: "%2" },
      });
      expect(
        run("list-panes", "-t", "@1", "-F", "#{pane_id} #{pane_dead}"),
      ).toBe("%2 0");
    },
  );
});

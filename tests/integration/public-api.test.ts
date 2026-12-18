import {
  followPane,
  watchPaneText,
  type PaneTextState,
} from "@promptctl/tmux-control-mode-js/pane-text";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  TmuxClient,
  WatcherOptions,
} from "@promptctl/tmux-control-mode-js";
import {
  PaneAction,
  setPaneAction,
  setFlags,
  clearFlags,
  currentLocation,
  uniquePanes,
  paneLocations,
  inspectPane,
  waitForPaneExit,
  readPaneText,
  readServer,
  watchServer,
  type ObservedSession,
  type PaneSelection,
  type ServerState,
  connect,
  connectWatcher,
  selectSession,
  listPanes,
  pressKey,
  sendKeys,
  sendToPaneOnly,
  newWindow,
  startCommand,
  closeWindow,
  unlinkWindow,
  checkTmuxVersion,
  RETAIN_EXIT_MIN_VERSION,
  RESPAWN_PANE_MIN_VERSION,
  UnsupportedTmuxVersionError,
  listWindows,
} from "@promptctl/tmux-control-mode-js";
import {
  readServer as browserRead,
  startCommand as browserCommand,
  unlinkWindow as browserUnlink,
  respawnPane,
  pressKey as browserKey,
  sendToPaneOnly as browserInput,
  focusPane,
  splitPane,
  resizePane,
  resizeWindow,
  renameSession,
  renameWindow,
  closePane,
  capturePane,
  readFormat,
  readFormats,
  watchFormat,
  paneScope,
  windowScope,
  selectWindow,
  selectPane,
} from "@promptctl/tmux-control-mode-js/browser";
import {
  uniqueSocket,
  tmux,
  readUntil,
  rawInputCapture,
  hexBytes,
} from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";

describe.skipIf(process.env.TMUX_INTEGRATION !== "1")(
  "public API on a private server",
  () => {
    let socketPath: string;
    let client: TmuxClient;
    const canRetain = async () =>
      (await checkTmuxVersion(client, RETAIN_EXIT_MIN_VERSION)).kind ===
      "meets";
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

    it("delivers an answer only to the saved pane and refuses changed targets", async ({
      onTestFinished,
    }) => {
      const a = rawInputCapture();
      const b = rawInputCapture();
      onTestFinished(a.dispose);
      onTestFinished(b.dispose);
      run("new-window", "-d", ...a.command);
      run("split-window", "-t", "%1", ...b.command);
      // The active pane stays unsynchronized while both readers opt in.
      run("split-window", "-t", "%2", "sleep 60");
      for (const pane of ["%1", "%2"]) {
        await readUntil(
          () =>
            run("display-message", "-p", "-t", pane, "#{pane_current_command}"),
          (value) => value === "cat",
          "raw reader",
        );
      }
      run("new-session", "-ds", "review", "sleep 60");
      run("link-window", "-d", "-s", "@1", "-t", "review:2");
      const watcher = await connectWatcher({ socketPath, targetSession: 0 });
      onTestFinished(() => watcher.close());
      const links = paneLocations(await readServer(watcher), 1);
      const hit = links.find((p) => p.sessionId === 0)!;
      const review = links.find((p) => p.sessionId === 1)!;
      const text = "雪; #{pane_id} Enter\x03";
      await browserInput(hit, text);
      await expect(
        sendToPaneOnly(hit, "\ud83d", { enter: true }),
      ).rejects.toThrow(/Unicode/);
      await sendToPaneOnly(hit, "yes", { enter: true });
      for (const pane of ["%1", "%2"])
        run("set-option", "-p", "-t", pane, "synchronize-panes", "on");
      await expect(
        sendToPaneOnly(hit, "blocked", { enter: true }),
      ).rejects.toThrow(/synchronized/);
      await sendToPaneOnly(hit, "");
      for (const pane of ["%1", "%2"]) {
        expect(
          run("display-message", "-p", "-t", pane, "#{pane_synchronized}"),
        ).toBe("1");
        run("set-option", "-p", "-t", pane, "synchronize-panes", "off");
      }
      run("copy-mode", "-t", "%1");
      await expect(sendToPaneOnly(hit, "", { enter: true })).rejects.toThrow();
      run("send-keys", "-X", "-t", "%1", "cancel");
      await unlinkWindow(review);
      await expect(sendToPaneOnly(review, "unlinked")).rejects.toThrow();
      run("move-pane", "-d", "-s", "%1", "-t", "%0");
      await expect(sendToPaneOnly(hit, "moved")).rejects.toThrow();
      const [live] = paneLocations(await readServer(watcher), 1);
      watcher.close();
      await expect(sendToPaneOnly(live, "closed")).rejects.toThrow(
        /original watcher/,
      );
      // Wait for a later byte on each pty before asserting absence.
      await sendKeys(client, 1, "!");
      await sendKeys(client, 2, "?");
      await readUntil(a.hex, (h) => h.endsWith("21"), "first delimiter");
      await readUntil(b.hex, (h) => h.endsWith("3f"), "second delimiter");
      expect(a.hex()).toBe(hexBytes(Buffer.from(text + "yes\r!")));
      expect(b.hex()).toBe("3f");
    });

    it("sends literal input and named keys without changing selection", async () => {
      run("new-window", "-d", "stty raw -echo; printf READY; exec cat");
      await readUntil(
        () => readPaneText(client, 1),
        (s) => s.includes("READY"),
        "receiver ready",
      );
      const bytes: Buffer[] = [];
      const stop = client.attachBytesSink(
        { write: (e) => bytes.push(Buffer.from(e.data)), end() {} },
        { scope: paneScope(1) },
      );
      try {
        await sendKeys(client, 1, "Enter");
        await browserKey(client, 1, "Enter");
        await pressKey(client, 1, "Ctrl+C");
        await pressKey(client, 1, "Up");
        await expect(pressKey(client, 1, "Unknown" as "Up")).rejects.toThrow();
        await expect(pressKey(client, 99, "Escape")).rejects.toThrow();
        await readUntil(
          () => Buffer.concat(bytes).toString(),
          (s) => s.endsWith("\x1b[A"),
          "navigation key",
        );
        expect(Buffer.concat(bytes).toString()).toBe("Enter\r\x03\x1b[A");
        expect(await current()).toBe("$0 @0 %0");
        expect((await readPaneText(client, 0)).trim()).toBe("");
      } finally {
        stop();
      }
    });
    it("searches wrapped text in a different session without changing selection", async () => {
      run(
        "new-session",
        "-d",
        "-s",
        "tiny",
        "-x",
        "8",
        "-y",
        "4",
        "printf 'old\\nolder\\nprior\\n\\033[31mcafé-abcdefgh\\033[0m\\nend\\n'; sleep 20",
      );
      await readUntil(
        () => readPaneText(client, 1),
        (text) => text.includes("end"),
        "missing text",
      );
      expect(await readPaneText(client, 1)).toBe("café-abcdefgh\nend\n");
      expect(await readPaneText(client, 1, { joinWrapped: false })).toBe(
        "café-abc\ndefgh\nend\n",
      );
      expect(await readPaneText(client, 1, { history: 1 })).toBe(
        "prior\ncafé-abcdefgh\nend\n",
      );
      expect(await readPaneText(client, 1, { history: "all" })).toContain(
        "old\nolder\nprior",
      );
      expect(await current()).toBe("$0 @0 %0");
      await expect(readPaneText(client, 9999)).rejects.toThrow();
    });
    it("reads without borrowing the connection beyond the reply", async () => {
      const state = await readServer(client);
      expect(state).toMatchObject({
        status: "current",
        sessionId: 0,
        sessions: [{ id: 0, windows: [{ id: 0, panes: [{ id: 0 }] }] }],
      });
      expect(await browserRead(client)).toEqual(state);
      expect(await current()).toBe("$0 @0 %0");
    });
    it("identifies concurrent splits and acts on them even after renaming and linking", async () => {
      const [left, lower] = await Promise.all([
        splitPane(client, {
          paneId: 0,
          orientation: "horizontal",
          command: "printf left; sleep 60",
        }),
        splitPane(client, {
          paneId: 0,
          orientation: "vertical",
          command: "printf lower; sleep 60",
        }),
      ]);
      for (const [id, marker] of [
        [left.paneId, "left"],
        [lower.paneId, "lower"],
      ] as const) {
        await readUntil(
          async () =>
            new TextDecoder().decode((await capturePane(client, id)).bytes),
          (text) => text.includes(marker),
          marker,
        );
      }
      expect(await current()).toBe("$0 @0 %0");
      await resizeWindow(client, 0, { cols: 110, rows: 38 });
      await resizePane(client, left.paneId, { cols: 32 });
      await renameWindow(client, 0, "-it's #S");
      await renameSession(client, 0, "team's space");
      expect(await listWindows(client)).toMatchObject([
        {
          windowName: "-it's #S",
          sessionName: "team's space",
          width: 110,
          height: 38,
        },
      ]);
      expect(
        (await listPanes(client)).find((p) => p.paneId === left.paneId)?.width,
      ).toBe(32);
      await closePane(client, lower.paneId);
      expect(await listPanes(client)).toHaveLength(2);
      const other = await newWindow(client, {
        sessionId: 0,
        command: "sleep 60",
      });
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("link-window", "-d", "-s", "@" + other.windowId, "-t", "other:4");
      const links = async () =>
        (await listWindows(client)).filter(
          (w) => w.windowId === other.windowId,
        );
      expect(await links()).toHaveLength(2);
      await closeWindow(client, other.windowId);
      expect(await links()).toHaveLength(0);
    });

    it("previews the original job on demand while watching a different session", async ({
      skip,
      onTestFinished,
    }) => {
      if (!(await canRetain())) return skip();
      run("new-session", "-ds", "other", "sleep 60");
      const watcher = await connectWatcher({ socketPath, targetSession: 1 });
      onTestFinished(() => watcher.close());
      const baseline = attachments();
      const job = await browserCommand(watcher, {
        sessionId: 0,
        command: 'echo RUNNING; read answer; echo "done:$answer"; exit 23',
      });
      expect(attachments()).toEqual(baseline);
      const states: PaneTextState[] = [];
      const onText = (s: PaneTextState) => states.push(s);
      // @ts-expect-error A spread copy has no implicit preview source.
      await expect(followPane({ ...job }, { onText })).rejects.toThrow(
        /plain pane/,
      );
      const preview = await followPane(job, { onText });
      try {
        await readUntil(
          () => states.at(-1),
          (s) => s?.status === "live" && s.rows.includes("RUNNING"),
          "direct preview",
        );
        expect(attachments()).toEqual(["other", "work", "work"]);
        expect((await readServer(watcher)).sessionId).toBe(1);
      } finally {
        preview.dispose();
      }
      const released = () =>
        readUntil(
          attachments,
          (n) => n.length === baseline.length,
          "preview released",
        );
      expect(await released()).toEqual(baseline);
      await sendToPaneOnly(job, "yes", { enter: true });
      expect(await job.wait()).toEqual({ kind: "status", status: 23 });
      expect(await job.readText()).toContain("done:yes");
      expect(attachments()).toEqual(baseline);
      const review = await job.linkWindow(1);
      await unlinkWindow(job);
      await expect(followPane(job, { onText })).rejects.toThrow(/gone/);
      expect(await released()).toEqual(baseline);
      expect(paneLocations(await readServer(watcher), job.paneId)).toEqual([
        review,
      ]);
      watcher.close();
      await expect(followPane(review, { onText })).rejects.toThrow(
        /original watcher/,
      );
      await closeWindow(client, job.windowId);
    });

    it("shares a job for review and removes only the returned link", async ({
      skip,
      onTestFinished,
    }) => {
      if (!(await canRetain())) return skip();
      run("new-session", "-ds", "review", "sleep 60");
      const watcher = await connectWatcher({ socketPath, targetSession: 0 });
      onTestFinished(() => watcher.close());
      const focus = () =>
        run("list-sessions", "-F", "#{session_id}:#{window_id}.#{pane_id}");
      const before = focus();
      const job = await startCommand(watcher, {
        sessionId: 0,
        command: 'echo READY; read answer; echo "reply:$answer"; exit 17',
      });
      const pid = (id: number) =>
        run(
          "display-message",
          "-p",
          "-t",
          `$${id}:@${job.windowId}.%${job.paneId}`,
          "#{pane_pid}",
        );
      const original = pid(0);
      expect(Number(original)).toBeGreaterThan(0);
      const refuse = async (id: number) => {
        const inventory = links();
        await expect(job.linkWindow(id)).rejects.toThrow();
        expect(links()).toBe(inventory);
      };
      await refuse(99);
      run("new-session", "-ds", "group", "-t", "review");
      await refuse(1);
      run("kill-session", "-t", "=group");
      const shared: PaneSelection = await job.linkWindow(1);
      expect(shared).toEqual({
        sessionId: 1,
        windowId: job.windowId,
        paneId: job.paneId,
      });
      await refuse(1);
      expect(pid(1)).toBe(original);
      expect(focus()).toBe(before);
      const states: PaneTextState[] = [];
      const view = await followPane(shared, { onText: (s) => states.push(s) });
      try {
        await readUntil(
          () => states.at(-1),
          (s) => s?.status === "live" && s.rows.includes("READY"),
          "same job",
        );
      } finally {
        view.dispose();
      }
      await unlinkWindow(shared);
      expect(focus()).toBe(before);
      expect(pid(0)).toBe(original);
      expect(
        paneLocations(await readServer(watcher), job.paneId).map(
          (p) => p.sessionId,
        ),
      ).toEqual([0]);
      await sendKeys(client, job.paneId, "yes\r");
      expect(await job.wait()).toEqual({ kind: "status", status: 17 });
      expect(await job.readText()).toContain("reply:yes");
      await job.closeWindow();
    });

    it("refuses to share after losing the launch link or moving the job pane", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      run("new-session", "-ds", "review", "sleep 60");
      run("new-session", "-ds", "other", "sleep 60");
      const job = await browserCommand(client, {
        sessionId: 0,
        command: "sleep 60",
      });
      const shared = await job.linkWindow(1);
      // @ts-expect-error A portable run needs an explicit preview source.
      await expect(followPane(job, { onText() {} })).rejects.toThrow(
        /plain pane/,
      );
      // @ts-expect-error A portable connection did not issue a watcher selection.
      await expect(unlinkWindow(shared)).rejects.toThrow(/selection/);
      await unlinkWindow(client, job);
      const before = links();
      await expect(job.linkWindow(2)).rejects.toThrow();
      expect(links()).toBe(before);
      run("link-window", "-d", "-s", "@" + job.windowId, "-t", "work:");
      run("split-window", "-d", "-t", "%" + job.paneId, "sleep 60");
      run("move-pane", "-d", "-s", "%" + job.paneId, "-t", "%0");
      const moved = links();
      await expect(job.linkWindow(2)).rejects.toThrow();
      expect(links()).toBe(moved);
    });

    it("retains immediate success and failure without changing a neighbor or focus", async () => {
      if (!(await canRetain())) {
        await expect(
          newWindow(client, { sessionId: 0, keepOnExit: "always" }),
        ).rejects.toBeInstanceOf(UnsupportedTmuxVersionError);
        expect(await listWindows(client)).toHaveLength(1);
        return;
      }
      const neighbor = () =>
        run("show-options", "-pAv", "-t", "%0", "remain-on-exit");
      const before = neighbor();
      const focus = await current();
      for (const status of [0, 23]) {
        const job = await startCommand(client, {
          sessionId: 0,
          command: `echo early-message; i=0; while [ "$i" -lt 100 ]; do echo line; i=$((i+1)); done; exit ${status}`,
        });
        const { paneId } = job;
        expect(await job.wait()).toEqual({ kind: "status", status });
        const exit = (await inspectPane(client, paneId)).exit;
        expect(exit).toEqual({
          kind: "status",
          status,
        });
        expect(await waitForPaneExit(client, paneId)).toEqual(exit);
        expect(await readPaneText(client, paneId)).not.toContain(
          "early-message",
        );
        expect(await job.readText()).toContain("early-message");
        expect(await current()).toBe(focus);
        expect(neighbor()).toBe(before);
        await job.closeWindow();
        await expect(inspectPane(client, paneId)).rejects.toThrow();
        await expect(waitForPaneExit(client, paneId)).rejects.toThrow();
      }
    });

    it("uses the requested session's environment when the new window is linked", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      run("new-session", "-d", "-s", "linked", "-t", "work");
      run("set-environment", "-t", "work", "LAUNCH_STATUS", "42");
      run("set-environment", "-t", "linked", "LAUNCH_STATUS", "17");
      const before = await current();
      const job = await newWindow(client, {
        sessionId: 1,
        keepOnExit: "always",
        command: 'exit "$LAUNCH_STATUS"',
      });
      expect(
        await waitForPaneExit(client, job.paneId, {
          signal: AbortSignal.timeout(5000),
        }),
      ).toEqual({ kind: "status", status: 17 });
      expect(await current()).toBe(before);
      await closeWindow(client, job.windowId);
    });

    it("keeps the launched pane when a hook makes a different pane active", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      run(
        "set-hook",
        "-t",
        "work",
        "after-new-window",
        "split-window 'sleep 60'",
      );
      // Yield the command queue so tmux can reap the child before the
      // split returns. A later untargeted set-option can hit %0 instead.
      run("set-hook", "-t", "work", "after-split-window", "run-shell -d 0.1");
      const before = await current();
      const { paneId, windowId } = await newWindow(client, {
        sessionId: 0,
        command: "exit 23",
        keepOnExit: "always",
      });
      expect(
        await waitForPaneExit(client, paneId, {
          signal: AbortSignal.timeout(5000),
        }),
      ).toEqual({ kind: "status", status: 23 });
      expect(
        run(
          "list-panes",
          "-t",
          "@" + windowId,
          "-F",
          "#{pane_id} #{remain-on-exit}",
        ).split("\n"),
      ).toEqual(["%" + paneId + " on", expect.stringMatching(/^%\d+ off$/)]);
      expect(run("show-options", "-pAv", "-t", "%0", "remain-on-exit")).toBe(
        "off",
      );
      expect(await current()).toBe(before);
      await closeWindow(client, windowId);
    });

    it("keeps only failures with either failure-only spelling", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      for (const mode of [
        { keepOnExit: "failed" as const },
        { keepOnFailure: true },
      ]) {
        const success = await newWindow(client, {
          sessionId: 0,
          command: "exit 0",
          ...mode,
        });
        await readUntil(
          () => listPanes(client),
          (ps) => ps.every((p) => p.paneId !== success.paneId),
          "successful window removed",
        );
      }
      const failed = await newWindow(client, {
        sessionId: 0,
        command: "exit 23",
        keepOnExit: "failed",
      });
      expect(await waitForPaneExit(client, failed.paneId)).toEqual({
        kind: "status",
        status: 23,
      });
      await closeWindow(client, failed.windowId);
    });

    it("canceling a wait leaves another waiter and the running pane alone", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      const job = await browserCommand(client, {
        sessionId: 0,
        command: [
          "sh",
          "-c",
          'read answer; echo "$1"; exit 3',
          "test",
          "cost $5; literal",
        ],
      });
      const { paneId, windowId } = job;
      const cancel = new AbortController();
      const first = job.wait({ signal: cancel.signal });
      const second = job.wait({
        signal: AbortSignal.timeout(5000),
      });
      cancel.abort();
      await expect(first).rejects.toBe(cancel.signal.reason);
      expect((await inspectPane(client, paneId)).status.state).toBe("running");
      await pressKey(client, paneId, "Enter");
      await expect(second).resolves.toEqual({ kind: "status", status: 3 });
      run("new-session", "-ds", "mirror", "sleep 60");
      run("link-window", "-d", "-s", "@" + windowId, "-t", "mirror:4");
      expect(await job.readText()).toContain("cost $5; literal");
      expect(paneLocations(await readServer(client), paneId)).toHaveLength(2);
      await job.closeWindow();
      expect(paneLocations(await readServer(client), paneId)).toHaveLength(0);
    });

    it("requires the checkout before the first command effect and retains failures", async ({
      skip,
    }) => {
      if (!(await canRetain())) return skip();
      const path = realpathSync(
        mkdtempSync(join(tmpdir(), "a ' $ #{pane_id}-")),
      );
      const marker = join(path, "ran");
      try {
        for (const command of [
          ["/usr/bin/touch", marker],
          'touch "$MARKER"',
        ] as const) {
          const failed = await startCommand(client, {
            sessionId: 0,
            command,
            environment: { MARKER: marker },
            requireCwd: join(path, "missing"),
          });
          const exit = await failed.wait();
          expect(exit.kind === "status" && exit.status > 0).toBe(true);
          expect(existsSync(marker)).toBe(false);
          expect(await failed.readText()).toContain("missing");
          await failed.closeWindow();
          await expect(inspectPane(client, failed.paneId)).rejects.toThrow();
        }
        const args = ["", "a=b", "-n", "$HOME", "a ' ; #{pane_id}"];
        const job = await browserCommand(client, {
          sessionId: 0,
          requireCwd: path,
          environment: { IFS: "literal" },
          command: [
            process.execPath,
            "-e",
            "console.log(JSON.stringify([process.cwd(),process.env.PWD,process.env.IFS,...process.argv.slice(1)]))",
            "--",
            ...args,
          ],
        });
        expect(await job.wait()).toEqual({ kind: "status", status: 0 });
        expect(await job.readText()).toContain(
          JSON.stringify([path, path, "literal", ...args]),
        );
        await job.closeWindow();
        run("set-option", "-t", "work", "default-shell", "/bin/bash");
        const shell = await startCommand(client, {
          sessionId: 0,
          requireCwd: path,
          command: 'pwd -P && printenv build-id && touch "$MARKER"',
          environment: { MARKER: marker, "build-id": "from-editor" },
        });
        expect(await shell.wait()).toEqual({ kind: "status", status: 0 });
        expect(await shell.readText()).toContain(path + "\nfrom-editor");
        expect(existsSync(marker)).toBe(true);
        await shell.closeWindow();
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    });

    it("passes literal program words through windows, splits and retained respawns", async () => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "literal-")));
      const program = join(cwd, "tool's $HOME");
      // [LAW:behavior-not-structure] Report what reached the process, including
      // the difference between no argument and one empty argument.
      writeFileSync(
        program,
        `#!/usr/bin/env node
console.log(JSON.stringify([process.cwd(),process.env.IFS,...process.argv.slice(2)]))
if(process.env.HOLD_OPEN==="1")process.stdin.resume()
else process.exitCode=Number(process.env.RESULT)
`,
        { mode: 0o755 },
      );
      const args = [
        "two words",
        "$HOME",
        "it's here",
        "",
        "-k",
        ";",
        "end;",
        "a\\nb",
        "雪",
        "#{pane_id}",
      ];
      const environment = { IFS: "literal", HOLD_OPEN: "1" };
      const verify = async (paneId: number, words: string[]) => {
        const expected = JSON.stringify([cwd, "literal", ...words]);
        await readUntil(
          () => readPaneText(client, paneId, { history: "all" }),
          (text) => text.split("\n").includes(expected),
          "literal process inputs",
        );
      };
      try {
        const win = await newWindow(client, {
          sessionId: 0,
          command: [program, ...args],
          environment,
          cwd,
        });
        await verify(win.paneId, args);
        const split = await splitPane(client, {
          paneId: win.paneId,
          orientation: "vertical",
          command: [program],
          environment,
          cwd,
        });
        await verify(split.paneId, []);
        await closeWindow(client, win.windowId);
        if (await canRetain()) {
          const retained = await newWindow(client, {
            sessionId: 0,
            command: [program, ...args],
            environment: { IFS: "literal", HOLD_OPEN: "0", RESULT: "0" },
            cwd,
            keepOnExit: "always",
          });
          const { paneId } = retained;
          await expect(waitForPaneExit(client, paneId)).resolves.toEqual({
            kind: "status",
            status: 0,
          });
          await verify(paneId, args);
          if (
            (await checkTmuxVersion(client, RESPAWN_PANE_MIN_VERSION)).kind ===
            "meets"
          ) {
            await respawnPane(client, paneId, {
              command: [program, ""],
              environment: { IFS: "literal", HOLD_OPEN: "0", RESULT: "9" },
              cwd,
            });
            await expect(waitForPaneExit(client, paneId)).resolves.toEqual({
              kind: "status",
              status: 9,
            });
            await verify(paneId, [""]);
          }
          await closeWindow(client, retained.windowId);
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it("keeps a failing program's diagnostic or refuses before allocating", async () => {
      const supported = await canRetain();
      const result = newWindow(client, {
        sessionId: 0,
        command: "echo failed-launch; exit 7",
        keepOnFailure: true,
      });
      if (!supported) {
        await expect(result).rejects.toBeInstanceOf(
          UnsupportedTmuxVersionError,
        );
        expect(await listWindows(client)).toHaveLength(1);
        return;
      }
      const { paneId, windowId } = await result;
      await expect(waitForPaneExit(client, paneId)).resolves.toEqual({
        kind: "status",
        status: 7,
      });
      expect(await listPanes(client)).toContainEqual(
        expect.objectContaining({ paneId, process: { state: "dead" } }),
      );
      expect(
        new TextDecoder().decode((await capturePane(client, paneId)).bytes),
      ).toContain("failed-launch");
      expect(await inspectPane(client, paneId)).toEqual({
        status: { state: "dead" },
        exit: { kind: "status", status: 7 },
      });
      await closeWindow(client, windowId);
      await expect(inspectPane(client, paneId)).rejects.toThrow();
    });

    it("reports missing targets and restores even empty unchanged values through links", async () => {
      run("split-window", "-d", "-t", "%0", "sleep 60");
      run("new-session", "-d", "-s", "other", "sleep 60");
      const watches: ReturnType<typeof watchFormat>[] = [];
      function follow(
        target: ReturnType<typeof paneScope> | ReturnType<typeof windowScope>,
      ) {
        const query = { target, format: "#{@empty}" };
        let status = "";
        watches.push(
          watchFormat(client, query, (s) => {
            status = s.status === "value" ? "value " + s.value : s.status;
          }),
        );
        return async (expected: string) => {
          await readUntil(
            () => status,
            (s) => s === expected,
            "wanted " + expected,
            3500,
          );
          if (expected === "unavailable")
            await expect(readFormat(client, query)).rejects.toThrow();
          else expect(await readFormat(client, query)).toBe("");
        };
      }
      try {
        const pane = follow(paneScope(1)),
          win = follow(windowScope(0));
        await Promise.all([pane("value "), win("value ")]);
        await selectSession(client, 1);
        await Promise.all([pane("unavailable"), win("unavailable")]);
        run("link-window", "-d", "-s", "@0", "-t", "other:4");
        await Promise.all([pane("value "), win("value ")]);
        run("unlink-window", "-t", "other:4");
        await pane("unavailable");
        await selectSession(client, 0);
        await pane("value ");
        await closePane(client, 1);
        await pane("unavailable");
        await follow(paneScope(1))("unavailable");
        await win("value ");
      } finally {
        await Promise.all(watches.map((w) => w.dispose()));
      }
      expect(await current()).toBe("$0 @0 %0");
    }, 20000);
    it("reads and watches the same text and keeps named fields separate", async () => {
      run("split-window", "-d", "-t", "%0", "sleep 60");
      const text = "café's \\ \trow\nnext\r";
      run("set-option", "-p", "-t", "%1", "@label", text);
      const target = paneScope(1);
      const query = {
        target,
        format: "25% off %Y #{pane_id} } it's #{@label}",
      };
      const seen: string[] = [];
      const live = watchFormat(client, query, (s) => {
        if (s.status === "value") seen.push(s.value);
      });
      try {
        const value = await readFormat(client, query);
        expect(value).toBe("25% off %Y %1 } it's " + text);
        const named = await readFormats(client, {
          target,
          fields: { label: "#{@label}", id: "#{pane_id}", blank: "#{@none}" },
        });
        expect(named).toEqual({ label: text, id: "%1", blank: "" });
        expect(await readFormat(client, { format: "#{pane_id}" })).toBe("%0");
        expect(
          await readFormat(client, {
            target: windowScope(0),
            format: "#{window_id}",
          }),
        ).toBe("@0");
        await readUntil(
          () => seen,
          (values) => values.includes(value),
          "initial value",
          3500,
        );
        run("set-option", "-p", "-t", "%1", "@label", "changed");
        await readUntil(
          () => seen,
          (values) => values.includes("25% off %Y %1 } it's changed"),
          "changed value",
          3500,
        );
      } finally {
        await live.dispose();
      }
      await expect(
        readFormat(client, { target: paneScope(88), format: "#{pane_id}" }),
      ).rejects.toThrow(/%88/);
    }, 10000);

    it("evaluates linked window and pane queries in the watching session", async () => {
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("link-window", "-s", "@0", "-t", "other:4");
      const peer = await connect({ socketPath, targetSession: "other" });
      try {
        await Promise.all(
          [paneScope(0), windowScope(0)].map(async (target) => {
            const query = { target, format: "#{session_name}:#{window_index}" };
            const values: string[] = [];
            const live = watchFormat(client, query, (state) => {
              if (state.status === "value") values.push(state.value);
            });
            try {
              expect(await readFormat(peer, query)).toBe("other:4");
              expect(await readFormat(client, query)).toBe("work:0");
              await readUntil(
                () => values,
                (seen) => seen.includes("work:0"),
                "attached link",
                3500,
              );
            } finally {
              await live.dispose();
            }
          }),
        );
      } finally {
        peer.close();
      }
    });

    it("uses an exact destination, never a session prefix, and returns ready", async () => {
      await expect(
        connectWatcher({ socketPath, targetSession: "wor" }),
      ).rejects.toThrow(/session|wor/);
      for (const targetSession of ["work:0", "work.0", "$0"]) {
        await expect(connect({ socketPath, targetSession })).rejects.toThrow(
          /numeric session ID/,
        );
      }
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

    it("excludes only the observing client as attachments change", async () => {
      run("new-session", "-ds", "other", "sleep 60");
      let current: ServerState<ObservedSession> | undefined;
      const tree = watchServer(client, (s) => {
        current = s;
      });
      async function check(self: number, names: string[]) {
        await readUntil(
          attachments,
          (actual) => actual.join() === names.join(),
          "list-clients " + names.join(),
        );
        const expected = ["work", "other"].map((name, id) => {
          const count = names.filter((n) => n === name).length;
          return {
            name,
            attached: count > 0,
            clientCount: count,
            otherClientCount: count - Number(id === self),
          };
        });
        const snapshot = await readServer(client);
        expect(snapshot.sessionId).toBe(self);
        expect(snapshot.sessions).toMatchObject(expected);
        const report = await readUntil(
          () => current,
          (s) =>
            s?.status === "current" &&
            s.sessionId === self &&
            s.sessions.every(
              (row) => row.clientCount === expected[row.id].clientCount,
            ),
          "watch attachments",
        );
        expect(report).toMatchObject({ sessions: expected });
      }
      try {
        await check(0, ["work"]);
        const peer = await connectWatcher({ socketPath, targetSession: 0 });
        try {
          await check(0, ["work", "work"]);
          await selectSession(peer, 1);
          await check(0, ["other", "work"]);
          await selectSession(client, 1);
          await check(1, ["other", "other"]);
        } finally {
          peer.close();
        }
        await check(1, ["other"]);
      } finally {
        await tree.dispose();
      }
    }, 20000);

    const attachments = () =>
      run("list-clients", "-F", "#{session_name}").split("\n").sort();
    const open = (options: WatcherOptions) =>
      connectWatcher({ socketPath, ...options });

    it("follows a watcher result, including a renamed link, until just that link goes away", async () => {
      run("new-session", "-ds", "other", "printf REMOTE; exec sleep 60");
      run("link-window", "-d", "-s", "@1", "-t", "work:8");
      // Node's spawn inherits enumerable environment keys, including the
      // TMUX_TMPDIR that separates this worker's servers from the user's.
      const options = {
        socketPath,
        targetSession: 0,
        env: Object.create({ ...process.env }) as NodeJS.ProcessEnv,
      };
      const watcher = await connectWatcher(options);
      options.socketPath = uniqueSocket("unreachable");
      options.env.PATH = "/missing";
      const states: PaneTextState[] = [];
      const onText = (state: PaneTextState) => states.push(state);
      let hit: PaneSelection | undefined;
      const tree = watchServer(watcher, (state) => {
        if (
          state.status === "current" &&
          state.sessions.some((s) => s.name === "renamed")
        )
          hit ??= paneLocations(state, 1).find((p) => p.sessionId === 1);
      });
      try {
        const before = await readServer(watcher);
        const [saved] = paneLocations(before, 1).filter(
          (p) => p.sessionId === 1,
        );
        await renameSession(client, 1, "renamed");
        await readUntil(() => hit, Boolean, "renamed link");
        expect(attachments()).toEqual(["work", "work"]);
        const view = await followPane(saved, { onText });
        try {
          await readUntil(
            () => states.at(-1),
            (s) => s?.status === "live" && s.rows.includes("REMOTE"),
            "chosen pane",
          );
          expect(attachments()).toEqual(["renamed", "work", "work"]);
          expect(currentLocation(await readServer(watcher))).toEqual(
            currentLocation(before),
          );
          run("new-window", "-d", "-t", "renamed:", "sleep 60");
          run("unlink-window", "-t", "renamed:@1");
          await readUntil(
            () => states.at(-1)?.status,
            (s) => s === "gone",
            "lost the chosen link",
          );
        } finally {
          view.dispose();
        }
        await expect(followPane(hit!, { onText })).rejects.toThrow(/gone/);
        await readUntil(
          attachments,
          (names) => names.length === 2,
          "both previews released",
        );
        expect(paneLocations(await readServer(watcher), 1)).toEqual([
          { sessionId: 0, windowId: 1, paneId: 1 },
        ]);
      } finally {
        await tree.dispose();
        watcher.close();
      }
    });

    it("rejects a replacement socket with matching IDs before showing any of its output", async () => {
      const second = uniqueSocket("second");
      const dir = mkdtempSync("/tmp/picker-");
      const path = join(dir, "server");
      const socket = ["display-message", "-p", "#{socket_path}"];
      symlinkSync(run(...socket), path);
      const watcher = await connectWatcher({ socketPath: path });
      const text: PaneTextState[] = [];
      const onText = (s: PaneTextState) => text.push(s);
      try {
        const original = await readServer(watcher);
        const hit = currentLocation(original)!;
        expect(hit).toEqual({ sessionId: 0, windowId: 0, paneId: 0 });
        // @ts-expect-error Copies of IDs have no implicit opener.
        await expect(followPane({ ...hit }, { onText })).rejects.toThrow(
          /plain pane location/,
        );
        tmux(second, [
          "new-session",
          "-ds",
          "work",
          "printf SECOND; exec sleep 60",
        ]);
        unlinkSync(path);
        symlinkSync(tmux(second, socket), path);
        await expect(followPane(hit, { onText })).rejects.toThrow(
          /different tmux server/,
        );
        expect(text).toEqual([]);
        await readUntil(
          () => tmux(second, ["list-clients"]),
          (s) => s === "",
          "mismatched attachment released",
        );
        watcher.close();
        await expect(followPane(hit, { onText })).rejects.toThrow(
          /original watcher/,
        );
        const fresh = await connectWatcher({ socketPath: path });
        try {
          const replacement = await readServer(fresh);
          const decorated = Object.assign(
            uniquePanes(original)[0],
            currentLocation(replacement)!,
          );
          await expect(followPane(decorated, { onText })).rejects.toThrow(
            /plain pane location/,
          );
          original.sessions[0] = replacement.sessions[0];
          expect(() => currentLocation(original)).toThrow(/different watcher/);
          const view = await followPane(currentLocation(replacement)!, {
            onText,
          });
          try {
            await readUntil(
              () => text.at(-1),
              (s) => s?.status === "live" && s.rows.includes("SECOND"),
              "reselected on replacement",
            );
          } finally {
            view.dispose();
          }
        } finally {
          fresh.close();
        }
      } finally {
        watcher.close();
        killTmuxServer(second);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("follows only the chosen remote link and releases the extra attachment", async () => {
      run("new-session", "-ds", "other", "sleep 60");
      run(
        "new-window",
        "-d",
        "-t",
        "other:",
        'stty -echo; printf "Proceed?"; while read word; do printf "\\r\\033[2Kreply:%s\\n" "$word"; done',
      );
      const saved = currentLocation(await readServer(client));
      const [hit] = paneLocations(await readServer(client), 2);
      const original: PaneTextState[] = [];
      await setFlags(client, ["no-output"]);
      const local = watchPaneText(client, hit.paneId, (s) => original.push(s));
      const remote: PaneTextState[] = [];
      const lines: (string | number | undefined)[] = [];
      let observer: TmuxClient;
      const follow = await followPane(hit, {
        open: async (target) => (observer = await open(target)),
        onText: (s) => remote.push(s),
        onLine: (e) => lines.push(e.line),
        onGap: (id) => lines.push(id),
      });
      const live = (text: string) =>
        readUntil(
          () => remote.at(-1),
          (s) => s?.status === "live" && s.rows.includes(text),
          text,
        );
      async function reply(word: string) {
        await sendKeys(client, hit.paneId, word);
        await pressKey(client, hit.paneId, "Enter");
        await readUntil(
          () => lines,
          (log) =>
            log.some(
              (line) =>
                typeof line === "string" && line.includes("reply:" + word),
            ),
          word,
        );
      }
      try {
        await readUntil(
          () => original.at(-1),
          (s) => s?.status === "snapshot-only",
          "remote snapshot",
        );
        await clearFlags(client, ["no-output"]);
        await live("Proceed?");
        expect(attachments()).toEqual(["other", "work"]);
        expect((await readServer(client)).sessions).toMatchObject([
          { otherClientCount: 0 },
          { otherClientCount: 1 },
        ]);
        await reply("blue");
        await live("reply:blue");
        expect(original.at(-1)?.status).toBe("snapshot-only");
        await setPaneAction(observer!, hit.paneId, PaneAction.Pause);
        await sendKeys(client, hit.paneId, "lost");
        await pressKey(client, hit.paneId, "Enter");
        await readUntil(
          () => readPaneText(client, hit.paneId),
          (text) => text.includes("reply:lost"),
          "lost reply",
        );
        expect(remote.at(-1)?.status).toBe("acquiring");
        await setPaneAction(observer!, hit.paneId, PaneAction.Continue);
        await live("reply:lost");
        expect(lines).toEqual([
          expect.stringContaining("reply:blue"),
          hit.paneId,
        ]);
        run("link-window", "-d", "-s", "@2", "-t", "work:5");
        await readUntil(
          () => original.at(-1),
          (s) => s?.status === "live",
          "linked here too",
        );
        await reply("green");
        await live("reply:green");
        expect(lines.at(-1)).toContain("reply:green");
        run("unlink-window", "-t", "work:5");
        await readUntil(
          () => original.at(-1),
          (s) => s?.status === "snapshot-only",
          "other link removed",
        );
        await live("reply:green");
        await reply("red");
        await live("reply:red");
        run("link-window", "-d", "-s", "@2", "-t", "work:5");
        await readUntil(
          () => original.at(-1),
          (s) => s?.status === "live",
          "linked again",
        );
        run("unlink-window", "-t", "other:1");
        await readUntil(
          () => remote.at(-1)?.status,
          (s) => s === "gone",
          "chosen link lost",
        );
        expect(
          lines
            .filter((line) => typeof line === "string")
            .map((line) => line.slice(line.indexOf("reply:"))),
        ).toEqual(["reply:blue", "reply:green", "reply:red"]);
        expect(lines.at(-1)).toBe(hit.paneId);
        expect(currentLocation(await readServer(client))).toEqual(saved);
        expect(
          run("display-message", "-p", "-t", "other:", "#{window_id}"),
        ).toBe("@1");
        await readUntil(
          attachments,
          (names) => names.length === 1,
          "owned watcher released",
        );
        await expect(
          followPane(hit, { open, onText: () => {} }),
        ).rejects.toThrow(/gone/);
        await readUntil(
          attachments,
          (names) => names.length === 1,
          "failed setup released",
        );
        await expect(
          followPane(hit, { connection: client, onText: () => {} }),
        ).rejects.toThrow(/gone/);
      } finally {
        follow.dispose();
        local.dispose();
      }
      expect(await current()).toBe("$0 @0 %0");
    }, 15000);

    it("leaves a borrowed client usable and ends a dedicated watch with its session", async () => {
      const home = currentLocation(await readServer(client))!;
      const borrowed = await followPane(home, {
        connection: client,
        onText: () => {},
      });
      borrowed.dispose();
      run("new-session", "-ds", "other", "sleep 60");
      const [hit] = paneLocations(await readServer(client), 1);
      const states: PaneTextState[] = [];
      const session = await followPane(hit, {
        open,
        onText: (s) => states.push(s),
      });
      expect(attachments()).toEqual(["other", "work"]);
      session.dispose();
      session.dispose();
      await readUntil(
        attachments,
        (names) => names.length === 1,
        "disposed watcher released",
      );
      const again = await followPane(hit, {
        open,
        onText: (s) => states.push(s),
      });
      try {
        run("kill-session", "-t", "=other");
        await readUntil(
          () => states.at(-1)?.status,
          (s) => s === "disconnected" || s === "gone",
          "observation ended",
        );
        await readUntil(
          attachments,
          (names) => names.length === 1,
          "no migrated watcher",
        );
        expect(await current()).toBe("$0 @0 %0");
      } finally {
        again.dispose();
      }
    });

    it("unlinks only on the watcher that issued the selection without attaching", async () => {
      const second = uniqueSocket("second");
      const a = await connectWatcher({ socketPath });
      try {
        tmux(second, ["new-session", "-ds", "work", "sleep 60"]);
        for (const socket of [socketPath, second]) {
          tmux(socket, ["new-session", "-ds", "review", "sleep 60"]);
          tmux(socket, ["link-window", "-d", "-s", "@0", "-t", "review:2"]);
        }
        const pick = async (watcher: typeof a) =>
          paneLocations(await readServer(watcher), 0).find(
            (p) => p.sessionId === 1,
          )!;
        const chosen = await pick(a);
        const b = await connectWatcher({ socketPath: second });
        try {
          const other = await pick(b);
          expect(chosen).toEqual(other);
          run(
            "set-hook",
            "-g",
            "client-attached",
            "set-option -g @attached yes",
          );
          // @ts-expect-error A copy keeps coordinates only.
          await expect(browserUnlink({ ...chosen })).rejects.toThrow(
            /selection/,
          );
          await Promise.all([chosen].map(unlinkWindow));
          expect(
            paneLocations(await readServer(a), 0).map((p) => p.sessionId),
          ).toEqual([0]);
          expect(run("show-options", "-gqv", "@attached")).toBe("");
          expect(await pick(b)).toEqual(other);
          b.close();
          await expect(browserUnlink(other)).rejects.toThrow(
            /original watcher/,
          );
          expect(
            tmux(second, [
              "list-windows",
              "-t",
              "review",
              "-F",
              "#{window_id}",
            ]),
          ).toContain("@0");
        } finally {
          b.close();
        }
      } finally {
        a.close();
        killTmuxServer(second);
      }
    });

    it("unlinks the saved zero IDs and leaves the process and reused index alone", async () => {
      const receiver = await splitPane(client, {
        paneId: 0,
        orientation: "horizontal",
        command: "stty raw -echo; printf READY; exec cat",
      });
      run("new-window", "-d", "sleep 60");
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("link-window", "-d", "-s", "@0", "-t", "other:4");
      const saved = currentLocation(await readServer(client))!;
      expect(saved).toEqual({ sessionId: 0, windowId: 0, paneId: 0 });
      await renameSession(client, 0, "renamed");
      await renameWindow(client, 0, "renamed");
      run("move-window", "-s", "renamed:0", "-t", "renamed:7");
      await unlinkWindow(client, saved);
      const surviving = { sessionId: 1, windowId: 0, paneId: 0 };
      expect(paneLocations(await readServer(client), 0)).toEqual([surviving]);
      run("new-window", "-d", "-t", "renamed:7", "sleep 60");
      // Both windows still have removable links. Last-link protection
      // alone cannot save either one if a stale target is misresolved.
      run("new-session", "-d", "-s", "third", "sleep 60");
      run("link-window", "-d", "-s", "@0", "-t", "third:4");
      run("link-window", "-d", "-s", "renamed:7", "-t", "third:7");
      const before = links();
      await expect(unlinkWindow(client, saved)).rejects.toThrow();
      expect(links()).toBe(before);
      await unlinkWindow(client, { sessionId: 2, windowId: 0 });
      await expect(browserUnlink(client, surviving)).rejects.toThrow();
      await readUntil(
        () => readPaneText(client, receiver.paneId),
        (s) => s.includes("READY"),
        "receiver ready",
      );
      await sendKeys(client, receiver.paneId, "still here");
      await readUntil(
        () => readPaneText(client, receiver.paneId),
        (s) => s.includes("READYstill here"),
        "surviving process",
      );
    });

    it("rejects a final unlink even with a rename notification queued", async () => {
      run("new-window", "-d", "sleep 60");
      const saved = currentLocation(await readServer(client))!;
      // [LAW:verifiable-goals] One line holds the rename notification's
      // reference through the unlink. tmux 3.6 would count it as a link.
      const queued = {
        connectionState: client.connectionState,
        execute: (command: string) =>
          client.execute(`rename-window -t @0 changed ; ${command}`),
      };
      await expect(unlinkWindow(queued, saved)).rejects.toThrow();
      expect(await current()).toBe("$0 @0 %0");
      expect(run("display-message", "-p", "-t", "@0", "#{window_name}")).toBe(
        "changed",
      );
    });

    const links = () =>
      run(
        "list-windows",
        "-a",
        "-F",
        "#{session_id}:#{window_index} #{window_id}",
      );

    it("refuses to unlink duplicate indices or change other group members", async () => {
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("link-window", "-d", "-s", "@0", "-t", "other:4");
      run("link-window", "-d", "-s", "@0", "-t", "other:5");
      async function refused() {
        const before = links();
        await expect(
          unlinkWindow(client, { sessionId: 1, windowId: 0 }),
        ).rejects.toThrow();
        expect(links()).toBe(before);
      }
      await refused();
      run("unlink-window", "-t", "other:5");
      run("new-session", "-d", "-t", "other", "-s", "sibling");
      await refused();
    });

    it("follows a link after rename and renumber, without partially switching on a stale hit", async () => {
      run("new-session", "-d", "-s", "other", "sleep 60");
      run("new-window", "-d", "-t", "work", "sleep 60");
      run("split-window", "-d", "-t", "@2", "sleep 60");
      run("link-window", "-d", "-s", "@2", "-t", "other:4");
      const tree = await readServer(client);
      const saved = currentLocation(tree)!;
      expect(saved).toEqual({ sessionId: 0, windowId: 0, paneId: 0 });
      expect(uniquePanes(tree)).toHaveLength(4);
      const hit = paneLocations(tree, 3).find((p) => p.sessionId === 1)!;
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
      await focusPane(client, saved);
      await browserUnlink(client, hit);
      expect(paneLocations(await readServer(client), 3)).toEqual([
        { sessionId: 0, windowId: 2, paneId: 3 },
      ]);
      await expect(focusPane(client, hit)).rejects.toThrow();
      expect(await current()).toBe("$0 @0 %0");
      await selectWindow(client, 2, 0);
      expect(await current()).toBe("$0 @2 %2");
      await expect(sendKeys(client, 9999, "ignored")).rejects.toThrow();
    });
  },
);

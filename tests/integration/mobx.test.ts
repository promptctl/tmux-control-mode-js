// tests/integration/mobx.test.ts
// The `./mobx` model against real tmux: what it reports as the server
// changes, and what it costs the server — tmux-reactive-51u.s60.
//
// [LAW:verifiable-goals] Gated behind TMUX_INTEGRATION=1, as every real-tmux
// suite. Each test runs its own private server; a client on a terminal is a
// `tmux attach` running in a pane of a second private server.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { autorun, reaction, when } from "mobx";
import {
  watchServer as observeServer,
  type TmuxServer,
  watchValue,
} from "@promptctl/tmux-control-mode-js/mobx";
import {
  followPane,
  type PaneTextState,
} from "@promptctl/tmux-control-mode-js/pane-text";
import { deferred } from "../helpers/deferred.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runningTmuxVersion } from "../helpers/running-tmux.js";
import {
  meetsTmuxVersion,
  RESPAWN_PANE_MIN_VERSION,
  RETAIN_EXIT_MIN_VERSION,
} from "../../src/tmux-compat.js";
import { TmuxClient } from "../../src/client.js";
import { ServerModel, watchServer } from "../../src/mobx/server.js";
import type { ChunkPayload } from "../../src/pane-output.js";
import { spawnTmux } from "../../src/transport/spawn.js";
import type { TransportClose } from "../../src/transport/types.js";
import { watchServerArgs, watchServerOptions } from "../../src/watch-server.js";
import {
  readUntil,
  recordingTransport,
  tmux,
  uniqueName,
  uniqueSocket,
  waitForEvent,
} from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";

const RUN_INTEGRATION = process.env.TMUX_INTEGRATION === "1";

// The watcher connects from outside any tmux pane, whatever pane the run sits
// in: an inherited TMUX_PANE steers a target-less attach.
const ENV = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };

// tmux checks subscriptions once a second; "within about a second" allows
// that second and the round trip that follows it.
const SECOND = 2000;
// A notification's effect is there as soon as tmux writes it.
const AT_ONCE = 500;
// The first reports: startup reads, then a second of tmux's timer per step.
const STARTUP = 6000;

describe.skipIf(!RUN_INTEGRATION)(
  "./mobx (real tmux)",
  { timeout: 30_000 },
  () => {
    let inner: string;
    let outer: string | undefined;
    let server: ServerModel | undefined;
    let sent: string[];
    let heard: string;
    const holds: (() => void)[] = [];

    beforeEach(() => {
      inner = uniqueSocket("mobx");
      outer = undefined;
      server = undefined;
      sent = [];
      heard = "";
    });

    afterEach(() => {
      // The outer server's pane runs a client attached to the inner server.
      // End that client before shutting down the server it is attached to.
      const cleanup = [
        ...holds.splice(0),
        () => server?.dispose(),
        () => {
          if (outer !== undefined) killTmuxServer(outer);
        },
        () => killTmuxServer(inner),
      ];
      const failures: unknown[] = [];
      for (const stop of cleanup) {
        try {
          stop();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, "MobX fixture cleanup failed");
    });

    const run = (...args: string[]) => tmux(inner, args);

    /** A session of 100×30 running `command` (the shell when none). */
    const start = (session: string, command?: string) =>
      run(
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "100",
        "-y",
        "30",
        ...(command === undefined ? [] : [command]),
      );

    // display-message runs its format through strftime, so no `%` can be in it.
    const paneNumber = (paneId: string) => Number(paneId.slice(1));
    const paneIdOf = (target: string) =>
      paneNumber(run("display-message", "-p", "-t", target, "#{pane_id}"));

    /**
     * The model, attached to `session`, with every command it sends and
     * everything tmux sends it recorded.
     */
    const watch = (
      session: string,
      {
        receive = (deliver) => deliver(),
        onClose,
      }: {
        receive?: (deliver: () => void) => void;
        onClose?: (end: TransportClose) => void;
      } = {},
    ): ServerModel => {
      const transport = recordingTransport(
        spawnTmux(watchServerArgs(session), { socketName: inner, env: ENV }),
        sent,
      );
      if (onClose) transport.onClose(onClose);
      const hearing = {
        ...transport,
        onData: (cb: (chunk: string) => void) =>
          transport.onData((chunk) => {
            heard += chunk;
            receive(() => cb(chunk));
          }),
      };
      server = new ServerModel(new TmuxClient(hearing, watchServerOptions), {
        socketName: inner,
        env: ENV,
      });
      return server;
    };

    /** Each command the model sent: its line, less the sentinel that
     *  follows, split where request() joined its commands. */
    const commands = () =>
      sent.flatMap((line) => line.split("\n")[0].split(" ; "));

    /** How many times tmux has sent the model output of `paneId`. */
    const outputsOf = (paneId: number) =>
      heard
        .split("\n")
        .filter((line) => /^%(extended-)?output %\d+ /.test(line))
        .filter((line) => line.split(" ")[1] === `%${paneId}`).length;

    /**
     * Write `text` to a pane's terminal as its program would, and wait until
     * tmux has it on the pane's screen.
     */
    const draw = async (paneId: number, text: string, shows: string) => {
      const tty = run(
        "display-message",
        "-p",
        "-t",
        `%${paneId}`,
        "#{pane_tty}",
      );
      writeFileSync(tty, text);
      await readUntil(
        () => run("capture-pane", "-p", "-t", `%${paneId}`),
        (screen) => screen.includes(shows),
        `tmux drawing ${JSON.stringify(shows)}`,
      );
    };

    /** Keep `read` observed until the test ends. */
    const hold = (read: () => unknown) =>
      holds.push(autorun(() => void read()));

    /** `read`, observed until `done` holds for it, within `ms`. */
    const until = async <T>(
      read: () => T,
      done: (value: T) => boolean,
      what: string,
      ms = SECOND,
    ): Promise<T> => {
      const stop = autorun(() => void read());
      try {
        return await readUntil(read, done, what, ms);
      } finally {
        stop();
      }
    };

    // An equality holds for a value of any type, so `read`'s type stays its own.
    const equalTo = (expected: unknown) => (value: unknown) =>
      isDeepStrictEqual(value, expected);

    /**
     * A client on a terminal attached to `session`: a `tmux attach` in a window
     * of the outer server, `after` seconds from now. Returns the outer pane it
     * runs in and its name: the client on that pane's terminal, whatever other
     * client attaches while it starts.
     */
    const attachTerminal = async (session: string, after = 0) => {
      const attach = `sleep ${after}; exec env -u TMUX TERM=xterm-256color tmux -L ${inner} attach -t '=${session}'`;
      // Keep the fixture's PATH. A login shell can pick a different tmux.
      const made = [
        "-P",
        "-F",
        "#{pane_id} #{pane_tty}",
        "/bin/sh",
        "-c",
        attach,
      ];
      const [pane, tty] = (
        outer === undefined
          ? tmux((outer = uniqueSocket("mobx-host")), [
              "new-session",
              "-d",
              "-x",
              "100",
              "-y",
              "30",
              ...made,
            ])
          : tmux(outer, ["new-window", "-d", ...made])
      ).split(" ");
      const onTty = () =>
        run("list-clients", "-F", "#{client_tty} #{client_name}")
          .split("\n")
          .find((line) => line.startsWith(`${tty} `))
          ?.slice(tty.length + 1);
      const name = await readUntil(
        onTty,
        (found) => found !== undefined,
        `a client attached to ${session} on ${tty}`,
      );
      if (name === undefined) throw new Error(`no client on ${tty}`);
      return { pane, name };
    };

    const host = (...args: string[]) => {
      if (outer === undefined) throw new Error("no outer server");
      return tmux(outer, args);
    };
    // What the terminal sends a tmux client when it gains or loses focus.
    const focusIn = (pane: string) =>
      host("send-keys", "-t", pane, "-H", "1b", "5b", "49");
    const focusOut = (pane: string) =>
      host("send-keys", "-t", pane, "-H", "1b", "5b", "4f");

    const focused = (model: ServerModel) => () => {
      const focus = model.focus;
      return focus?.kind === "client"
        ? { client: focus.client.name, pane: focus.paneId }
        : focus?.kind;
    };

    // `list-clients` formats each client in its own session; a bare
    // `display-message -c` takes tmux's best session for its target.
    const clientPane = (name: string) => {
      const line = run("list-clients", "-F", "#{client_name} #{pane_id}")
        .split("\n")
        .find((listed) => listed.startsWith(`${name} `));
      if (line === undefined) throw new Error(`no client ${name}`);
      return paneNumber(line.slice(name.length + 1));
    };

    // A session made while nothing else changes is in the listing's next
    // report; once it arrives, tmux's next check is a second away, so what
    // follows a change within AT_ONCE came from no report.
    const reported = (model: ServerModel) =>
      new Promise<void>((resolve) => {
        const heard = (ev: { name: string }) => {
          if (!ev.name.startsWith("mobx-listing.")) return;
          model.client.off("subscription-changed", heard);
          resolve();
        };
        model.client.on("subscription-changed", heard);
        start(uniqueName("tick"));
      });

    // How many of the model's reports tmux sends while `follow` runs: none
    // means what the model followed came from notifications and reads.
    const reportsDuring = async (
      model: ServerModel,
      follow: () => Promise<void>,
    ): Promise<number> => {
      let reports = 0;
      const heard = (ev: { name: string }) => {
        if (ev.name.startsWith("mobx-")) reports += 1;
      };
      model.client.on("subscription-changed", heard);
      try {
        await follow();
      } finally {
        model.client.off("subscription-changed", heard);
      }
      return reports;
    };

    // ---------------------------------------------------------------------------

    it("tracks sessions, windows and panes as they are made, renamed and closed", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a);
      // tmux renames a window after its program on a timer; off, the command
      // line's answer holds still while the model's is read.
      run("set-option", "-gw", "automatic-rename", "off");
      start(b);
      const model = watch(a);
      const shape = () =>
        model.sessions?.map((session) => ({
          name: session.name,
          windows: session.windows?.map(({ index, window }) => ({
            index,
            name: window.name,
            panes: window.panes?.map((pane) => pane.id),
          })),
        }));
      // tmux's own answer, from the command line.
      const listed = () => {
        const sessions = new Map<
          string,
          Map<number, { name: string; panes: number[] }>
        >();
        for (const line of run(
          "list-panes",
          "-a",
          "-F",
          "#{session_name}\t#{window_index}\t#{window_name}\t#{s/%//:pane_id}",
        ).split("\n")) {
          const [session, index, name, pane] = line.split("\t");
          const windows = sessions.get(session) ?? new Map();
          sessions.set(session, windows);
          const window = windows.get(Number(index)) ?? { name, panes: [] };
          windows.set(Number(index), window);
          window.panes.push(Number(pane));
        }
        return [...sessions].map(([name, windows]) => ({
          name,
          windows: [...windows].map(([index, window]) => ({
            index,
            ...window,
          })),
        }));
      };
      hold(shape);
      await until(shape, equalTo(listed()), "the first listing", STARTUP);

      const changes: [string, () => void][] = [
        ["a new window", () => run("new-window", "-t", a)],
        ["a split", () => run("split-window", "-t", a)],
        ["a renamed window", () => run("rename-window", "-t", a, "renamed")],
        ["a renamed session", () => run("rename-session", "-t", b, `${b}-2`)],
        ["a closed pane", () => run("kill-pane", "-t", a)],
        [
          "a new session",
          () => run("new-session", "-d", "-s", uniqueName("c")),
        ],
        ["a closed session", () => run("kill-session", "-t", `${b}-2`)],
      ];
      for (const [what, change] of changes) {
        change();
        await until(shape, equalTo(listed()), what);
      }
    });

    it("keeps focus actionable while observing its remote screen opens a helper", async () => {
      start("source", "sleep 60");
      start("work", "printf REMOTE; exec sleep 60");
      await attachTerminal("work");
      const model = observeServer({
        socketName: inner,
        session: "$0",
        env: ENV,
      });
      const screen = () => {
        const focus = model.focus;
        return focus?.kind === "client" && focus.location
          ? focus.pane?.content?.screen.rows?.[0].trimEnd()
          : undefined;
      };
      const stop = autorun(() => void screen());
      try {
        expect("client" in model).toBe(false);
        expect("held" in model).toBe(false);
        expect("failures" in model).toBe(false);
        expect("sessionOf" in model).toBe(false);
        expect("launch" in model).toBe(false);
        await until(
          screen,
          equalTo("REMOTE"),
          "focused remote screen",
          STARTUP,
        );
        expect(attached("work")).toBe(2);
        await draw(1, " text", "REMOTE text");
        await until(screen, equalTo("REMOTE text"), "live remote screen");
      } finally {
        stop();
        model.dispose();
      }
    });

    it("launches from an observed session and follows the receipt on its own watcher", async () => {
      if (!meetsTmuxVersion(runningTmuxVersion(), RETAIN_EXIT_MIN_VERSION))
        return;
      start("work", "sleep 60");
      start("other", "sleep 60");
      const options = { socketName: inner, session: "=other", env: ENV };
      const workspace = observeServer(options);
      const peer = observeServer(options);
      try {
        const names: string[] = [];
        const stop = workspace.on("session-renamed", (event) =>
          names.push(event.session_name),
        );
        const selected = await until(
          () => workspace.sessions?.find((s) => s.name === "work"),
          Boolean,
          "chosen session",
          STARTUP,
        );
        run("rename-session", "-t", "work", "renamed");
        await until(
          () => names,
          equalTo(["renamed"]),
          "the direct notification",
        );
        stop();
        const job = await selected!.launch({
          directory: "/",
          command: ["/bin/sh", "-c", "echo retained; exit 23"],
        });
        expect(job.session_id).toBe("$0");
        expect(() => peer.pane(job)).toThrow(/different server observer/);
        const seen: number[] = [];
        const off = watchValue(
          () => workspace.pane(job)?.visibleBounds,
          (cell) => seen.push(cell.cols),
        );
        try {
          await until(
            () => seen[0],
            equalTo(100),
            "the launched pane's layout",
            STARTUP,
          );
          run("select-window", "-t", "renamed:0");
          await expect(job.waitForPaneExit()).resolves.toEqual({
            kind: "status",
            status: 23,
          });
          // Closing a pane can move even its first line into history on tmux 3.6.
          expect(await job.readText({ history: "all" })).toContain("retained");
          expect(workspace.pane(job)?.window?.sessions?.[0]?.id).toBe(0);
        } finally {
          off();
        }
      } finally {
        peer.dispose();
        workspace.dispose();
      }
    });

    const linkedFocus = async (command: string) => {
      start("source", command);
      start("work", "printf CURRENT; exec sleep 60");
      run("link-window", "-s", "@0", "-t", "work:4");
      const terminal = await attachTerminal("work");
      const model = observeServer({
        socketName: inner,
        session: "$0",
        env: ENV,
      });
      const location = () =>
        model.focus?.kind === "client" ? model.focus.location : undefined;
      hold(location);
      holds.push(() => model.dispose());
      const saved = await until(
        location,
        (hit) => hit?.window_index === 4,
        "linked focus",
        STARTUP,
      );
      if (!saved) throw new Error("missing selection");
      return { terminal, model, location, saved };
    };

    it("previews, answers and unlinks the focused pane saved before a prompt", async () => {
      // The preview samples live rows. Keep the pane alive until it sees the reply.
      const { terminal, location, saved } = await linkedFocus(
        'stty -echo; echo SAVED; read answer; echo "reply:$answer"; read finish; exit 23',
      );
      run("set-option", "-p", "-t", "%0", "remain-on-exit", "on");
      expect(saved).toMatchObject({
        session_id: "$1",
        window_id: "@0",
        window_index: 4,
        pane_id: "%0",
      });
      const confirm = deferred<"confirmed">();
      const states: PaneTextState[] = [];
      const onText = (state: PaneTextState) => states.push(state);
      const prompt = confirm.promise.then(() => followPane(saved, onText));
      run("select-window", "-t", "work:0");
      await until(location, (hit) => hit?.pane_id === "%1", "focus moved");
      confirm.resolve("confirmed");
      const preview = await prompt;
      try {
        const live = (row: string) =>
          readUntil(
            () => states.at(-1),
            (state) => state?.status === "live" && state.rows.includes(row),
            row,
          );
        await live("SAVED");
        expect(await saved.readText()).toContain("SAVED");
        await saved.sendOnly("yes", { enter: true });
        await live("reply:yes");
        await saved.sendOnly("finish", { enter: true });
        await expect(saved.waitForPaneExit()).resolves.toEqual({
          kind: "status",
          status: 23,
        });
        expect(await saved.readText()).toContain("reply:yes");
        expect(clientPane(terminal.name)).toBe(1);
        expect(location()?.pane_id).toBe("%1");
      } finally {
        preview.dispose();
      }
      await saved.unlinkWindow();
      await expect(followPane(saved, onText)).rejects.toThrow(/gone/);
      expect(paneIdOf("source:0")).toBe(0);
      expect(clientPane(terminal.name)).toBe(1);
    });

    const pickWorkLink = (model: TmuxServer) => {
      const work = model.sessions?.find((session) => session.name === "work");
      const link = work?.windows?.find(({ index }) => index === 4);
      const pane = link?.window.panes?.[0];
      const saved = pane && link?.location(pane);
      if (!saved) throw new Error("missing selection for work:4");
      return saved;
    };

    it("reads and unlinks the background choice after focus moves away and back", async () => {
      const { model, terminal, location } = await linkedFocus(
        "printf PICKED; exec sleep 60",
      );
      run("select-window", "-t", "work:0");
      await until(location, (hit) => hit?.pane_id === "%1", "work:0 active");

      // [LAW:no-ambient-temporal-coupling] Only the picker sees work:4
      // at the time of the choice and again when the prompt is answered.
      const saved = pickWorkLink(model);
      const confirm = deferred<"confirmed">();
      const text = confirm.promise.then(() => saved.readText());
      run("select-window", "-t", "work:4");
      await until(location, (hit) => hit?.pane_id === "%0", "visited work:4");
      run("select-window", "-t", "work:0");
      await until(location, (hit) => hit?.pane_id === "%1", "back to work:0");
      confirm.resolve("confirmed");
      expect(await text).toContain("PICKED");
      await saved.unlinkWindow();
      expect(run("list-windows", "-t", "work", "-F", "#{window_id}")).toBe(
        "@1",
      );
      expect(paneIdOf("source:0")).toBe(0);
      expect(clientPane(terminal.name)).toBe(1);
    });

    it("refuses to unlink a reused slot or act through a disposed focus model", async () => {
      const { model, location, saved } = await linkedFocus(
        "printf ORIGINAL; exec sleep 60",
      );
      const picked = pickWorkLink(model);
      run("move-window", "-s", "work:4", "-t", "work:7");
      const moved = await until(
        location,
        (hit) => hit?.window_index === 7 && hit.pane_id === saved.pane_id,
        "focus after renumbering",
      );
      if (!moved) throw new Error("missing moved selection");
      // [LAW:behavior-not-structure] Either window can legally be
      // unlinked here. The saved choice must remove neither.
      run("new-window", "-dt", "source:1", "sleep", "60");
      run("link-window", "-d", "-s", "source:1", "-t", "work:4");
      expect(await picked.readText()).toContain("ORIGINAL");
      await expect(saved.unlinkWindow()).rejects.toThrow();
      await expect(picked.unlinkWindow()).rejects.toThrow();
      expect(paneIdOf("work:4")).toBe(2);
      expect(paneIdOf("work:7")).toBe(0);

      model.dispose();
      await expect(picked.readText()).rejects.toMatchObject({
        name: "TransportClosedError",
      });
      await expect(moved.unlinkWindow()).rejects.toMatchObject({
        name: "TransportClosedError",
      });
      expect(paneIdOf("work:7")).toBe(0);
    });

    it("moves the focused pane on a pane, window and session switch", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a);
      run("split-window", "-h", "-t", a);
      start(b);
      const model = watch(a);
      const client = await attachTerminal(a);
      const read = focused(model);
      hold(read);
      const at = () => ({ client: client.name, pane: clientPane(client.name) });
      await until(read, equalTo(at()), "the first focus", STARTUP);

      const switches: [string, () => void][] = [
        ["a pane switch", () => run("select-pane", "-t", `${a}.0`)],
        ["a switch to a new window", () => run("new-window", "-t", a)],
        ["a window switch", () => run("select-window", "-t", `${a}:0`)],
        [
          "a session switch",
          () => run("switch-client", "-c", client.name, "-t", b),
        ],
        [
          "a switch to a new session",
          () => {
            const c = uniqueName("c");
            start(c);
            run("switch-client", "-c", client.name, "-t", c);
          },
        ],
      ];
      for (const [what, change] of switches) {
        await reported(model);
        const reports = await reportsDuring(model, async () => {
          change();
          await until(read, equalTo(at()), what, AT_ONCE);
        });
        expect(reports, what).toBe(0);
      }
    });

    it("moves the focus between clients as their terminals gain and lose it", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      // `cat` echoes what the first's terminal types.
      start(a, "cat");
      start(b);
      run("set-option", "-g", "focus-events", "on");
      const model = watch(a);
      const one = await attachTerminal(a);
      const two = await attachTerminal(b);
      const read = focused(model);
      hold(read);
      await until(
        read,
        (focus) => focus !== undefined,
        "the first focus",
        STARTUP,
      );

      focusOut(one.pane);
      focusIn(two.pane);
      await until(
        read,
        equalTo({ client: two.name, pane: clientPane(two.name) }),
        "focus on the second",
      );
      // Input on the first, which has no focus, makes its session tmux's
      // most recently active, which a pane named from the command line
      // follows: the focused pane is still the second's own.
      host("send-keys", "-t", one.pane, "-l", "q9z");
      await readUntil(
        () => run("capture-pane", "-p", "-t", a),
        (screen) => screen.includes("q9z"),
        "the first's input in its pane",
      );
      expect(read()).toEqual({ client: two.name, pane: clientPane(two.name) });
      focusOut(two.pane);
      focusIn(one.pane);
      await until(
        read,
        equalTo({ client: one.name, pane: clientPane(one.name) }),
        "focus on the first",
      );
    });

    it("reads no pane as focused or on screen with no other client attached", async () => {
      const a = uniqueName("a");
      start(a);
      const model = watchServer({
        socketName: inner,
        session: "=" + a,
        env: ENV,
      });
      server = model;
      const read = () => ({
        connection: model.connection.status,
        ownSession: model.ownSession?.name,
        focus: model.focus,
        onScreen: model.panesOnScreen,
      });
      await until(
        read,
        equalTo({
          connection: "ready",
          ownSession: a,
          focus: { kind: "none" },
          onScreen: [],
        }),
        "nothing looked at",
        STARTUP,
      );
    });

    for (const { where, watched } of [
      { where: "in the session it is attached to", watched: "a" },
      { where: "in a session it is not attached to", watched: "w" },
    ] as const) {
      it(`places what a client shows ${where}, through splits, zoom, resizes and status lines`, async () => {
        const a = uniqueName("a");
        start(a);
        const w = watched === "a" ? a : uniqueName("w");
        if (w !== a) start(w);
        // The model's own client attaches while the terminal starts, a second
        // later: the terminal is still the one placed.
        const terminal = attachTerminal(a, 1);
        const model = watch(w);
        const client = await terminal;
        const shown = () => {
          const terminal = model.clients?.find((c) => c.name === client.name);
          const focus = model.focus;
          return terminal?.kind === "terminal" && focus?.kind === "client"
            ? {
                size: [terminal.width, terminal.height],
                panes: terminal.visiblePanes?.map(({ pane, cell }) => [
                  pane.id,
                  cell.row,
                  cell.column,
                ]),
                focused: [
                  focus.paneId,
                  focus.cell?.row,
                  focus.cell?.column,
                  focus.pane?.geometry?.width,
                  focus.pane?.geometry?.height,
                ],
                onScreen: model.panesOnScreen
                  ?.map(({ id }) => id)
                  .sort((x, y) => x - y),
                zoomed: focus.pane?.window?.zoomed,
              }
            : undefined;
        };
        // tmux's own answer: the client's size, and each pane it shows at its place
        // in the window, below any status lines at the top. The client's
        // session is named, since a bare `-c` takes tmux's best one.
        const listed = () => {
          const [width, height, top, lines, zoomed] = run(
            "display-message",
            "-p",
            "-c",
            client.name,
            "-t",
            a,
            "#{client_width}\t#{client_height}\t#{status-position}\t#{status}\t#{window_zoomed_flag}",
          ).split("\t");
          const above =
            top === "top"
              ? lines === "on"
                ? 1
                : lines === "off"
                  ? 0
                  : Number(lines)
              : 0;
          const panes = run(
            "list-panes",
            "-t",
            a,
            "-F",
            "#{s/%//:pane_id}\t#{pane_top}\t#{pane_left}\t#{pane_active}\t#{pane_width}\t#{pane_height}",
          )
            .split("\n")
            .map((line) => line.split("\t").map(Number))
            .filter(([, , , active]) => zoomed === "0" || active === 1);
          const active = panes.find(([, , , isActive]) => isActive === 1);
          if (active === undefined) throw new Error("no active pane");
          const [id, y, x, , w, h] = active;
          return {
            size: [Number(width), Number(height)],
            panes: panes.map(([pane, top, left]) => [pane, top + above, left]),
            focused: [id, y + above, x, w, h],
            onScreen: panes.map(([pane]) => pane).sort((p, q) => p - q),
            zoomed: zoomed === "1",
          };
        };
        hold(shown);
        await until(shown, equalTo(listed()), "the first placement", STARTUP);

        const changes: [string, () => void][] = [
          ["a split", () => run("split-window", "-h", "-t", a)],
          ["a zoom", () => run("resize-pane", "-Z", "-t", a)],
          ["an unzoom", () => run("resize-pane", "-Z", "-t", a)],
          [
            "a resized client",
            () =>
              host("resize-window", "-t", client.pane, "-x", "120", "-y", "40"),
          ],
          [
            "a resized pane",
            () => run("resize-pane", "-t", `${a}.0`, "-x", "30"),
          ],
          [
            "two status lines at the top",
            () => {
              run("set-option", "-t", a, "status", "2");
              run("set-option", "-t", a, "status-position", "top");
            },
          ],
        ];
        for (const [what, change] of changes) {
          change();
          await until(shown, equalTo(listed()), what);
        }
      });
    }

    it("follows its client's view of a window larger than the client as tmux announces each change, with no report between", async () => {
      const a = uniqueName("a");
      // Each pane's cursor stays at its top left, so tmux's offset follows
      // the active pane alone.
      start(a, "exec sleep 600");
      run("resize-window", "-t", a, "-x", "200", "-y", "60");
      const model = watch(a);
      const client = await attachTerminal(a);
      const shown = () => {
        const focus = model.focus;
        return focus?.kind === "client"
          ? {
              focused: [focus.paneId, focus.cell?.row, focus.cell?.column],
              panes: focus.pane?.window?.panes
                ?.map(({ id, geometry }) => [
                  id,
                  geometry?.x,
                  geometry?.y,
                  geometry?.width,
                  geometry?.height,
                ])
                .sort(([x], [y]) => Number(x) - Number(y)),
              onScreen: model.panesOnScreen
                ?.map(({ id }) => id)
                .sort((x, y) => x - y),
            }
          : undefined;
      };
      // tmux's own view: where the client's terminal starts in the window,
      // which tmux leaves empty while the window fits.
      const view = () => {
        const line = run(
          "list-clients",
          "-F",
          "#{client_name}\t#{client_width}\t#{client_height}\t#{window_offset_x}\t#{window_offset_y}",
        )
          .split("\n")
          .find((listed) => listed.startsWith(`${client.name}\t`));
        if (line === undefined) throw new Error(`no client ${client.name}`);
        const [width, height, x, y] = line.split("\t").slice(1).map(Number);
        return { width, height, x, y };
      };
      // tmux's answer: the active pane's cell in the view, every pane's place
      // in the window, and the panes any of which the view shows above the
      // status line at its bottom.
      const listed = () => {
        const { width, height, x, y } = view();
        const panes = run(
          "list-panes",
          "-t",
          a,
          "-F",
          "#{s/%//:pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}\t#{pane_active}",
        )
          .split("\n")
          .map((line) => line.split("\t").map(Number))
          .sort(([p], [q]) => p - q);
        const active = panes.find(([, , , , , isActive]) => isActive === 1);
        if (active === undefined) throw new Error("no active pane");
        return {
          focused: [active[0], active[2] - y, active[1] - x],
          panes: panes.map((pane) => pane.slice(0, 5)),
          onScreen: panes
            .filter(
              ([, left, top, w, h]) =>
                left - x < width &&
                left - x + w > 0 &&
                top - y < height - 1 &&
                top - y + h > 0,
            )
            .map(([pane]) => pane),
        };
      };
      hold(shown);
      await until(shown, equalTo(listed()), "the first view", STARTUP);

      const changes: [string, () => void][] = [
        [
          "a split that makes the new pane active",
          () => run("split-window", "-h", "-t", a, "exec sleep 600"),
        ],
        [
          "a resized window",
          () => run("resize-window", "-t", a, "-x", "240", "-y", "60"),
        ],
        ["a pane switch", () => run("select-pane", "-t", `${a}.0`)],
        [
          "a split that leaves the active pane alone",
          () =>
            run("split-window", "-d", "-h", "-t", `${a}.0`, "exec sleep 600"),
        ],
      ];
      const offsets: number[] = [];
      for (const [what, change] of changes) {
        await reported(model);
        const reports = await reportsDuring(model, async () => {
          change();
          await until(shown, equalTo(listed()), what, AT_ONCE);
        });
        expect(reports, what).toBe(0);
        offsets.push(view().x);
      }
      // tmux moved the view to the new pane past the client's width, again
      // as the window grew, and back at the switch.
      expect(offsets[0]).toBeGreaterThan(0);
      expect(offsets[1]).not.toBe(offsets[0]);
      expect(offsets[2]).toBe(0);
    });

    it("reports each fact of a pane as it changes", async () => {
      const a = uniqueName("a");
      start(a, "sh");
      const id = paneIdOf(a);
      const model = watch(a);
      const pane = () => model.pane(id);
      hold(() => pane()?.window);
      const fact = async (
        what: string,
        read: () => unknown,
        expected: () => unknown,
      ) => until(read, (value) => isDeepStrictEqual(value, expected()), what);
      const display = (format: string) =>
        run("display-message", "-p", "-t", `%${id}`, format);

      await until(pane, (p) => p !== undefined, "the pane", STARTUP);
      await fact(
        "its tty",
        () => pane()?.tty,
        () => display("#{pane_tty}"),
      );
      await fact(
        "its pid",
        () => pane()?.pid,
        () => Number(display("#{pane_pid}")),
      );

      run("select-pane", "-t", `%${id}`, "-T", "a title");
      await fact(
        "its title",
        () => pane()?.title,
        () => "a title",
      );

      run("send-keys", "-t", `%${id}`, "cd /", "Enter");
      await fact(
        "its path",
        () => pane()?.currentPath,
        () => "/",
      );

      run("send-keys", "-t", `%${id}`, "printf abc");
      await fact(
        "its cursor",
        () => pane()?.cursor,
        () => {
          const [x, y, visible] = display(
            "#{cursor_x} #{cursor_y} #{cursor_flag}",
          ).split(" ");
          return { x: Number(x), y: Number(y), visible: visible === "1" };
        },
      );
      run("send-keys", "-t", `%${id}`, "C-u");

      run("copy-mode", "-t", `%${id}`);
      await fact(
        "its mode",
        () => pane()?.mode,
        () => "copy-mode",
      );
      run("send-keys", "-t", `%${id}`, "-X", "cancel");
      await fact(
        "no mode",
        () => [pane()?.mode, pane()?.observation("mode").status],
        () => [undefined, "absent"],
      );

      const mark = "@mark";
      run("set-option", "-p", "-t", `%${id}`, "@mark", "one");
      await fact(
        "an option",
        () => pane()?.variable(mark),
        () => "one",
      );
      run("set-option", "-p", "-t", `%${id}`, "@mark", "two");
      await fact(
        "a changed option",
        () => pane()?.variable(mark),
        () => "two",
      );

      run("send-keys", "-t", `%${id}`, "sleep 60", "Enter");
      await fact(
        "its command",
        () => pane()?.currentCommand,
        () => "sleep",
      );

      run("set-option", "-p", "-t", `%${id}`, "remain-on-exit", "on");
      run("send-keys", "-t", `%${id}`, "C-c");
      run("send-keys", "-t", `%${id}`, "exit 3", "Enter");
      const ending = () => [pane()?.process, pane()?.exit];
      await fact("an exit status", ending, () => [
        { state: "dead" },
        { kind: "status", status: 3 },
      ]);
      if (meetsTmuxVersion(runningTmuxVersion(), RESPAWN_PANE_MIN_VERSION)) {
        run("respawn-pane", "-k", "-t", `%${id}`, "kill -9 $$");
        await fact("a signal", ending, () => [
          { state: "dead" },
          { kind: "signal", signal: display("#{pane_dead_signal}") },
        ]);
        run("respawn-pane", "-k", "-t", `%${id}`, "sh");
        await fact("a running process", ending, () => [
          { state: "running", pid: Number(display("#{pane_pid}")) },
          undefined,
        ]);
        await fact(
          "its new pid",
          () => pane()?.pid,
          () => Number(display("#{pane_pid}")),
        );
      }
    });

    it("reads a path holding a newline, a tab and a backslash whole", async () => {
      const parent = mkdtempSync(join(tmpdir(), "mobx-path-"));
      const dir = join(parent, "a\nb\tc\\d");
      mkdirSync(dir);
      try {
        const a = uniqueName("a");
        run("new-session", "-d", "-s", a, "-c", dir, "sh");
        const id = paneIdOf(a);
        const model = watch(a);
        await until(
          () => model.pane(id)?.currentPath,
          equalTo(realpathSync(dir)),
          "the path",
          STARTUP,
        );
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    it("reports each fact of a client and of the server as it changes, and drops a client as it detaches", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a);
      start(b);
      const transportClosed = deferred<TransportClose>();
      const model = watch(a, { onClose: transportClosed.resolve });
      const client = await attachTerminal(a);
      const terminal = () => {
        const found = model.clients?.find((c) => c.name === client.name);
        return found?.kind === "terminal" ? found : undefined;
      };
      const facts = () => {
        const c = terminal();
        return (
          c && {
            session: c.session?.name,
            tty: c.tty,
            size: [c.width, c.height],
            flags: c.flags,
          }
        );
      };
      const listed = () => {
        const [session, tty, width, height, flags] = run(
          "display-message",
          "-p",
          "-c",
          client.name,
          "#{client_session}\t#{client_tty}\t#{client_width}\t#{client_height}\t#{client_flags}",
        ).split("\t");
        return {
          session,
          tty,
          size: [Number(width), Number(height)],
          flags: flags.split(","),
        };
      };
      hold(facts);
      await until(facts, equalTo(listed()), "the client", STARTUP);
      expect(model.pid).toBe(Number(run("display-message", "-p", "#{pid}")));
      expect(model.connection.status).toBe("ready");

      const changes: [string, () => void][] = [
        [
          "a session switch",
          () => run("switch-client", "-c", client.name, "-t", b),
        ],
        [
          "a resize",
          () =>
            host("resize-window", "-t", client.pane, "-x", "90", "-y", "25"),
        ],
        ["read-only", () => run("switch-client", "-c", client.name, "-r")],
      ];
      for (const [what, change] of changes) {
        change();
        await until(facts, equalTo(listed()), what);
      }
      await until(
        () => terminal()?.activity,
        (time) => time !== undefined && time > 0,
        "its activity",
      );

      run("detach-client", "-t", client.name);
      await until(
        () => model.clients?.map(({ name }) => name),
        (names) => names !== undefined && !names.includes(client.name),
        "the client detached",
      );
      await until(
        () => model.focus?.kind,
        equalTo("none"),
        "no client focused",
      );

      run("kill-server");
      const [connection, end] = await Promise.all([
        until(
          () => model.connection,
          (connection) => connection.status === "closed",
          "the connection closed",
        ),
        transportClosed.promise,
      ]);
      if (end.kind === "exit") {
        expect(end.code).toBe(0);
        expect(connection).toMatchObject({ status: "closed", reason: "exit" });
      } else {
        // Observer writes can encounter a closed pipe as the server exits.
        // Require the underlying write error before accepting that outcome.
        expect(end).toMatchObject({
          kind: "error",
          operation: "write",
          cause: { code: expect.stringMatching(/^(EPIPE|ECONNRESET)$/) },
        });
        expect(connection).toMatchObject({
          status: "closed",
          reason: "transport-error",
        });
      }
    });

    it("finds text on a pane's screen, drawn before or after, past wide characters", async () => {
      const a = uniqueName("a");
      // Each sentinel is split in the command, so only its drawing shows it whole.
      start(
        a,
        "stty -echo; printf '\\033[3;5HEAR''LY-1'; read reply; printf '\\033[2J\\033[12;20H\\344\\270\\255WI''DE-1'; exec sleep 600",
      );
      const id = paneIdOf(a);
      const model = watch(a);
      const find = (text: string) => () =>
        model.pane(id)?.content?.screen.find(text);
      const captures = () =>
        sent.filter((command) => command.includes("capture-pane"));
      hold(find("EARLY-1"));
      await until(
        find("EARLY-1"),
        equalTo([{ row: 2, column: 4 }]),
        "text already on screen",
        STARTUP,
      );
      expect(captures()).toHaveLength(1);

      run("send-keys", "-t", `%${id}`, "Enter");
      await until(
        find("WIDE-1"),
        equalTo([{ row: 11, column: 21 }]),
        "text after a wide character",
      );
      await until(find("EARLY-1"), equalTo([]), "the old text gone");
      expect(captures()).toHaveLength(1);
      if (meetsTmuxVersion(runningTmuxVersion(), RESPAWN_PANE_MIN_VERSION)) {
        run("respawn-pane", "-k", "-t", `%${id}`, "exec sleep 600");
        await until(find("WIDE-1"), equalTo([]), "the old process's text gone");
        expect(captures()).toHaveLength(2);
      }

      for (const stop of holds.splice(0)) stop();
      await until(
        () => model.held,
        equalTo({ subscriptions: [], panes: [] }),
        "the screen released",
      );
    });

    it("shows the linked window's zoom, restore and resize at each layout notice", async () => {
      start("work", "exec sleep 60");
      start("review", "exec sleep 60");
      run("set-option", "-w", "-t", "work", "pane-border-status", "top");
      run("split-window", "-dh", "-l", "39", "-t", "work", "exec sleep 60");
      run("link-window", "-d", "-s", "work", "-t", "review:4");
      const left = paneIdOf("review:4.0");
      const right = paneIdOf("review:4.1");
      const model = watchWhole("review");
      const overlay = () => {
        const pane = model.pane(left);
        const zoom = pane?.window?.zoomedPane;
        return {
          zoom: zoom?.id,
          left: pane?.visibleBounds,
          right: model.pane(right)?.visibleBounds,
        };
      };
      const geometry = () => model.pane(left)?.geometry;
      const picks: string[][] = [];
      holds.push(
        autorun(() => {
          if (model.sessions)
            picks.push(model.sessions.map((s) => s.id + " " + s.name));
        }),
      );
      hold(geometry);
      const seen: ReturnType<typeof overlay>[] = [];
      holds.push(
        reaction(overlay, (value) => seen.push(value), {
          equals: isDeepStrictEqual,
        }),
      );
      await when(
        () =>
          model.pane(left)?.window?.zoomed === false &&
          overlay().left !== undefined &&
          geometry() !== undefined,
        {
          timeout: STARTUP,
        },
      );
      const split = {
        zoom: undefined,
        left: { x: 0, y: 0, cols: 60, rows: 30 },
        right: { x: 61, y: 0, cols: 39, rows: 30 },
      };
      expect(overlay()).toEqual(split);
      expect(geometry()).toMatchObject({ x: 0, y: 1, width: 60, height: 29 });
      expect(picks.at(-1)?.slice().sort()).toEqual(["0 work", "1 review"]);
      picks.length = 0;
      seen.length = 0;

      // [LAW:no-ambient-temporal-coupling] Check the reaction at the
      // notification, before the model can get a reply to a new query.
      const windowId = model.pane(left)?.window?.id;
      const resize = async (...args: string[]) => {
        const notice = waitForEvent(
          model.client,
          "layout-change",
          (event) => event.windowId === windowId,
        );
        run("resize-pane", "-t", `%${left}`, ...args);
        await notice;
      };
      await resize("-Z");
      expect(seen).toEqual([
        {
          zoom: left,
          left: { x: 0, y: 0, cols: 100, rows: 30 },
          right: undefined,
        },
      ]);
      await resize("-Z");
      expect(seen.slice(1)).toEqual([split]);
      await resize("-x", "40");
      expect(seen.slice(2)).toEqual([
        {
          zoom: undefined,
          left: { x: 0, y: 0, cols: 40, rows: 30 },
          right: { x: 41, y: 0, cols: 59, rows: 30 },
        },
      ]);
      expect(picks).toEqual([]);
    });

    it("reads a pane's geometry and takes its screen again as tmux's layout notice arrives", async () => {
      const a = uniqueName("a");
      start(a, "exec sleep 600");
      // A border status line puts each pane a row inside its layout cell.
      run("set-option", "-w", "-t", a, "pane-border-status", "top");
      const id = paneIdOf(a);
      const windowId = Number(
        run("display-message", "-p", "-t", a, "#{s/@//:window_id}"),
      );
      const model = watch(a);
      const captures = () =>
        sent.filter((command) => command.includes("capture-pane")).length;
      const geometry = () => model.pane(id)?.geometry;
      const asTmux = (pane: number) => {
        const [x, y, width, height] = run(
          "display-message",
          "-p",
          "-t",
          `%${pane}`,
          "#{pane_left} #{pane_top} #{pane_width} #{pane_height}",
        )
          .split(" ")
          .map(Number);
        return { paneId: pane, x, y, width, height };
      };
      const rows = () => model.pane(id)?.content?.screen.rows;
      hold(geometry);
      hold(rows);
      await until(
        () => [geometry(), rows()?.[0]?.length],
        equalTo([asTmux(id), 100]),
        "the pane and its screen",
        STARTUP,
      );
      expect(captures()).toBe(1);

      // Read by a listener after the model's, as the notice reaches it.
      const atNotice: number[] = [];
      model.client.on("layout-change", (ev) => {
        if (ev.windowId === windowId) atNotice.push(captures());
      });
      // A line sent now is answered after the model's read of the notice.
      const answered = async (notices: number) => {
        await readUntil(
          () => atNotice.length,
          (count) => count >= notices,
          "the layout notice",
        );
        await model.client.execute("display-message -p ''");
      };
      run("split-window", "-h", "-t", a, "exec sleep 600");
      await answered(1);
      expect(atNotice[0]).toBe(2);
      expect(geometry()).toEqual(asTmux(id));
      await until(
        () => rows()?.[0]?.length,
        equalTo(asTmux(id).width),
        "the screen at its new width",
      );

      // A split beside it leaves the pane's cell as it was: its geometry
      // stays tmux's, and its screen is not taken again.
      const right = paneIdOf(`${a}.1`);
      run("split-window", "-v", "-t", `%${right}`, "exec sleep 600");
      await answered(2);
      expect(atNotice[1]).toBe(2);
      expect(geometry()).toEqual(asTmux(id));
      expect(captures()).toBe(2);
    });

    it("draws a pane's output as tmux sends it, piece by piece, and is sent none once released", async () => {
      const a = uniqueName("a");
      start(a, "exec sleep 600");
      const id = paneIdOf(a);
      const model = watch(a);
      const captures = () =>
        sent.filter((command) => command.includes("capture-pane"));
      const find = (text: string) => () =>
        model.pane(id)?.content?.screen.find(text);
      const stop = autorun(() => void find("PIECE-7")());
      await until(find("PIECE-7"), equalTo([]), "the screen drawn", STARTUP);

      // The second write is drawn after the first on its line: only the
      // drawing of both holds the whole text.
      await draw(id, "\x1b[5;10HPIE", "PIE");
      await draw(id, "\x1b[5;13HCE-7", "PIECE-7");
      await until(
        find("PIECE-7"),
        equalTo([{ row: 4, column: 9 }]),
        "text drawn in two writes",
      );
      expect(captures()).toHaveLength(1);

      stop();
      await until(
        () => model.held,
        equalTo({ subscriptions: [], panes: [] }),
        "the screen released",
      );
      await readUntil(
        commands,
        (now) => now.includes(`refresh-client -A '%${id}:pause'`),
        "the pane paused",
      );
      // tmux runs one client's commands in order: the pause has run.
      await model.client.execute("display-message -p paused");
      const before = outputsOf(id);
      await draw(id, "\x1b[8;1HAFTER-1", "AFTER-1");
      // tmux queues a reply to this client behind any output it holds for it.
      await model.client.execute("display-message -p drawn");
      expect(outputsOf(id)).toBe(before);
    });

    it("follows panes split, resized and zoomed in a session it is not attached to", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a);
      start(b);
      const model = watch(a);
      const read = () =>
        model.sessions
          ?.find((session) => session.name === b)
          ?.windows?.flatMap(({ window }) => window.panes ?? [])
          .map(({ id, geometry }) => [
            id,
            geometry?.x,
            geometry?.y,
            geometry?.width,
            geometry?.height,
          ])
          .sort(([x], [y]) => Number(x) - Number(y));
      const listed = () =>
        run(
          "list-panes",
          "-s",
          "-t",
          b,
          "-F",
          "#{s/%//:pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}",
        )
          .split("\n")
          .map((line) => line.split("\t").map(Number))
          .sort(([x], [y]) => x - y);
      hold(read);
      await until(
        read,
        equalTo(listed()),
        "the other session's panes",
        STARTUP,
      );

      const changes: [string, () => void][] = [
        ["a split", () => run("split-window", "-h", "-t", b)],
        [
          "a resized pane",
          () => run("resize-pane", "-t", `${b}.0`, "-x", "30"),
        ],
        ["a zoom", () => run("resize-pane", "-Z", "-t", `${b}.0`)],
        ["an unzoom", () => run("resize-pane", "-Z", "-t", `${b}.0`)],
      ];
      for (const [what, change] of changes) {
        change();
        await until(read, equalTo(listed()), what);
      }
    });

    it("hands a sink a pane's output until it is released", async () => {
      const a = uniqueName("a");
      start(a, "cat");
      const id = paneIdOf(a);
      const model = watch(a);
      hold(() => model.pane(id)?.content);
      await until(
        () => model.pane(id)?.content,
        (content) => content !== undefined,
        "the pane's content",
        STARTUP,
      );
      let text = "";
      const decoder = new TextDecoder();
      const release = model.pane(id)?.content?.output({
        write: (chunk: ChunkPayload) => {
          text += decoder.decode(chunk.data);
        },
        end: () => {},
      });
      expect(model.held.panes).toEqual([id]);
      run("send-keys", "-t", `%${id}`, "hello", "Enter");
      await readUntil(
        () => text,
        (t) => t.includes("hello"),
        "the pane's output",
      );
      release?.();
      expect(model.held.panes).toEqual([]);
    });

    function watchWhole(session: string): ServerModel {
      server = watchServer({
        socketName: inner,
        session: "=" + session,
        env: ENV,
      });
      return server;
    }

    const attached = (session: string) =>
      Number(run("display-message", "-pt", session, "#{session_attached}"));

    it("observes zoom through a helper while the primary receives no replies or samples", async () => {
      start("work", "exec sleep 60");
      start("other", "exec sleep 60");
      run("split-window", "-dh", "-t", "other", "exec sleep 60");
      const id = paneIdOf("other");
      // [LAW:verifiable-goals] Isolate the helper's delivery from every
      // other source, regardless of when tmux checks subscriptions.
      let paused = false;
      const pending: (() => void)[] = [];
      const model = watch("work", {
        receive: (deliver) => {
          if (paused) pending.push(deliver);
          else deliver();
        },
      });
      const pane = () => model.pane(id);
      hold(() => pane()?.content);
      hold(() => pane()?.visibleBounds);
      await when(
        () => pane()?.content !== undefined && pane()?.window?.zoomed === false,
        { timeout: STARTUP },
      );
      const split = pane()?.visibleBounds;
      expect(split?.cols).toBeLessThan(100);
      expect(attached("other")).toBe(1);

      paused = true;
      run("resize-pane", "-Z", "-t", `%${id}`);
      await when(() => pane()?.window?.zoomedPane?.id === id, {
        timeout: SECOND,
      });
      expect(pane()?.visibleBounds).toEqual({
        x: 0,
        y: 0,
        cols: 100,
        rows: 30,
      });
      run("resize-pane", "-Z", "-t", `%${id}`);
      await when(() => pane()?.window?.zoomed === false, {
        timeout: SECOND,
      });
      expect(pane()?.visibleBounds).toEqual(split);
      paused = false;
      for (const deliver of pending) deliver();
    });

    it("shares a watcher only while another session's screens or output need one", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a, "exec sleep 600");
      start(b, "printf FIRST; exec sleep 600");
      const id = paneIdOf(b);
      run("split-window", "-d", "-t", b, "printf SECOND; exec sleep 600");
      const size = () =>
        run(
          "display-message",
          "-pt",
          b,
          "#{window_width}x#{window_height} #{pane_id}",
        );
      const before = size();
      const model = watchWhole(a);
      const lists: string[][] = [];
      holds.push(
        autorun(() => {
          if (model.clients) lists.push(model.clients.map((c) => c.name));
        }),
      );
      hold(() => model.focus);
      await until(() => model.panes?.length, equalTo(3), "the panes", STARTUP);
      expect(attached(b)).toBe(0);

      const read = () =>
        model.panes
          ?.filter((p) => p.id !== paneId)
          .map((p) => p.content?.screen.rows?.[0].trimEnd());
      const paneId = paneIdOf(a);
      const stop = autorun(() => void read());
      await until(
        read,
        equalTo(["FIRST", "SECOND"]),
        "the other screens",
        STARTUP,
      );
      expect(attached(b)).toBe(1);
      expect(size()).toBe(before);
      expect(model.focus).toEqual({ kind: "none" });
      const output: string[] = [];
      let ends = 0;
      const release = model.pane(id)?.content?.output({
        write: (chunk) => output.push(new TextDecoder().decode(chunk.data)),
        end: () => {
          ends++;
        },
      });
      stop();
      await until(() => model.held.panes, equalTo([id]), "only the sink");
      await draw(id, "OUTPUT", "OUTPUT");
      await readUntil(
        () => output.join(""),
        equalTo("OUTPUT"),
        "the sink alone",
      );
      release?.();
      await readUntil(() => attached(b), equalTo(0), "the last sink detached");
      expect(ends).toBe(1);
      expect(lists.length).toBeGreaterThan(0);
      expect(lists.flat()).toEqual([]);
      expect(model.held.panes).toEqual([]);
    });

    it("reports a detached helper on the saved pane and resumes with a fresh preview", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a, "printf PRIMARY; exec sleep 600");
      const model = watchWhole(a);
      const rows = () =>
        model.panes?.find((p) => p.id !== main)?.content?.screen.rows;
      const main = paneIdOf(a);
      const stop = autorun(() => void rows());
      await until(
        () => model.ownSession?.name,
        equalTo(a),
        "the first session",
        STARTUP,
      );
      start(b, "printf LATER; exec sleep 600");
      const id = paneIdOf(b);
      await until(
        () => rows()?.[0].trimEnd(),
        equalTo("LATER"),
        "the new session",
        STARTUP,
      );
      const session = run("display-message", "-pt", b, "#{session_id}");
      const pane = model.pane(id);
      if (!pane) throw new Error("missing remote pane");
      const preview = () => pane.preview;
      const stopPreview = autorun(() => void preview());
      const firstRow = () => {
        const state = preview();
        if (state.status === "interrupted") return state.error.message;
        return state.status === "live" ? state.rows[0].trimEnd() : state.status;
      };
      await until(firstRow, equalTo("LATER"), "shared live preview");
      expect(attached(b)).toBe(1);
      run("resize-window", "-t", b, "-y", "18");
      await until(() => rows()?.length, equalTo(18), "the new size", AT_ONCE);
      run("resize-window", "-t", b, "-y", "30");
      await until(
        () => rows()?.length,
        equalTo(30),
        "the original size",
        AT_ONCE,
      );
      let ends = 0;
      const release = pane.content?.output({
        write: () => undefined,
        end: () => {
          ends++;
        },
      });
      const helper = run("list-clients", "-t", b, "-F", "#{client_name}");
      run("detach-client", "-t", helper);
      const lost = await until(
        preview,
        (state) => state.status === "interrupted",
        "the pane's interruption",
      );
      const failure = await until(
        () => model.failures.get("session " + session),
        (error) => error instanceof Error,
        "the detach",
      );
      expect(lost).toMatchObject({ error: failure });
      expect(rows()).toBeUndefined();
      expect(model.connection.status).toBe("ready");
      expect(ends).toBe(1);
      release?.();
      expect(ends).toBe(1);
      stop();

      // [LAW:behavior-not-structure] The primary still delivers a picture.
      // Only dropping the last remote observer permits another attachment.
      await until(
        () => model.pane(main)?.content?.screen.rows?.[0].trimEnd(),
        equalTo("PRIMARY"),
        "the primary screen after detach",
        STARTUP,
      );
      expect(preview().status).toBe("interrupted");
      expect(attached(b)).toBe(0);
      stopPreview();
      await draw(id, "\r\x1b[2KFRESH", "FRESH");
      const resumed: string[] = [];
      const stopRetry = reaction(firstRow, (row) => resumed.push(row), {
        fireImmediately: true,
      });
      await readUntil(
        () => resumed.at(-1),
        equalTo("FRESH"),
        "the new watch",
        STARTUP,
      );
      expect(resumed).toEqual(["waiting", "FRESH"]);
      expect(rows()?.[0].trimEnd()).toBe("FRESH");
      expect(attached(b)).toBe(1);
      stopRetry();
      await readUntil(() => attached(b), equalTo(0), "the last preview closed");
      model.dispose();
      await readUntil(() => attached(a), equalTo(0), "the primary closed");
    });

    it("delivers a linked pane once and keeps unrelated control clients visible", async () => {
      const [a, b] = [uniqueName("a"), uniqueName("b")];
      start(a, "exec sleep 600");
      start(b, "exec sleep 600");
      const linked = paneIdOf(a);
      const other = paneIdOf(b);
      run("link-window", "-d", "-s", a, "-t", b + ":8");
      const model = watchWhole(a);
      const peer = watchServer({
        socketName: inner,
        session: "=" + a,
        env: ENV,
      });
      try {
        const read = () => model.pane(other)?.content?.screen.rows?.length;
        hold(read);
        hold(() => model.clients);
        await until(read, equalTo(30), "the second session", STARTUP);
        await until(
          () => model.clients?.length,
          equalTo(1),
          "only the independent client",
        );
        expect(model.clients?.[0]?.session?.name).toBe(a);
        const output: string[] = [];
        const release = model.pane(linked)?.content?.output({
          write: (c) => output.push(new TextDecoder().decode(c.data)),
          end: () => undefined,
        });
        await draw(linked, "LINKED", "LINKED");
        await draw(linked, "END", "END");
        await readUntil(
          () => output.join(""),
          (text) => text.includes("END"),
          "linked output",
        );
        release?.();
        expect(output.join("")).toBe("LINKEDEND");
      } finally {
        peer.dispose();
      }
    });

    it("sends commands as observation starts and stops, none while idle, and adds no hook or option", async () => {
      const a = uniqueName("a");
      start(a);
      const settings = () =>
        [
          "show-hooks -g",
          `show-hooks -t ${a}`,
          `show-hooks -w -t ${a}`,
          `show-hooks -p -t ${a}`,
          "show-options -g",
          "show-options -s",
          "show-options -gw",
          `show-options -t ${a}`,
          `show-options -w -t ${a}`,
          `show-options -p -t ${a}`,
        ]
          .map((command) => run(...command.split(" ")))
          .join("\n");
      const before = settings();
      const model = watch(a);
      const client = await attachTerminal(a);
      const id = clientPane(client.name);
      const everything = () => [
        model.focus,
        model.panesOnScreen,
        model.pane(id)?.content?.screen.rows,
        model.pane(id)?.title,
        model.pane(id)?.cursor,
      ];
      const stop = autorun(() => void everything());
      await until(
        () => model.pane(id)?.content?.screen.rows,
        (rows) => rows !== undefined,
        "the screen",
        STARTUP,
      );
      await until(
        () => model.focus?.kind,
        (kind) => kind === "client",
        "the focus",
      );
      // The screen's pane is the one whose output tmux sends.
      expect(commands()).toContain(`refresh-client -A '%${id}:continue'`);

      // Idle: tmux reports nothing, so the model sends nothing.
      const busy = sent.length;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(sent.slice(busy)).toEqual([]);
      expect(settings()).toBe(before);

      const opened = model.held.subscriptions.map(
        (subscription) => subscription.name,
      );
      expect(opened.length).toBeGreaterThan(0);
      const observed = sent.length;
      stop();
      await until(
        () => model.held,
        equalTo({ subscriptions: [], panes: [] }),
        "everything released",
      );
      const closing = [
        ...opened.map((name) => `refresh-client -B '${name}'`),
        `refresh-client -A '%${id}:pause'`,
      ];
      await readUntil(
        () => commands().slice(observed),
        (now) => closing.every((command) => now.includes(command)),
        "each subscription closed and the pane paused",
      );
      expect(settings()).toBe(before);
    });

    it("reads an option's text without running the jobs it names", async () => {
      const a = uniqueName("a");
      start(a);
      const marker = join(mkdtempSync(join(tmpdir(), "mobx-job-")), "ran");
      const option = `#(touch ${marker})`;
      run("set-option", "-t", a, "status-right", option);
      const model = watch(a);
      const name = "status-right";
      const read = () => model.ownSession?.variable(name);
      hold(read);
      await until(read, equalTo(option), "the option's text", STARTUP);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(existsSync(marker)).toBe(false);
    });
  },
);

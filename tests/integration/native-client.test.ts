import { describe, expect, it, type TestContext } from "vitest";
import {
  connect,
  TmuxCommandError,
  TransportClosedError,
} from "@promptctl/tmux-control-mode-js";
import {
  hexBytes,
  rawInputCapture,
  readUntil,
  tmux,
  uniqueSocket,
  withSecondClient,
} from "../helpers/integration.js";
import { killTmuxServer, processAlive } from "../helpers/reap-test-sockets.js";

// [LAW:effects-at-boundaries] Only the fixture creates a server. Each client
// uses the built package's public entry point and borrows that session.
function server(
  { onTestFinished }: TestContext,
  command: readonly string[] = ["sleep", "60"],
) {
  const socketName = uniqueSocket("native");
  const run = (...args: string[]) => tmux(socketName, args);
  onTestFinished(() => {
    killTmuxServer(socketName);
  });
  run("new-session", "-ds", "work", "-n", "seed", ...command);
  async function attach(session?: string, env?: NodeJS.ProcessEnv) {
    const client = await connect({ socketName, session, env });
    onTestFinished(() => client.close());
    return client;
  }
  return { socketName, run, attach };
}

describe.skipIf(process.env.TMUX_INTEGRATION !== "1")(
  "native client on a private tmux server",
  () => {
    it("attaches by native ID without resizing other clients or updating the session environment", async (context) => {
      const { socketName, run, attach } = server(context);
      run("set-option", "-g", "window-size", "smallest");
      run("new-session", "-ds", "other", "sleep 60");
      await withSecondClient(socketName, "work", async (user) => {
        await user.setSize(120, 40);
        run("set-environment", "-t", "work", "SSH_AUTH_SOCK", "/original");
        const client = await attach("$0", {
          ...process.env,
          SSH_AUTH_SOCK: "/new",
        });
        expect(
          await client.exec(
            "display-message -p '#{session_id} #{session_name}'",
          ),
        ).toEqual(["$0 work"]);
        await client.exec("refresh-client -C 50x20");
        expect(
          run(
            "display-message",
            "-pt",
            "work",
            "#{window_width}x#{window_height}",
          ),
        ).toBe("120x40");
        expect(run("show-environment", "-t", "work", "SSH_AUTH_SOCK")).toBe(
          "SSH_AUTH_SOCK=/original",
        );
      });
    });

    it("keeps a native session target ending in a semicolon distinct from its prefix", async (context) => {
      const { run, attach } = server(context);
      run("new-session", "-ds", "work\\;", "sleep 60");
      const client = await attach("=work;");
      expect(
        await client.exec(["display-message", "-p", "#{session_name}"]),
      ).toEqual(["work;"]);
    });

    it("refuses a missing server and reports tmux's Unicode diagnostic for a missing session", async (context) => {
      const socketName = uniqueSocket("absent");
      context.onTestFinished(() => {
        killTmuxServer(socketName);
      });
      const home = process.env.TMUX_TMPDIR;
      const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home };
      await expect(connect({ socketName, env })).rejects.toThrow(
        /error connecting to|no server running/,
      );

      const { run, attach } = server(context);
      await expect(attach("=Málaga")).rejects.toThrow(
        /can't find session.*Málaga/,
      );
      expect(run("list-sessions", "-F", "#{session_name}")).toBe("work");
      expect(run("list-clients")).toBe("");
    });

    it("keeps blank rows, surrounding spaces and UTF-8 across a compound reply", async (context) => {
      const client = await server(context).attach();
      expect(
        await client.exec(
          "display-message -p '' ; display-message -p '  雪 #S  ' ; display-message -p ''",
        ),
      ).toEqual(["", "  雪 work  ", ""]);
    });

    it("passes a literal argument through send-keys and returns no lines for an empty success", async (context) => {
      const input = rawInputCapture();
      context.onTestFinished(input.dispose);
      const { run, attach } = server(context, input.command);
      await readUntil(
        () => run("display-message", "-pt", "%0", "#{pane_current_command}"),
        (command) => command === "cat",
        "raw input reader ready",
      );
      const client = await attach("=work");
      const [pane] = await client.exec(["list-panes", "-F", "#{pane_id}"]);
      expect(pane).toBe("%0");
      const text = "-a #S $HOME ; 'two words' \\ 雪\nMálaga";
      expect(
        await client.exec(["send-keys", "-t", pane, "-l", "--", text]),
      ).toEqual([]);
      const expected = hexBytes(Buffer.from(text));
      expect(
        await readUntil(
          input.hex,
          (bytes) => bytes.length >= expected.length,
          "raw input",
        ),
      ).toBe(expected);
    });

    it("reports a refusal after a partial mutation without replaying it or losing the next reply", async (context) => {
      const client = await server(context).attach();
      await client.exec("set-option -g @result start");
      const partial = client.exec(
        "set-option -ag @result +once ; has-session -t =Málaga ; set-option -g @result wrong",
      );
      const next = client.exec(["show-options", "-gqv", "@result"]);
      await expect(partial).rejects.toBeInstanceOf(TmuxCommandError);
      await expect(partial).rejects.toThrow(/can't find session.*Málaga/);
      expect(await next).toEqual(["start+once"]);
    });

    it("rejects malformed lines and NUL arguments before any prefix can run", async (context) => {
      const client = await server(context).attach();
      await expect(client.exec("")).rejects.toThrow();
      await expect(
        client.exec("set -g @prefix wrong\nlist-panes"),
      ).rejects.toThrow();
      await expect(
        client.exec(["set", "-g", "@prefix", "wrong\0suffix"]),
      ).rejects.toThrow();
      expect(await client.exec("show-options -gqv @prefix")).toEqual([]);
    });

    it("delivers raw bytes while a command is blocked between two replies", async (context) => {
      const { run, attach } = server(context, [
        "/bin/sh",
        "-c",
        "stty raw -echo && printf READY && exec cat",
      ]);
      await readUntil(
        () => run("capture-pane", "-pt", "%0"),
        (text) => text === "READY",
        "raw pane ready",
      );
      const client = await attach();
      const chunks: Uint8Array[] = [];
      const panes = new Set<string>();
      client.on("output", ({ pane_id, data }) => {
        chunks.push(data);
        panes.add(pane_id);
      });

      // [LAW:no-ambient-temporal-coupling] The pane cannot echo until the first
      // command has run. Only an independent client can release the last one.
      const line = client.exec(
        "display-message -p before ; send-keys -t %0 -H ff 00 5c c3 a9 ; wait-for resume ; display-message -p after",
      );
      const next = client.exec("display-message -p next");
      const output = readUntil(
        () => Buffer.concat(chunks),
        (b) => b.length >= 5,
        "pane output before release",
      ).finally(() => run("wait-for", "-S", "resume"));
      const [bytes, reply, following] = await Promise.all([output, line, next]);
      expect(bytes).toEqual(Buffer.from([0xff, 0, 0x5c, 0xc3, 0xa9]));
      expect([...panes]).toEqual(["%0"]);
      expect(reply).toEqual(["before", "after"]);
      expect(following).toEqual(["next"]);
    });

    it("unsubscribes each registration independently as another client renames the window", async (context) => {
      const { run, attach } = server(context);
      const client = await attach();
      const names: string[] = [];
      const record = ({ window_name }: { window_name: string }) =>
        names.push(window_name);
      const first = client.on("window-renamed", record);
      const second = client.on("window-renamed", record);
      const seen: string[] = [];
      client.on("window-renamed", ({ window_id, window_name }) =>
        seen.push(window_id + " " + window_name),
      );
      async function rename(name: string) {
        run("rename-window", "-t", "@0", name);
        await readUntil(
          () => seen,
          (events) => events.includes("@0 " + name),
          "window-renamed " + name,
        );
      }
      await rename("dos 雪");
      first();
      first();
      await rename("uno");
      second();
      await rename("ninguno");
      expect(names).toEqual(["dos 雪", "dos 雪", "uno"]);
    });

    it("refuses further commands on close while leaving the borrowed pane alive", async (context) => {
      const { run, attach } = server(context);
      const client = await attach();
      client.close();
      await expect(client.exec("list-panes")).rejects.toBeInstanceOf(
        TransportClosedError,
      );
      await readUntil(
        () => run("list-clients"),
        (clients) => clients === "",
        "client detached",
      );
      expect(run("list-panes", "-F", "#{pane_id} #{pane_dead}")).toBe("%0 0");
    });

    it("keeps a wait-exit reply across detach and releases only the client on close", async (context) => {
      const { run, attach } = server(context);
      const client = await attach();
      const pid = Number(run("list-clients", "-F", "#{client_pid}"));
      expect(pid).toBeGreaterThan(0);
      await client.exec("refresh-client -f wait-exit");
      const exits: unknown[] = [];
      client.on("exit", (event) => exits.push(event));

      // [LAW:no-ambient-temporal-coupling] The server has accepted the
      // line. It cannot print the last reply until we have observed %exit.
      const answer = client.exec(
        "set -g @started yes ; wait-for resume ; display-message -p late",
      );
      await readUntil(
        () => run("show-options", "-gqv", "@started"),
        (v) => v === "yes",
        "command reached the gate",
      );
      run("detach-client", "-s", "work");
      await readUntil(
        () => exits.length,
        (n) => n === 1,
        "tmux exit announcement",
      );
      await expect(client.exec("list-panes")).rejects.toBeInstanceOf(
        TransportClosedError,
      );
      run("wait-for", "-S", "resume");
      await expect(answer).resolves.toEqual(["late"]);
      expect(processAlive(pid)).toBe(true);
      client.close();
      await readUntil(
        () => processAlive(pid),
        (alive) => !alive,
        "control process to exit",
      );
      expect(exits).toHaveLength(1);
      expect(
        run("list-panes", "-t", "work", "-F", "#{pane_id} #{pane_dead}"),
      ).toBe("%0 0");
    });

    it("reports exit and rejects an unanswered command after an external detach", async (context) => {
      const { run, attach } = server(context);
      const client = await attach();
      const exits: (string | undefined)[] = [];
      client.on("exit", ({ reason }) => exits.push(reason));
      const pending = client.exec(
        "set -g @started yes ; wait-for resume ; display-message -p late",
      );
      await readUntil(
        () => run("show-options", "-gqv", "@started"),
        (v) => v === "yes",
        "command reached tmux",
      );
      run("detach-client", "-s", "work");
      await expect(pending).rejects.toBeInstanceOf(TransportClosedError);
      run("wait-for", "-S", "resume");
      await readUntil(
        () => exits,
        (events) => events.length > 0,
        "client exit",
      );
      await expect(client.exec("list-panes")).rejects.toBeInstanceOf(
        TransportClosedError,
      );
      expect(exits).toHaveLength(1);
    });
  },
);

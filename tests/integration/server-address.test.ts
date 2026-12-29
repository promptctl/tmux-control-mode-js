import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  isTmuxServerAlive,
  listTmuxSocketNames,
  spawnTmux,
  tmuxSocketDir,
  type TransportClose,
} from "../../src/transport/index.js";
import { requireTestRunDirectory } from "../helpers/reap-test-sockets.js";

function privateDirectory(
  onTestFinished: (cleanup: () => void) => void,
  canRemove = () => true,
): string {
  const run = requireTestRunDirectory(process.env);
  const dir = mkdtempSync(join(run, "address-"));
  onTestFinished(() => {
    if (canRemove()) rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

it.skipIf(process.env.TMUX_INTEGRATION !== "1")(
  "attaches and probes distinct named and relative-path servers with the same spelling",
  ({ onTestFinished }) => {
    const pendingShutdown = new Set<"-L" | "-S">();
    // Vitest finishes in reverse registration order. Keep the sockets if a
    // kill-session failed or could not confirm that a partially started fixture ended.
    const dir = privateDirectory(
      onTestFinished,
      () => pendingShutdown.size === 0,
    );
    const name = "same.sock";
    const namedDir = join(dir, "named");
    const ambientDir = join(dir, "empty");
    mkdirSync(namedDir, { mode: 0o700 });
    mkdirSync(ambientDir, { mode: 0o700 });
    const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
    const cli = (flag: "-L" | "-S", ...args: string[]) =>
      execFileSync("tmux", ["-f", "/dev/null", flag, name, ...args], {
        cwd: dir,
        env: { ...env, TMUX_TMPDIR: namedDir },
        timeout: 3000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      });
    for (const [flag, session] of [
      ["-L", "named"],
      ["-S", "path"],
    ] as const) {
      pendingShutdown.add(flag);
      onTestFinished(() => {
        cli(flag, "-N", "kill-session", "-t", `=${session}`);
        pendingShutdown.delete(flag);
      });
      cli(flag, "new-session", "-d", "-s", session, "/bin/sleep", "30");
    }
    const launcherLog = join(dir, "launcher.log");
    writeFileSync(
      join(dir, "launch tmux"),
      '#!/bin/sh\nprintf "%s\\n" "$TMUX_TMPDIR" >> "$TMUX_FIXTURE_LOG"\nexec tmux "$@"\n',
      { mode: 0o700 },
    );

    // A subprocess can change cwd without moving the Vitest worker or
    // resolving the relative socket against the repository.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import { join } from "node:path";
      import { when } from "mobx";
      import { connect } from "@promptctl/tmux-control-mode-js";
      import { watchServer } from "@promptctl/tmux-control-mode-js/mobx";
      import { isTmuxServerAlive, listTmuxSocketNames } from "@promptctl/tmux-control-mode-js/transport";

      const [dir, name, namedDir, launcherLog] = process.argv.slice(1);
      process.chdir(dir);
      const env = Object.create({ ...process.env, TMUX_TMPDIR: namedDir, TMUX_FIXTURE_LOG: launcherLog });
      const tmuxPath = join(dir, "launch tmux");
      const named = Object.create({ socketName: name, tmuxPath, env });
      const path = Object.defineProperty({ tmuxPath, env }, "socketPath", { get: () => name });

      for (const [options, session] of [[named, "named"], [path, "path"]]) {
        const client = await connect(options);
        try {
          assert.deepEqual(await client.exec(["display-message", "-p", "#{session_name}"]), [session]);
          assert.equal(isTmuxServerAlive(options), true);
        } finally {
          client.close();
        }
      }
      assert.deepEqual(listTmuxSocketNames({ env }), [name]);
      const server = watchServer(path);
      try {
        await when(() => server.sessions?.some((session) => session.name === "path"), { timeout: 4000 });
      } finally {
        server.dispose();
      }

      process.chdir(join(dir, "empty"));
      assert.equal(isTmuxServerAlive(path), false);
      assert.equal(isTmuxServerAlive(named), true);
    `,
        dir,
        name,
        namedDir,
        launcherLog,
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: { ...env, TMUX_TMPDIR: ambientDir },
        timeout: 10_000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    expect(readFileSync(launcherLog, "utf8")).toContain(`${namedDir}\n`);
  },
);

it("rejects competing global addresses and forwards command flags unchanged", async ({
  onTestFinished,
}) => {
  const dir = privateDirectory(onTestFinished);
  const tmuxPath = join(dir, "inspect-argv");
  writeFileSync(tmuxPath, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const options = { socketPath: join(dir, "chosen"), tmuxPath };

  for (const args of [
    ["-L", "other"],
    ["-uSother"],
    ["-T", "-Lfeatures", "-Sother"],
  ]) {
    expect(() => spawnTmux(args, options)).toThrow(/cannot set -L or -S/);
  }

  const args = ["-f", "-Lconfig", "capture-pane", "-S", "-4"];
  const transport = spawnTmux(args, options);
  onTestFinished(() => transport.close());
  let output = "";
  transport.onData((data) => (output += data));
  const close = await new Promise<TransportClose>((resolve) =>
    transport.onClose(resolve),
  );
  expect(close).toMatchObject({ kind: "exit", code: 0 });
  expect(output.trimEnd().split("\n").slice(2)).toEqual([
    "-S",
    options.socketPath,
    ...args,
  ]);
});

it("discovers, probes and launches in the namespace of a hidden environment getter", async ({
  onTestFinished,
}) => {
  const dir = privateDirectory(onTestFinished);
  const socketName = "chosen";
  const socketDir = tmuxSocketDir({ env: { TMUX_TMPDIR: dir } });
  mkdirSync(socketDir);
  writeFileSync(join(socketDir, socketName), "");
  const tmuxPath = join(dir, "inspect-namespace");
  writeFileSync(
    tmuxPath,
    '#!/bin/sh\nprintf "%s\\n" "$TMUX_TMPDIR"\ntest "$TMUX_TMPDIR" = "$EXPECTED_TMPDIR"\n',
    { mode: 0o700 },
  );

  let namespaceReads = 0;
  const env: Record<string, string | undefined> = Object.create(
    Object.defineProperty({ EXPECTED_TMPDIR: dir }, "TMUX_TMPDIR", {
      get: () => {
        namespaceReads++;
        return dir;
      },
    }),
  );
  const options = { env, socketName, tmuxPath };
  expect(listTmuxSocketNames(options)).toEqual([socketName]);
  expect(isTmuxServerAlive(options)).toBe(true);
  const transport = spawnTmux(["attach-session"], options);
  onTestFinished(() => transport.close());
  let output = "";
  transport.onData((data) => (output += data));
  const close = await new Promise<TransportClose>((resolve) =>
    transport.onClose(resolve),
  );
  expect(close).toMatchObject({ kind: "exit", code: 0 });
  expect(output).toBe(`${dir}\n`);
  expect(namespaceReads).toBe(3);
});

it("distinguishes a missing socket directory from filesystem and executable failures", ({
  onTestFinished,
}) => {
  const dir = privateDirectory(onTestFinished);
  const options = { env: { TMUX_TMPDIR: dir } };

  expect(listTmuxSocketNames(options)).toEqual([]);
  writeFileSync(tmuxSocketDir(options), "regular file");
  expect(() => listTmuxSocketNames(options)).toThrow(
    expect.objectContaining({ code: "ENOTDIR" }),
  );
  expect(() =>
    isTmuxServerAlive({
      socketPath: join(dir, "socket"),
      tmuxPath: join(dir, "missing-launcher"),
    }),
  ).toThrow(expect.objectContaining({ code: "ENOENT" }));
});

it("times out a probe that ignores TERM even while another process holds stderr", ({
  onTestFinished,
}) => {
  const dir = privateDirectory(onTestFinished);
  const tmuxPath = join(dir, "stuck-tmux");
  const ready = "stderr holder running";
  // The sleeps are the fixture's last-resort exit. No test step waits for
  // them. The stderr line proves the inheriting process was started.
  writeFileSync(
    tmuxPath,
    `#!/bin/sh
trap '' TERM
(printf '%s\\n' '${ready}'; exec /bin/sleep 6) >&2 &
exec /bin/sleep 6
`,
    { mode: 0o700 },
  );

  const start = performance.now();
  expect(() =>
    isTmuxServerAlive({ socketPath: join(dir, "socket"), tmuxPath }),
  ).toThrow(
    expect.objectContaining({ code: "ETIMEDOUT", stderr: `${ready}\n` }),
  );
  expect(performance.now() - start).toBeLessThan(4500);
});

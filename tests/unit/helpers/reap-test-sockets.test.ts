// Behavioral tests for the per-run tmux namespaces and their reaper.
//
// No real tmux needed: the reaper sees seeded run directories and, for the
// unlink checks, a private Unix socket and a fake tmux executable.

import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { uniqueSocket } from "../../helpers/integration.js";
import {
  killTmuxServer,
  reapDeadRuns,
  reapRun,
  requireTestRunDirectory,
  RUNS_ROOT,
  socketDirIn,
} from "../../helpers/reap-test-sockets.js";

let root: string;
const killed: string[] = [];
/** Records each kill; a socket named `live-…` has a server running, any other is a dead file. */
const spyKill = (dir: string, socket: string): boolean => {
  killed.push(`${dir.slice(root.length + 1)}/${socket}`);
  unlinkSync(join(socketDirIn(dir), socket));
  return socket.startsWith("live-");
};

/** A run directory `pid` under the temp root, with these tmux sockets in it. */
function seedRun(pid: number, sockets: string[]): void {
  const socketDir = socketDirIn(join(root, String(pid)));
  mkdirSync(socketDir, { recursive: true });
  for (const name of sockets) writeFileSync(join(socketDir, name), "");
}

async function withFixtureSocket(
  check: (name: string, path: string) => void,
): Promise<void> {
  const dir = socketDirIn(requireTestRunDirectory(process.env));
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const name = uniqueSocket("reap");
  const path = join(dir, name);
  const listener = createServer();
  try {
    await once(listener.listen(path), "listening");
    check(name, path);
  } finally {
    if (listener.listening) {
      listener.close();
      await once(listener, "close");
    }
  }
}

beforeEach(() => {
  killed.length = 0;
  root = mkdtempSync(join(tmpdir(), "reap-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("reapDeadRuns", () => {
  it("reaps a dead run's servers and leaves a live run's alone, whatever their names", () => {
    seedRun(100, ["live-xsl-1-a", "live-collab-1-b"]);
    seedRun(200, ["live-xsl-1-a"]);

    const reaped = reapDeadRuns(root, (pid) => pid === 200, spyKill);

    expect(reaped.sort()).toEqual(["live-collab-1-b", "live-xsl-1-a"]);
    expect(killed.sort()).toEqual(["100/live-collab-1-b", "100/live-xsl-1-a"]);
    expect(readdirSync(root)).toEqual(["200"]);
  });

  it("reaps a dead run that never started a server", () => {
    mkdirSync(join(root, "100"));
    expect(reapDeadRuns(root, () => false, spyKill)).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("finds nothing when no run has made the root yet", () => {
    expect(reapDeadRuns(join(root, "absent"), () => false, spyKill)).toEqual(
      [],
    );
    expect(killed).toEqual([]);
  });

  it("leaves an entry not named for a run alone, such as a Finder .DS_Store", () => {
    writeFileSync(join(root, ".DS_Store"), "");
    expect(reapDeadRuns(root, () => false, spyKill)).toEqual([]);
    expect(readdirSync(root)).toEqual([".DS_Store"]);
  });
});

describe("killTmuxServer", () => {
  it("throws when tmux cannot run, rather than reading it as no server", () => {
    expect(() => killTmuxServer("any", { ...process.env, PATH: root })).toThrow(
      /ENOENT/,
    );
  });

  it("preserves a socket when tmux reports permission denied and leaves regular files alone", async () => {
    const env = { ...process.env, PATH: root };
    writeFileSync(
      join(root, "tmux"),
      '#!/bin/sh\nprintf "error connecting to %s (Permission denied)\\n" "$3" >&2\nexit 1\n',
      { mode: 0o700 },
    );
    await withFixtureSocket((name, path) => {
      const inode = lstatSync(path).ino;
      const callerFile = `${path}-file`;

      try {
        writeFileSync(callerFile, "keep me");
        expect(() => killTmuxServer(name, env)).toThrow("Permission denied");
        expect(lstatSync(path).ino).toBe(inode);
        expect(killTmuxServer(`${name}-file`, env)).toBe(false);
        expect(readFileSync(callerFile, "utf8")).toBe("keep me");
      } finally {
        rmSync(callerFile, { force: true });
      }
    });
  });

  it("leaves the socket in place after tmux acknowledges shutdown", async () => {
    const env = { ...process.env, PATH: root };
    writeFileSync(
      join(root, "tmux"),
      '#!/bin/sh\nif [ "$4" = "kill-server" ]; then exit 0; fi\nprintf "%s\\n" "server exited unexpectedly" >&2\nexit 1\n',
      { mode: 0o700 },
    );
    await withFixtureSocket((name, path) => {
      const inode = lstatSync(path).ino;
      expect(killTmuxServer(name, env)).toBe(true);
      expect(lstatSync(path).ino).toBe(inode);
    });
  });
});

describe("reapRun", () => {
  it("kills every server in the run's namespace, then removes it", () => {
    seedRun(100, ["live-a-1-x", "b-1-y"]);
    reapRun(join(root, "100"), spyKill);
    expect(killed.sort()).toEqual(["100/b-1-y", "100/live-a-1-x"]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("reports only the servers still running, not the socket files tmux leaves behind", () => {
    seedRun(100, ["live-a-1-x", "b-1-y", "c-1-z"]);
    expect(reapRun(join(root, "100"), spyKill)).toEqual(["live-a-1-x"]);
  });
});

describe("this run's tmux namespace", () => {
  it("is where every tmux this worker spawns puts its socket", () => {
    // globalSetup set it before vitest started this worker.
    expect(process.env.TMUX_TMPDIR?.startsWith(`${RUNS_ROOT}/`)).toBe(true);
  });
});

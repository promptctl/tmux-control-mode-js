// Per-run tmux namespaces for the vitest suites, and the reaper that clears them.
//
// tmux puts every `tmux -L <name>` socket in `$TMUX_TMPDIR/tmux-<uid>/`. Each
// vitest run points TMUX_TMPDIR at a directory of its own under RUNS_ROOT,
// named for the run's process id, so every server the run starts — whatever
// its socket is called — lives where only that run looks. Teardown reaps the
// run's own directory; setup reaps the directory of every run whose process is
// gone (killed before its teardown — tmux daemonizes, so its servers outlive
// it). A live run's directory is never touched, so concurrent runs, such as
// another worktree's suite, cannot kill each other's servers mid-test.
//
// [LAW:one-source-of-truth] Ownership is where a socket lives, not what it is
// named: no prefix registry can tell a dead run's server from a live
// neighbour's, and the old one killed them alike.

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { requireSocketName } from "../../src/transport/address.js";
import {
  isTmuxServerAlive,
  runExistingTmux,
  tmuxSocketDir,
} from "../../src/transport/sockets.js";

function uid(): number {
  if (process.getuid === undefined) {
    throw new Error("tmux test runs need a POSIX uid; tmux is POSIX-only");
  }
  return process.getuid();
}

/**
 * Parent of every run's namespace. Under `/tmp`, not `os.tmpdir()`: macOS caps
 * a socket path at 104 bytes and tmux resolves TMUX_TMPDIR to its real path,
 * so a run's sockets must sit shallow.
 */
export const RUNS_ROOT = `/tmp/tmux-js-test-runs-${uid()}`;

/** A run's namespace is named for its vitest process id; nothing else under RUNS_ROOT is a run. */
const RUN_NAME = /^\d+$/;

/** How long one `kill-server` may take before the environment counts as broken. */
const KILL_TIMEOUT_MS = 5000;

/** The namespace of the run whose vitest process is `pid`. */
export function runDir(pid: number): string {
  return join(RUNS_ROOT, String(pid));
}

/** Where tmux puts the sockets of a server started with TMUX_TMPDIR=`dir`. */
export function socketDirIn(dir: string): string {
  return tmuxSocketDir({ env: { TMUX_TMPDIR: dir } });
}

/** Entries of directory `path`; none once it is gone, as a concurrent run's reap may make it. */
function entries(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Shut down one server within the isolated run's socket directory. */
export function killTmuxServer(
  socket: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return stopSocket(requireTestRunDirectory(env), socket, env);
}

export function requireTestRunDirectory(env: NodeJS.ProcessEnv): string {
  const dir = env.TMUX_TMPDIR;
  if (
    !isTestRunDirectory(dir) ||
    !ownedDirectory(RUNS_ROOT) ||
    !ownedDirectory(dir)
  ) {
    throw new Error("tmux fixtures require an owned run directory");
  }
  return dir;
}

function isTestRunDirectory(dir: string | undefined): dir is string {
  return (
    dir !== undefined &&
    dirname(dir) === RUNS_ROOT &&
    RUN_NAME.test(basename(dir))
  );
}

function killServerIn(dir: string, socket: string): boolean {
  return stopSocket(dir, socket, { ...process.env, TMUX_TMPDIR: dir });
}

function ownedDirectory(dir: string): boolean {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info === undefined) return false;
  if (!info.isDirectory() || info.uid !== uid()) {
    throw new Error(`Not an owned tmux fixture directory: ${dir}`);
  }
  return true;
}

function stopSocket(
  dir: string,
  socket: string,
  env: NodeJS.ProcessEnv,
): boolean {
  requireSocketName(socket);
  const socketDir = socketDirIn(dir);
  ownedDirectory(socketDir);
  const socketPath = join(socketDir, socket);
  const before = lstatSync(socketPath, { throwIfNoEntry: false });
  if (before !== undefined && (!before.isSocket() || before.uid !== uid())) {
    return false;
  }

  // Use the verified path even if the run directory disappears. `-L` can
  // fall back to a different namespace when its base directory is missing.
  const options = { socketPath, env };
  const wasRunning = runExistingTmux(options, ["kill-server"], KILL_TIMEOUT_MS);
  if (before === undefined || (wasRunning && isTmuxServerAlive(options))) {
    return wasRunning;
  }

  // Unlink only the socket we examined. A replacement, including a file
  // created after the shutdown, has no established liveness result.
  const after = lstatSync(socketPath, { throwIfNoEntry: false });
  if (after?.dev === before.dev && after.ino === before.ino) {
    try {
      unlinkSync(socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return wasRunning;
}

/** Whether process `pid` is running. A reused pid reads as alive: a leak, never a kill. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

/**
 * Reap the sockets in run directory `dir` and remove empty directories.
 * Returns the sockets whose servers its run left running.
 */
export function reapRun(
  dir: string,
  killServer?: (dir: string, socket: string) => boolean,
): string[] {
  if (!killServer) {
    if (!isTestRunDirectory(dir)) {
      throw new Error("tmux fixtures require an owned run directory");
    }
    if (!ownedDirectory(RUNS_ROOT)) return [];
  }
  if (!ownedDirectory(dir)) return [];
  const shutdown = killServer ?? killServerIn;
  const socketDir = socketDirIn(dir);
  const running = ownedDirectory(socketDir)
    ? entries(socketDir).filter((name) => shutdown(dir, name))
    : [];
  removeEmptyDirectory(socketDir);
  removeEmptyDirectory(dir);
  return running;
}

function removeEmptyDirectory(dir: string): void {
  try {
    rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST")
      throw err;
  }
}

/**
 * Reap the namespace of every run under `root` whose process is gone. Returns
 * the sockets whose server those runs left running.
 */
export function reapDeadRuns(
  root: string = RUNS_ROOT,
  isAlive: (pid: number) => boolean = processAlive,
  killServer?: (dir: string, socket: string) => boolean,
): string[] {
  if (!ownedDirectory(root)) return [];
  return entries(root)
    .filter((name) => RUN_NAME.test(name) && !isAlive(Number(name)))
    .flatMap((name) => {
      const dir = join(root, name);
      return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
        ? reapRun(dir, killServer)
        : [];
    });
}

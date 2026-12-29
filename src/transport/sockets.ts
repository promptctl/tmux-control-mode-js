import { execFileSync, type SpawnSyncReturns } from "node:child_process";
import { readdirSync } from "node:fs";
import { tmuxInvocation } from "./address.js";
import type { SpawnOptions } from "./types.js";

type SocketDirectoryOptions = Pick<SpawnOptions, "env">;

/** Filesystem location of the named sockets for this user and environment. */
export function tmuxSocketDir(options: SocketDirectoryOptions = {}): string {
  if (typeof process.getuid !== "function") {
    throw new Error("tmuxSocketDir() requires a POSIX user ID");
  }
  const env = options.env ?? process.env;
  return `${env.TMUX_TMPDIR || "/tmp"}/tmux-${process.getuid()}`;
}

/**
 * List the named socket directory, in lexical order. Returns an empty array
 * if the directory does not exist. Use {@link isTmuxServerAlive} to check
 * whether an entry is reachable.
 */
export function listTmuxSocketNames(
  options?: SocketDirectoryOptions,
): readonly string[] {
  try {
    return readdirSync(tmuxSocketDir(options)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Probe an existing tmux server. Throws when the result is inconclusive. */
export function isTmuxServerAlive(options?: SpawnOptions): boolean {
  // A server with exit-empty off can answer even when it has no sessions.
  return runExistingTmux(options, ["display-message", "-p", "#{pid}"], 1000);
}

type CommandFailure = NodeJS.ErrnoException &
  Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr">;

/**
 * Run a bounded command without starting a server. False means tmux reported
 * a missing or refused socket. Other failures retain the subprocess error.
 */
export function runExistingTmux(
  options: SpawnOptions | undefined,
  args: readonly string[],
  timeout: number,
): boolean {
  const { binary, socketArgs, env } = tmuxInvocation(options);
  try {
    // [LAW:single-enforcer] Pass the destination through argv, without a shell.
    execFileSync(binary, ["-N", ...socketArgs, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout,
      killSignal: "SIGKILL",
    });
    return true;
  } catch (error) {
    const failure = error as CommandFailure;
    // [LAW:no-silent-failure] tmux's connection diagnostic is the only
    // evidence of absence. A timeout can also carry an exit status.
    if (
      failure.code === undefined &&
      failure.status === 1 &&
      failure.signal === null &&
      failure.stdout === "" &&
      /^(?:no server running on .+|error connecting to .+ \((?:No such file or directory|Connection refused)\))\n?$/.test(
        failure.stderr,
      )
    ) {
      return false;
    }
    throw error;
  }
}

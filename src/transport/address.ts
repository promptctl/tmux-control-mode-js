import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { SpawnOptions } from "./types.js";

/** Freeze the process environment shared by a watcher's later attachments. */
export function spawnEnvironment({
  env = process.env,
}: SpawnOptions): Record<string, string | undefined> {
  if (env === null || typeof env !== "object" || Array.isArray(env)) {
    throw new TypeError("env must be an object");
  }
  // [LAW:effects-at-boundaries] Discovery reads TMUX_TMPDIR by name. Preserve
  // that value for tmux even when it is not enumerable, and read it only once.
  // Other keys follow Node's inherited enumerable environment handling.
  const copy: Record<string, string | undefined> = Object.create(null);
  copy.TMUX_TMPDIR = env.TMUX_TMPDIR;
  for (const name in env) {
    if (name !== "TMUX_TMPDIR") copy[name] = env[name];
  }
  return copy;
}

function requireArgument(label: string, value: string): void {
  if (typeof value !== "string" || value === "" || value.includes("\0")) {
    throw new TypeError(
      `${label} must be a non-empty string without NUL bytes`,
    );
  }
}

export function requireSocketName(name: string): void {
  requireArgument("socketName", name);
  if (name.includes("/") || name === "." || name === "..") {
    throw new TypeError(
      "socketName must name a socket file. Use socketPath for a path.",
    );
  }
}

function readSocketAddress(options: SpawnOptions) {
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    throw new TypeError("tmux options must be an object");
  }
  const { socketName, socketPath } = options;
  if (socketName !== undefined && socketPath !== undefined) {
    throw new TypeError("Specify only one of socketName and socketPath");
  }
  return socketName === undefined ? { socketPath } : { socketName };
}

export function snapshotSpawnOptions(options: SpawnOptions) {
  return {
    ...readSocketAddress(options),
    tmuxPath: options.tmuxPath,
    env: spawnEnvironment(options),
    cwd: process.cwd(),
  };
}

// [LAW:single-enforcer] Every process that addresses a tmux server uses the
// same binary, address and environment rules.
export function tmuxInvocation(
  options: SpawnOptions = {},
  cwd = process.cwd(),
): {
  binary: string;
  socketArgs: string[];
  env: ReturnType<typeof spawnEnvironment>;
} {
  const { socketName, socketPath } = readSocketAddress(options);
  const { tmuxPath = "tmux" } = options;
  requireArgument("tmuxPath", tmuxPath);

  const env = spawnEnvironment(options);
  if (socketName !== undefined) {
    requireSocketName(socketName);
    // tmux falls back to /tmp when its configured base does not resolve.
    // An explicitly named server must stay in the supplied namespace.
    const base = env.TMUX_TMPDIR;
    if (
      base &&
      !statSync(isAbsolute(base) ? base : `${cwd}/${base}`).isDirectory()
    ) {
      throw new Error(`TMUX_TMPDIR is not a directory: ${base}`);
    }
    return { binary: tmuxPath, socketArgs: ["-L", socketName], env };
  }
  if (socketPath !== undefined) {
    requireArgument("socketPath", socketPath);
    return { binary: tmuxPath, socketArgs: ["-S", socketPath], env };
  }
  return { binary: tmuxPath, socketArgs: [], env };
}

// Only global tmux options can override an address. The command and its
// arguments, including its own -L and -S flags, are a separate argv grammar.
export function rejectCompetingSocketArgs(args: readonly string[]): void {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" || arg === "-" || !arg.startsWith("-")) return;
    for (let offset = 1; offset < arg.length; offset++) {
      const flag = arg[offset];
      if (flag === "L" || flag === "S") {
        throw new TypeError(
          "tmux arguments cannot set -L or -S when options specify a socket",
        );
      }
      // tmux's other global options with values consume the remainder of
      // the cluster or the next word. See getopt in tmux.c.
      if (flag === "c" || flag === "f" || flag === "T") {
        if (offset === arg.length - 1) index++;
        break;
      }
    }
  }
}

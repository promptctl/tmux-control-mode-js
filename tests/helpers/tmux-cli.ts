import { execFileSync } from "node:child_process";
import { tmuxInvocation } from "../../src/transport/address.js";
import { requireTestRunDirectory } from "./reap-test-sockets.js";

/**
 * Run `tmux args...` against the isolated server `socketName` and return its
 * stdout bytes. `-f /dev/null` keeps the developer's tmux.conf from shaping
 * a server this call starts, so local runs match CI. Argv, not a shell string:
 * no shell ever re-splits or interprets an argument. tmux itself still parses
 * some: an element ending in `;` is a command separator, and format-taking
 * arguments (`-F`, `-c`, display formats) still expand `#{...}`. stderr is
 * piped so a failure's error carries tmux's reason.
 * [LAW:single-enforcer] The one place a vitest suite builds a tmux invocation
 * against a server in its own run. The reaper can also target a dead run.
 * [LAW:effects-at-boundaries] Capture baselines need the stdout bytes, including
 * trailing spaces and blank rows; normal CLI assertions can use trimmed text.
 */
export function tmuxBytes(socketName: string, args: readonly string[]): Buffer {
  const { binary, socketArgs, env } = tmuxInvocation({ socketName });
  requireTestRunDirectory(env);
  return execFileSync(binary, ["-f", "/dev/null", ...socketArgs, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
}

export function tmux(socketName: string, args: readonly string[]): string {
  return tmuxBytes(socketName, args).toString("utf8").trim();
}

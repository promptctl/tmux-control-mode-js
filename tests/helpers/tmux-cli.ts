import { execFileSync } from "node:child_process";

/**
 * Run `tmux args...` against the isolated server `socketName` and return its
 * stdout bytes. `-f /dev/null` keeps the developer's tmux.conf from shaping
 * a server this call starts, so local runs match CI. Argv, not a shell string:
 * no shell ever re-splits or interprets an argument. tmux itself still parses
 * some: an element ending in `;` is a command separator, and format-taking
 * arguments (`-F`, `-c`, display formats) still expand `#{...}`. stderr is
 * piped so a failure's error carries tmux's reason.
 * [LAW:single-enforcer] The one place a vitest suite builds a tmux invocation
 * against a server (the Playwright specs in tests/e2e keep their own, as does the reaper's
 * kill-server, which targets another run's TMUX_TMPDIR).
 * [LAW:effects-at-boundaries] Capture baselines need the stdout bytes, including
 * trailing spaces and blank rows; normal CLI assertions can use trimmed text.
 */
export function tmuxBytes(socketName: string, args: readonly string[]): Buffer {
  return execFileSync("tmux", ["-f", "/dev/null", "-L", socketName, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function tmux(socketName: string, args: readonly string[]): string {
  return tmuxBytes(socketName, args).toString("utf8").trim();
}

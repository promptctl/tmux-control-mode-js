// src/protocol/pane-process.ts
// A pane's process as tmux's `#{pane_dead}` and `#{pane_pid}` say, read
// through tmux's stand-ins for a pane with no process.
// No runtime dependencies. Works in browser, Deno, Bun, Node.

import { readFlag } from "./flag.js";
import { parseUint } from "./uint.js";

/**
 * Whether a pane's process runs, with its pid, or the pane's process exited
 * (`dead`), or the pane never had one (`empty`).
 */
export type PaneProcessStatus =
  | { readonly state: "running"; readonly pid: number }
  | { readonly state: "dead" }
  | { readonly state: "empty" };

/**
 * A `#{pane_pid}`: the pid, or null where tmux writes none. tmux before 3.8
 * writes `0`, which no process has, for a pane that never had one, and 3.8
 * writes nothing. A dead pane keeps its exited process's pid on 3.7.
 */
export function readPanePid(field: string): number | null | undefined {
  return field === "" || field === "0" ? null : parseUint(field);
}

/**
 * The status `#{pane_dead}` and `#{pane_pid}` give together, or undefined
 * for a pair that names none. A pid of `0` means the pane never had a
 * process, whether tmux calls the pane dead (3.4) or not (3.7). Otherwise
 * `#{pane_dead}` says dead, and with it unset an empty pid (3.8) says the
 * pane never had a process.
 */
// [LAW:single-enforcer] The one place tmux's stand-ins for a pane with no
//   process become a status: `listPanes()` and the `./mobx` model read it here.
export function readPaneProcess(
  dead: string,
  pid: string,
): PaneProcessStatus | undefined {
  const isDead = readFlag(dead);
  if (isDead === undefined) return undefined;
  if (pid === "0") return { state: "empty" };
  if (isDead) return { state: "dead" };
  const running = readPanePid(pid);
  if (running === undefined) return undefined;
  return running === null
    ? { state: "empty" }
    : { state: "running", pid: running };
}

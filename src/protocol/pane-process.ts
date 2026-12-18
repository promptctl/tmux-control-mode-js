// src/protocol/pane-process.ts
// A pane's process as tmux's `#{pane_dead}` and `#{pane_pid}` say, read
// through tmux's stand-ins for a pane with no process.
// No runtime dependencies. Works in browser, Deno, Bun, Node.

import { readFlag } from "./flag.js";
import type { PaneProcessStatus } from "./types.js";
import { parseUint } from "./uint.js";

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
 * `#{pane_dead}` says dead. With it unset, an empty pid (3.8) can also
 * occur between terminal EOF and the server collecting the exit status.
 */
// [LAW:single-enforcer] The one place tmux's stand-ins for a pane with no
//   process become a status: `listPanes()` and the `./mobx` model read it here.
export function readPaneProcess(
  dead: string,
  pid: string,
): PaneProcessStatus | undefined {
  const isDead = readFlag(dead);
  const running = readPanePid(pid);
  if (isDead === undefined || running === undefined) return undefined;
  if (pid === "0") return { state: "empty" };
  if (isDead) return { state: "dead" };
  return running === null
    ? { state: "empty" }
    : { state: "running", pid: running };
}

/**
 * How a pane's process ended: its exit status, or the signal that ended it,
 * by tmux's name for it (`kill`, `term`, …), a number where tmux has none.
 */
export type PaneExit =
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "signal"; readonly signal: string };

/** A pane's process, and how it ended, null while tmux has no status for it. */
export interface ProcessReport {
  readonly status: PaneProcessStatus;
  readonly exit: PaneExit | null;
}

// tmux writes the status of a process that exited and the signal of one a
// signal ended, once it has reaped it; before then, and for a pane whose
// process runs, neither.
function readExit(status: string, signal: string): PaneExit | null | undefined {
  if (signal !== "") {
    return status === "" ? { kind: "signal", signal } : undefined;
  }
  if (status === "") return null;
  const code = parseUint(status);
  return code === undefined ? undefined : { kind: "status", status: code };
}

// [LAW:one-source-of-truth] A retained exit has the same meaning on a model and a one-time read.
export const PROCESS_FIELDS = [
  "#{pane_dead}",
  "#{pane_pid}",
  "#{pane_dead_status}",
  "#{pane_dead_signal}",
] as const;
export function readProcessReport(
  fields: readonly string[],
): ProcessReport | undefined {
  if (fields.length !== PROCESS_FIELDS.length) return undefined;
  const status = readPaneProcess(fields[0], fields[1]);
  const exit = readExit(fields[2], fields[3]);
  return status && exit !== undefined ? { status, exit } : undefined;
}

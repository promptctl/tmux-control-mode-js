// src/protocol/flag.ts
// The one reader of a tmux flag format (`#{pane_dead}`, `#{cursor_flag}`, …).
// Pure — no Node.js dependencies.

/** A flag's value, written `0` or `1`; undefined for anything else. */
export function readFlag(field: string): boolean | undefined {
  return field === "1" ? true : field === "0" ? false : undefined;
}

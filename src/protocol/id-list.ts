// src/protocol/id-list.ts
// Lists of tmux ids, sorted and distinct. Pure — no Node.js dependencies.

/** Whether two sorted, distinct id lists hold the same ids. */
export function sameIds(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

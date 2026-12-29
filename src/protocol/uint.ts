// src/protocol/uint.ts
// The one reader of an unsigned decimal integer in tmux's output. Pure — no
// Node.js dependencies.

export function isUint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Read `digits` as an unsigned decimal integer: one or more ASCII digits and
 * nothing else, no larger than `Number.MAX_SAFE_INTEGER`. Missing fields and
 * malformed values such as `12abc` both return `undefined`.
 *
 * [LAW:one-source-of-truth] The control-mode line parser and the layout parser
 * both read tmux's numbers through this function.
 */
export function parseUint(digits: string | undefined): number | undefined {
  if (!digits || /[^0-9]/.test(digits)) return undefined;
  const value = Number(digits);
  return isUint(value) ? value : undefined;
}

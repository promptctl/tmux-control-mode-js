import { isUint, parseUint } from "./uint.js";
// [LAW:single-enforcer] Only raw string targets opt into tmux's target
// language. A number always names one resource, including ID zero.
// tmux stores resource IDs as unsigned ints. Larger subscription IDs wrap to zero.
export function isResourceId(id: number): boolean {
  return isUint(id) && id <= 0xffffffff;
}

export function parseResourceId(
  digits: string | undefined,
): number | undefined {
  const id = parseUint(digits);
  return id !== undefined && isResourceId(id) ? id : undefined;
}

export function resourceId(
  kind: "pane" | "window" | "session",
  id: number,
): number {
  if (!isResourceId(id)) throw new RangeError(`Invalid ${kind} id`);
  return id;
}

export function paneIdOf(id: number): `%${number}` {
  return `%${resourceId("pane", id)}`;
}

export function windowIdOf(id: number): `@${number}` {
  return `@${resourceId("window", id)}`;
}

export function sessionIdOf(id: number): `$${number}` {
  return `$${resourceId("session", id)}`;
}

export function paneTarget(target: string | number): string {
  return typeof target === "string" ? target : paneIdOf(target);
}

// tmux's #{session_id}/#{window_id}/#{pane_id} format variables are always
// sigil-prefixed ($N / @N / %N respectively — see SPEC.md).
export function parseSigilId(
  sigil: "$" | "@" | "%",
  field: string,
): number | undefined {
  return field.startsWith(sigil) ? parseResourceId(field.slice(1)) : undefined;
}

// [LAW:single-enforcer] Terminal adapters share the same range and
// canonical spelling for stream IDs and format subscriptions.
export function paneNumber(id: string): number {
  if (typeof id !== "string") throw new RangeError("Invalid pane ID");
  const n = parseSigilId("%", id);
  if (n === undefined || paneIdOf(n) !== id)
    throw new RangeError("Invalid pane ID " + id);
  return n;
}
export function formatTarget(id: string) {
  if (id.startsWith("%")) return paneIdOf(paneNumber(id));
  const n = parseSigilId("@", id);
  if (n === undefined || windowIdOf(n) !== id)
    throw new RangeError("Invalid window ID " + id);
  return windowIdOf(n);
}

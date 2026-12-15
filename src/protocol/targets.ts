// [LAW:single-enforcer] Only raw string targets opt into tmux's target
// language. A number always names one resource, including ID zero.
// tmux stores resource IDs as unsigned ints. Larger subscription IDs wrap to zero.
export function isResourceId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= 0xffffffff;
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

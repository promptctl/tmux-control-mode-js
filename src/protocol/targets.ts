// [LAW:single-enforcer] Only raw string targets opt into tmux's target
// language. A number always names one resource, including ID zero.
export function resourceId(
  kind: "pane" | "window" | "session",
  id: number,
): number {
  if (!Number.isSafeInteger(id) || id < 0)
    throw new RangeError(`Invalid ${kind} id`);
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

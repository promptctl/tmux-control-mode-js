// src/mobx/focus.ts
// Which client is the one being looked at, from what tmux says of each.

/** The rule's answer for a set of clients. */
export type Choice<C> =
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly clients: readonly C[] }
  | { readonly kind: "one"; readonly client: C };

/**
 * Among the clients tmux flags as focused, the one with the latest input. tmux
 * sets the flag when a client is created and on every session change, and
 * clears and sets it on focus-out and focus-in from the client's terminal, so
 * several can be flagged while one is looked at; that one is the one typed in
 * last (a focus-in counts as input). A tie is ambiguous.
 *
 * @param activity A client's last input, in seconds, undefined until reported.
 * @returns undefined while a flagged client's activity is unreported.
 */
// [LAW:one-source-of-truth] The focus rule lives here only.
export function choose<C>(
  flagged: readonly C[],
  activity: (client: C) => number | undefined,
): Choice<C> | undefined {
  if (flagged.length === 0) return { kind: "none" };
  if (flagged.length === 1) return { kind: "one", client: flagged[0] };
  // [LAW:dataflow-not-control-flow] Every client's activity is read before
  //   any is judged, so one report brings them all.
  const times = flagged.map(activity);
  const known = times.filter((time) => time !== undefined);
  if (known.length < times.length) return undefined;
  const latest = Math.max(...known);
  const last = flagged.filter((_, i) => times[i] === latest);
  return last.length === 1
    ? { kind: "one", client: last[0] }
    : { kind: "ambiguous", clients: last };
}

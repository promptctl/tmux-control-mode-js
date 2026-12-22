// src/mobx/focus.ts
// Who is looking at the server, and at which pane, from what tmux says of
// each client.

import type { ActivePane, Client, TerminalClient } from "./entities.js";
import type { PaneTarget } from "../panes.js";
import type { Cell } from "./placement.js";

/** A client the rule weighs, and what it looks at, undefined until reported. */
export interface Candidate<C, P extends object> {
  readonly client: C;
  readonly looking: P | undefined;
}

/** The rule's answer for a set of candidates. */
export type Choice<C, P extends object> =
  /** No client is a candidate. */
  | { readonly kind: "none" }
  /** Several are, and none had input since the others. */
  | { readonly kind: "ambiguous"; readonly clients: readonly C[] }
  /** One client is chosen, with what it looks at. */
  | ({ readonly kind: "client"; readonly client: C } & P);

/**
 * Who is looking at the server: no focused client on a terminal, several, or
 * one, at the pane its window has active.
 */
export type Focus = Choice<
  TerminalClient,
  ActivePane & {
    /** Save this pane and its unambiguous link for use after focus moves. */
    readonly location?: PaneTarget;
  }
>;

/**
 * Among the clients tmux flags as focused, the one with the latest input, and
 * what it looks at. tmux sets the flag when a client is created and on every
 * session change, and clears and sets it on focus-out and focus-in from the
 * client's terminal, so several can be flagged while one is looked at; that
 * one is the one typed in last (a focus-in counts as input). A tie is
 * ambiguous.
 *
 * @param activity A client's last input, in seconds, undefined until
 *   reported. It is read only when several are flagged.
 * @returns undefined while a flagged client's activity, or what the chosen
 *   one looks at, is unreported.
 */
export function choose<C, P extends object>(
  candidates: readonly Candidate<C, P>[],
  activity: (client: C) => number | undefined,
): Choice<C, P> | undefined {
  if (candidates.length === 0) return { kind: "none" };
  const last = candidates.length === 1 ? candidates : latest(candidates);
  if (last === undefined) return undefined;
  if (last.length > 1) {
    return { kind: "ambiguous", clients: last.map(({ client }) => client) };
  }
  const { client, looking } = last[0];
  return looking === undefined
    ? undefined
    : { ...looking, kind: "client", client };

  // The candidates with the latest input, undefined while any is unreported.
  function latest(
    several: readonly Candidate<C, P>[],
  ): readonly Candidate<C, P>[] | undefined {
    // [LAW:dataflow-not-control-flow] Every client's activity is read before
    //   any is judged, so one report brings them all.
    const times = several.map(({ client }) => activity(client));
    const known = times.flatMap((time) => (time === undefined ? [] : [time]));
    if (known.length < times.length) return undefined;
    const at = Math.max(...known);
    return several.filter((_, i) => times[i] === at);
  }
}

/**
 * Who is looking at the server: among `clients`, those on a terminal that
 * tmux flags focused are the candidates.
 */
// [LAW:one-source-of-truth] The focus rule lives here only: who is a
//   candidate, which one is chosen, and what it is looking at.
export function readFocus(clients: readonly Client[]): Focus | undefined {
  // [LAW:dataflow-not-control-flow] Every candidate's active pane and its
  //   place are read before one is chosen, so the one chosen comes with the
  //   reports that chose it.
  const candidates = clients.flatMap((client) =>
    client.kind === "terminal" && client.focused === true
      ? [{ client, looking: client.activePane }]
      : [],
  );
  return choose(candidates, (client) => client.activity);
}

function sameCell(
  a: Cell | null | undefined,
  b: Cell | null | undefined,
): boolean {
  return a === b || (!!a && !!b && a.row === b.row && a.column === b.column);
}

/** Whether two answers are the same, so nothing observing focus re-runs. */
export function sameFocus(a: Focus | undefined, b: Focus | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  switch (a.kind) {
    case "none":
      return b.kind === "none";
    case "ambiguous":
      return (
        b.kind === "ambiguous" &&
        a.clients.length === b.clients.length &&
        a.clients.every((client, i) => client === b.clients[i])
      );
    case "client":
      return (
        b.kind === "client" &&
        a.client === b.client &&
        a.paneId === b.paneId &&
        a.pane === b.pane &&
        // [LAW:one-source-of-truth] A session switch or a renumbering
        // changes the link even when the pane stays in the same cell.
        a.location?.session_id === b.location?.session_id &&
        a.location?.window_id === b.location?.window_id &&
        a.location?.window_index === b.location?.window_index &&
        sameCell(a.cell, b.cell)
      );
  }
}

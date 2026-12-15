import type { SubscriptionSurface, TmuxConnection } from "./client.js";
import type { ConnectionState } from "./connection-state.js";
import { deliver } from "./deliver.js";
import type { TmuxEventMap } from "./emitter.js";
import {
  asError,
  TmuxCommandError,
  isAlreadyUnsubscribed,
  TmuxReplyFormatError,
} from "./errors.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import {
  escapeFreeTextField,
  readFreeText,
  unescapeFreeTextField,
} from "./protocol/free-text.js";
import type { PaneScope } from "./pane-output.js";
import { paneIdOf, windowIdOf } from "./protocol/targets.js";
import { displayMessageFormat } from "./protocol/encoder.js";
import { recordFormat, recordFields } from "./protocol/record.js";
import { uniqueToken } from "./token.js";

type Report = TmuxEventMap["subscription-changed"];
type Registration =
  | {
      readonly status: "waiting";
      readonly state: Exclude<ConnectionState, { status: "ready" }>;
    }
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "error"; readonly error: Error };

// [LAW:types-are-the-program] Only a report carries a value. The original
// byte container is available to consumers with their own text encoding.
export type FormatState =
  | Registration
  | {
      readonly status: "value";
      readonly value: string;
      readonly report: Report;
    };

export interface Watch {
  /** Stops local delivery immediately. Rejects if remote cleanup fails. */
  dispose(): Promise<void>;
}

// [LAW:types-are-the-program] A selector is either explicit tmux syntax
// or one concrete resource. Omitting both follows the active context.
export type FormatTarget = Extract<PaneScope, { kind: "pane" | "window" }>;
export interface FormatQuery {
  readonly target?: FormatTarget;
  readonly format: string;
  readonly what?: never;
}
interface RawQuery {
  readonly what: string;
  readonly format: string;
  readonly target?: never;
}

function formatTarget(target: FormatTarget): string {
  return target.kind === "pane"
    ? paneIdOf(target.paneId)
    : windowIdOf(target.windowId);
}

// [LAW:one-source-of-truth] Use the same text encoding for one reply and
// a live subscription. The empty literal makes even constant text an expression.
function textField(format: string) {
  return escapeFreeTextField("#{l:}" + format);
}

type Reader = Pick<TmuxConnection, "execute">;

/** Read several named expressions together. Names stay in JavaScript. */
export async function readFormats<K extends string>(
  client: Reader,
  {
    target,
    fields,
  }: {
    readonly target?: FormatTarget;
    readonly fields: Readonly<Record<K, string>>;
    readonly what?: never;
  },
): Promise<Record<K, string>> {
  const at = target === undefined ? undefined : formatTarget(target);
  const names = Object.keys(fields) as K[];
  // [LAW:parse-dont-validate] display-message can succeed without finding
  // its target. Check identity in this reply, never in a separate lookup.
  const identity = target?.kind === "window" ? "#{window_id}" : "#{pane_id}";
  const command = displayMessageFormat(
    recordFormat([identity, ...names.map((k) => textField(fields[k]))]),
    at,
  );
  const reply = await client.execute(command);
  if (!reply.success) throw new TmuxCommandError(reply);
  const { output } = reply;
  const row = output.length === 1 ? recordFields(output[0]) : undefined;
  if (!row || row.length !== names.length + 1)
    throw new TmuxReplyFormatError(command, output);
  if (at !== undefined && row[0] !== at)
    throw new Error(`tmux could not resolve format target ${at}`);
  return Object.fromEntries(
    names.map((name, i) => {
      const value = readFreeText(row[i + 1]);
      if (value === undefined) throw new TmuxReplyFormatError(command, output);
      return [name, value];
    }),
  ) as Record<K, string>;
}

/** Evaluate the same query accepted by watchFormat once. */
export async function readFormat(
  client: Reader,
  query: FormatQuery,
): Promise<string> {
  return (
    await readFormats(client, {
      target: query.target,
      fields: { value: query.format },
    })
  ).value;
}

/** Observe a tmux format across ready lifetimes of a borrowed connection. */
export function watchFormat(
  client: TmuxConnection & SubscriptionSurface,
  query: FormatQuery | RawQuery,
  listener: (state: FormatState) => void,
): Watch {
  const { format } = query;
  const what =
    query.what ??
    (query.target === undefined ? "" : formatTarget(query.target));
  return watchReports(client, what, textField(format), (state) => {
    if (state.status !== "value") return listener(state);
    const value = unescapeFreeTextField(state.report.value);
    if (value === undefined)
      return listener({
        status: "error",
        error: new TmuxReplyFormatError(format, [state.report.value]),
      });
    listener({
      status: "value",
      value: latin1ToText(value),
      report: { ...state.report, value },
    });
  });
}

// [LAW:single-enforcer] The tree and the text watcher own different wire
// formats. Registration, replacement and release are the same operation.
export function watchReports(
  client: TmuxConnection & SubscriptionSurface,
  what: string,
  format: string,
  listener: (
    state: Registration | { readonly status: "value"; readonly report: Report },
  ) => void,
  changes: readonly (keyof TmuxEventMap)[] = [],
): Watch {
  // A name identifies one registration, even before its acknowledgement.
  let active: string | undefined;
  let reported = false;
  let disposed = false;
  let queued = false;
  const publish = (state: Parameters<typeof listener>[0]) =>
    deliver([listener], state);

  const report = (event: Report) => {
    if (event.name !== active) return;
    reported = true;
    publish({ status: "value", report: event });
  };
  async function register(name: string) {
    try {
      await client.subscribeRaw(name, what, format);
    } catch (error) {
      if (active === name) publish({ status: "error", error: asError(error) });
      return;
    }
    if (active === name && !reported) publish({ status: "ready" });
  }
  function start() {
    const name = "watch" + uniqueToken();
    active = name;
    reported = false;
    void register(name);
  }
  function transition({ state }: TmuxEventMap["connection-state"]) {
    if (disposed) return;
    if (state.status !== "ready") {
      queued = false;
      active = undefined;
      publish({ status: "waiting", state });
    } else if (!active && !queued) {
      publish({ status: "loading" });
      if (!disposed && client.connectionState.status === "ready") start();
    }
  }

  // [LAW:no-silent-failure] Retired cleanup belongs to disposal. A late
  // refusal must not replace the next registration's current value.
  const pending = new Set<Promise<void>>();
  let failure: Error | undefined;
  async function release(name: string) {
    try {
      await client.unsubscribe(name);
    } catch (error) {
      if (!isAlreadyUnsubscribed(error)) failure ??= asError(error);
    }
  }
  function retire() {
    const name = active;
    active = undefined;
    if (name === undefined) return;
    const task = release(name);
    pending.add(task);
    void task.then(() => pending.delete(task));
  }

  // [LAW:no-ambient-temporal-coupling] A change-only timer that last saw
  // A cannot correct a read of B after a quick return to A. Re-arm before
  // fast reads. A disconnect cancels the queued replacement.
  function invalidate() {
    if (active === undefined) return;
    queued = true;
    retire();
    publish({ status: "loading" });
    queueMicrotask(() => {
      if (!queued) return;
      queued = false;
      start();
    });
  }

  client.on("subscription-changed", report);
  client.on("connection-state", transition);
  for (const event of changes) client.on(event, invalidate);
  transition({ type: "connection-state", state: client.connectionState });
  return {
    async dispose() {
      disposed = true;
      queued = false;
      client.off("connection-state", transition);
      client.off("subscription-changed", report);
      for (const event of changes) client.off(event, invalidate);
      retire();
      await Promise.all(pending);
      if (failure) throw failure;
    },
  };
}

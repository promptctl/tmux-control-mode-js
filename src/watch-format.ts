import type {
  Executor,
  SubscriptionSurface,
  TmuxConnection,
} from "./client.js";
import type { ConnectionState } from "./connection-state.js";
import { deliver } from "./deliver.js";
import type { TmuxEventMap } from "./emitter.js";
import {
  asError,
  successfulReply,
  isAlreadyUnsubscribed,
  TransportSendError,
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
import { listFormat } from "./protocol/encoder.js";
import { recordFormat, recordFields } from "./protocol/record.js";
import { uniqueToken } from "./token.js";

type Report = TmuxEventMap["subscription-changed"];
interface PendingRegistration {
  readonly name: string;
  readonly what: string;
}
type Registration =
  | {
      readonly status: "waiting";
      readonly state: Exclude<ConnectionState, { status: "ready" }>;
    }
  | { readonly status: "loading" }
  | { readonly status: "ready" };

// [LAW:types-are-the-program] Only a report carries a value. The original
// byte container is available to consumers with their own text encoding.
export type FormatState =
  | { readonly status: "unavailable" }
  | Registration
  | { readonly status: "error"; readonly error: Error }
  | {
      readonly status: "value";
      readonly value: string;
      readonly report: Report;
    };

export interface Watch {
  /** Stops local delivery immediately. Rejects if remote cleanup fails. */
  dispose(): Promise<void>;
}

export interface ReportWatch extends Watch {
  /** Request a first sample from a fresh registration. */
  rearm(what: string): void;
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
  // A literal closing brace outside a format becomes a delimiter when
  // nested in the escaping expression. Keep tmux's own #} and ## escapes.
  let depth = 0;
  const nested = format.replace(/#[#{}]|}/g, (token) => {
    if (token === "#{") depth++;
    if (token === "}") {
      if (!depth) return "#}";
      depth--;
    }
    return token;
  });
  return escapeFreeTextField("#{l:}" + nested);
}

/** Read several named expressions together. Names stay in JavaScript. */
export async function readFormats<K extends string>(
  client: Executor,
  {
    target,
    fields,
    what,
  }: {
    readonly target?: FormatTarget;
    readonly fields: Readonly<Record<K, string>>;
    readonly what?: never;
  },
): Promise<Record<K, string>> {
  if (what !== undefined)
    throw new TypeError(
      "Use target for one-time reads. Raw what selectors are subscription-only.",
    );
  const at = target === undefined ? undefined : formatTarget(target);
  const names = Object.keys(fields) as K[];
  // [LAW:parse-dont-validate] Check identity in this reply, never in a separate lookup.
  const identity = target?.kind === "window" ? "#{window_id}" : "#{pane_id}";
  const command = listFormat(
    recordFormat([identity, ...names.map((k) => textField(fields[k]))]),
    at,
  );
  const { output } = successfulReply(await client.execute(command));
  const row = output.length === 1 ? recordFields(output[0]) : undefined;
  if (at !== undefined && (output.length === 0 || (row && row[0] !== at)))
    throw new Error(`tmux could not resolve format target ${at}`);
  if (!row || row.length !== names.length + 1)
    throw new TmuxReplyFormatError(command, output);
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
  client: Executor,
  query: FormatQuery,
): Promise<string> {
  return (
    await readFormats(client, {
      target: query.target,
      what: query.what,
      fields: { value: query.format },
    })
  ).value;
}

const windowMembershipChanges = [
  "session-changed",
  "sessions-changed",
  "window-add",
  "window-close",
  "unlinked-window-add",
  "unlinked-window-close",
] as const;

// Splits and joins move panes. A layout change alone cannot unlink a window.
export const membershipChanges = [
  ...windowMembershipChanges,
  "layout-change",
] as const;

// [LAW:no-silent-failure] An accepted subscription can be silent forever.
// Only an empty, successful attached-session lookup establishes absence.
async function available(client: Executor, target: FormatTarget) {
  const id = formatTarget(target);
  const command = listFormat(
    target.kind === "pane" ? "#{pane_id}" : "#{window_id}",
    id,
  );
  const { output } = successfulReply(await client.execute(command));
  if (!output.length) return false;
  if (output.length !== 1 || output[0].replace(/\r+$/, "") !== id)
    throw new TmuxReplyFormatError(command, output);
  return true;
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
  let revision = 0;
  const publish = (state: FormatState) => deliver([listener], state);
  const watch = watchReports(
    client,
    what,
    recordFormat([textField(format)]),
    (state) => {
      const start = ++revision;
      if (query.target && state.status === "ready") {
        void available(client, query.target).then(
          (found) => {
            if (start === revision)
              publish(found ? state : { status: "unavailable" });
          },
          (error) => {
            if (start === revision)
              publish({ status: "error", error: asError(error) });
          },
        );
        return;
      }
      if (state.status === "error")
        return listener({ status: "error", error: asError(state.cause) });
      if (state.status !== "value") return listener(state);
      const row = recordFields(state.report.value);
      const value =
        row?.length === 1 ? unescapeFreeTextField(row[0]) : undefined;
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
    },
    query.target?.kind === "window"
      ? windowMembershipChanges
      : query.target
        ? membershipChanges
        : [],
  );
  return {
    dispose() {
      revision++;
      return watch.dispose();
    },
  };
}

// [LAW:single-enforcer] The tree and the text watcher own different wire
// formats. Registration, replacement and release are the same operation.
export function watchReports(
  client: TmuxConnection & SubscriptionSurface,
  what: string,
  format: string,
  listener: (
    state:
      | Registration
      | { readonly status: "error"; readonly cause: unknown }
      | { readonly status: "value"; readonly report: Report },
  ) => void,
  changes: readonly (keyof TmuxEventMap)[] = [],
): ReportWatch {
  // A name identifies one registration, even before its acknowledgement.
  let active: string | undefined;
  let replacement: PendingRegistration | undefined;
  let reported = false;
  let disposed = false;
  let queued = false;
  const publish = (state: Parameters<typeof listener>[0]) =>
    deliver([listener], state);

  const report = (event: Report) => {
    if (replacement?.name === event.name) adopt(replacement);
    if (event.name !== active) return;
    reported = true;
    publish({ status: "value", report: event });
  };
  // A borrowed adapter can throw before returning a promise.
  const subscribe = async (name: string, target: string) =>
    successfulReply(await client.subscribeRaw(name, target, format));
  async function register(name: string) {
    try {
      await subscribe(name, what);
    } catch (error) {
      if (active === name) publish({ status: "error", cause: error });
      return;
    }
    if (active === name && !reported) publish({ status: "ready" });
  }
  // [LAW:no-ambient-temporal-coupling] The old scope can still answer while
  // the new one is being installed. A receipt or first report commits it.
  function adopt(next: PendingRegistration) {
    const previous = active;
    replacement = undefined;
    active = next.name;
    what = next.what;
    reported = false;
    releaseOwned(previous);
  }
  async function replace(next: PendingRegistration) {
    try {
      await subscribe(next.name, next.what);
    } catch (cause) {
      if (replacement !== next) return;
      replacement = undefined;
      releaseOwned(next.name);
      publish({ status: "error", cause });
      return;
    }
    if (replacement !== next) return;
    adopt(next);
    if (!reported) publish({ status: "ready" });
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
      replacement = undefined;
      publish({ status: "waiting", state });
    } else if (!active && !queued) {
      publish({ status: "loading" });
      if (!disposed && client.connectionState.status === "ready") start();
    }
  }

  // [LAW:no-silent-failure] Retired cleanup belongs to disposal. A late
  // refusal must not replace the next registration's current value.
  const pending = new Set<Promise<void>>();
  const refused = new Map<string, unknown>();
  async function release(name: string) {
    try {
      successfulReply(await client.unsubscribe(name));
    } catch (error) {
      if (!isAlreadyUnsubscribed(error)) {
        refused.set(name, error);
        return;
      }
    }
    refused.delete(name);
  }
  function releaseOwned(name: string | undefined) {
    if (name === undefined) return;
    const task = release(name);
    pending.add(task);
    void task.then(() => pending.delete(task));
  }
  function retire() {
    const name = active;
    const next = replacement;
    active = undefined;
    replacement = undefined;
    releaseOwned(name);
    releaseOwned(next?.name);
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
    rearm(target) {
      if (disposed) return;
      if (active === undefined) {
        what = target;
        return;
      }
      const previous = replacement;
      const next = { name: "watch" + uniqueToken(), what: target };
      replacement = next;
      releaseOwned(previous?.name);
      if (replacement === next) void replace(next);
    },
    async dispose() {
      disposed = true;
      queued = false;
      client.off("connection-state", transition);
      client.off("subscription-changed", report);
      for (const event of changes) client.off(event, invalidate);
      const last = active;
      retire();
      await Promise.all(pending);
      // A retirement that never reached tmux still holds its old name.
      // Retry that send once at disposal and preserve other refusals.
      await Promise.all(
        [...refused]
          .filter(
            ([name, cause]) =>
              name !== last && cause instanceof TransportSendError,
          )
          .map(([name]) => release(name)),
      );
      const remaining = refused.values().next();
      if (!remaining.done) throw remaining.value;
    },
  };
}

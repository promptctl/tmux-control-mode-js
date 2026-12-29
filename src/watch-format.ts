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
  successfulResult,
  isAlreadyUnsubscribed,
  isLiveSendRefusal,
  TmuxReplyFormatError,
} from "./errors.js";
import { readUtf8Field } from "./protocol/byte-codec.js";
import {
  readFreeText,
  textField,
  unescapeFreeTextField,
} from "./protocol/free-text.js";
import { formatTarget } from "./protocol/targets.js";
import { listFormat } from "./protocol/encoder.js";
import {
  recordFormat,
  recordFields,
  stripTransportCR,
} from "./protocol/record.js";
import { uniqueToken } from "./token.js";

type Report = TmuxEventMap["subscription-changed"];
// [LAW:no-ambient-temporal-coupling] A request survives reconnects. Each
// installed name belongs to a particular connection and request.
interface ReportRequest {
  readonly what: string;
}
interface NamedRegistration {
  readonly name: string;
  readonly request: ReportRequest;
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
  /** Retire the current sample before the next read of the same scope. */
  refresh(): void;
}

export interface FormatQuery {
  /** A pane or window ID, or omit for the active context. Watches also accept %* and @*. */
  readonly target?: string;
  readonly format: string;
  readonly what?: never;
}

// [LAW:no-silent-failure] Declining a removed selector prevents fallback to the active context.
function rejectWhat(query: object): void {
  if ("what" in query)
    throw new TypeError(
      "Use target instead of what. For the active context, omit the selector.",
    );
}

/** Read several named expressions together. Names stay in JavaScript. */
export async function readFormats<K extends string>(
  client: Executor,
  query: {
    readonly target?: string;
    readonly fields: Readonly<Record<K, string>>;
    readonly what?: never;
  },
): Promise<Record<K, string>> {
  rejectWhat(query);
  const { target, fields } = query;
  const at = target === undefined ? undefined : formatTarget(target);
  const names = Object.keys(fields) as K[];
  // [LAW:parse-dont-validate] Check identity in this reply, never in a separate lookup.
  const identity = at?.startsWith("@") ? "#{window_id}" : "#{pane_id}";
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

/** Evaluate a format once for a single pane, window or the active context. */
export async function readFormat(
  client: Executor,
  query: FormatQuery,
): Promise<string> {
  rejectWhat(query);
  return (
    await readFormats(client, {
      target: query.target,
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
async function available(client: Executor, id: string) {
  const command = listFormat(
    id.startsWith("%") ? "#{pane_id}" : "#{window_id}",
    id,
  );
  const { output } = successfulReply(await client.execute(command));
  if (!output.length) return false;
  // list-panes -s returns one row per link, even within one session.
  if (output.some((line) => stripTransportCR(line) !== id))
    throw new TmuxReplyFormatError(command, output);
  return true;
}

/** Observe a tmux format across ready lifetimes of a borrowed connection. */
export function watchFormat(
  client: TmuxConnection & SubscriptionSurface,
  query: FormatQuery,
  listener: (state: FormatState) => void,
): Watch {
  rejectWhat(query);
  const { target, format } = query;
  // [LAW:domain-language] tmux owns wildcard membership for the installed subscription.
  const id =
    target === undefined || target === "%*" || target === "@*"
      ? undefined
      : formatTarget(target);
  let revision = 0;
  const publish = (state: FormatState) => deliver([listener], state);
  const watch = watchReports(
    client,
    id ?? target ?? "",
    recordFormat([textField(format)]),
    (state) => {
      const start = ++revision;
      if (id !== undefined && state.status === "ready") {
        void available(client, id).then(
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
      const bytes =
        row?.length === 1 ? unescapeFreeTextField(row[0]) : undefined;
      if (bytes !== undefined) {
        const value = readUtf8Field(bytes);
        if (value !== undefined)
          return listener({
            status: "value",
            value,
            report: { ...state.report, value: bytes },
          });
      }
      listener({
        status: "error",
        error: new TmuxReplyFormatError(format, [state.report.value]),
      });
    },
    id === undefined
      ? []
      : id.startsWith("@")
        ? windowMembershipChanges
        : membershipChanges,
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
      | {
          readonly status: "value";
          readonly report: Report;
          readonly requested: boolean;
        },
  ) => void,
  changes: readonly (keyof TmuxEventMap)[] = [],
): ReportWatch {
  let requested: ReportRequest = { what };
  let active: NamedRegistration | undefined;
  let replacement: NamedRegistration | undefined;
  let reported = false;
  let disposal: Promise<void> | undefined;
  let queued = false;
  const publish = (state: Parameters<typeof listener>[0]) => {
    if (!disposal) deliver([listener], state);
  };

  const report = (event: Report) => {
    if (replacement?.name === event.name) adopt(replacement);
    if (event.name !== active?.name) return;
    reported = true;
    publish({
      status: "value",
      report: event,
      requested: active.request === requested,
    });
  };
  // [LAW:no-ambient-temporal-coupling] The old scope can still answer while
  // the new one is being installed. A receipt or first report commits it.
  function adopt(next: NamedRegistration) {
    const previous = active;
    replacement = undefined;
    active = next;
    reported = false;
    releaseOwned(previous?.name);
  }
  // A borrowed adapter may throw before returning a promise. Report that
  // after the caller can attach its error listener to the new watch.
  async function subscribe({ name, request }: NamedRegistration) {
    return successfulResult(
      await client.subscribeRaw(name, request.what, format),
    );
  }
  async function install(next: NamedRegistration) {
    try {
      await subscribe(next);
    } catch (cause) {
      if (replacement === next) {
        replacement = undefined;
        releaseOwned(next.name);
      } else if (active !== next || reported) {
        return;
      }
      // A late refusal from the fallback does not describe this request.
      if (next.request === requested) publish({ status: "error", cause });
      return;
    }
    if (replacement === next) adopt(next);
    if (active === next && next.request === requested && !reported)
      publish({ status: "ready" });
  }
  function start() {
    // [LAW:no-ambient-temporal-coupling] A loading listener can reconnect
    // synchronously. Only start if that callback left the watch unowned.
    if (
      disposal ||
      active ||
      queued ||
      client.connectionState.status !== "ready"
    )
      return;
    const next = { name: "watch" + uniqueToken(), request: requested };
    active = next;
    reported = false;
    void install(next);
  }
  function transition({ state }: TmuxEventMap["connection-state"]) {
    if (disposal) return;
    if (state.status !== "ready") {
      queued = false;
      active = undefined;
      replacement = undefined;
      publish({ status: "waiting", state });
    } else if (!active && !queued) {
      publish({ status: "loading" });
      start();
    }
  }

  // [LAW:no-silent-failure] Retired cleanup belongs to disposal. A late
  // refusal must not replace the next registration's current value.
  const pending = new Set<Promise<void>>();
  const refused = new Map<
    string,
    { readonly cause: unknown; readonly retry: boolean }
  >();
  async function release(name: string) {
    try {
      successfulResult(await client.unsubscribe(name));
    } catch (error) {
      const retry = isLiveSendRefusal(error, client.connectionState);
      if (retry || !isAlreadyUnsubscribed(error)) {
        refused.set(name, { cause: error, retry });
        return;
      }
    }
    refused.delete(name);
  }
  function releaseOwned(name: string | undefined) {
    if (name === undefined) return;
    // Unsubscribe can call back into dispose before returning its receipt.
    // Track the retirement before issuing that command.
    let complete!: (result: Promise<void>) => void;
    const task = new Promise<void>((resolve) => {
      complete = resolve;
    });
    pending.add(task);
    complete(release(name));
    void task.then(() => pending.delete(task));
  }
  function retire() {
    const name = active?.name;
    const next = replacement;
    active = undefined;
    replacement = undefined;
    releaseOwned(name);
    releaseOwned(next?.name);
  }

  async function finishDisposal() {
    client.off("connection-state", transition);
    client.off("subscription-changed", report);
    for (const event of changes) client.off(event, invalidate);
    const last = active?.name;
    retire();
    await Promise.all(pending);
    // A retirement that never reached tmux still holds its old name.
    // Retry that send once at disposal and preserve other refusals.
    await Promise.all(
      [...refused]
        .filter(([name, failure]) => name !== last && failure.retry)
        .map(([name]) => release(name)),
    );
    const failures = [...refused.values()].map(({ cause }) => cause);
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Could not release tmux subscriptions",
      );
    if (failures.length) throw failures[0];
  }

  // [LAW:no-ambient-temporal-coupling] A change-only timer that last saw
  // A cannot correct a read of B after a quick return to A. Re-arm before
  // fast reads. A disconnect cancels the queued replacement.
  function refresh() {
    if (disposal || active === undefined) return false;
    queued = true;
    retire();
    queueMicrotask(() => {
      if (disposal || !queued) return;
      queued = false;
      start();
    });
    return true;
  }
  function invalidate() {
    if (refresh()) publish({ status: "loading" });
  }

  client.on("subscription-changed", report);
  client.on("connection-state", transition);
  for (const event of changes) client.on(event, invalidate);
  transition({ type: "connection-state", state: client.connectionState });
  return {
    refresh,
    rearm(target) {
      if (disposal) return;
      requested = { what: target };
      if (active === undefined) return;
      const previous = replacement;
      const next = { name: "watch" + uniqueToken(), request: requested };
      replacement = next;
      releaseOwned(previous?.name);
      if (replacement === next) void install(next);
    },
    dispose() {
      // [LAW:no-ambient-temporal-coupling] Publish the shared completion
      // before unsubscribe can reenter. Queue the command on this turn.
      if (!disposal) {
        let complete!: (result: Promise<void>) => void;
        disposal = new Promise((resolve) => {
          complete = resolve;
        });
        complete(finishDisposal());
      }
      return disposal;
    },
  };
}

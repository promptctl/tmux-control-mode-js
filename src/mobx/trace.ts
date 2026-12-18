// Typed diagnostics for the model's format feeds. Values and wire text
// stay inside the model. Applications choose where to send these records.
import { observable, runInAction } from "mobx";
import type { TmuxClient } from "../client.js";
import type { RequestOutcome, TmuxRequest } from "../command-line.js";
import { asError } from "../errors.js";
import type { ClosedConnection } from "./lifecycle.js";
import type { Step } from "./feed.js";

declare const queueMicrotask: (callback: () => void) => void;

export interface FeedState {
  readonly generation: number | null;
  readonly wanted: boolean;
  readonly refusal: string | null;
  readonly fault: {
    readonly source: "read" | "report";
    readonly error: string;
  } | null;
}

export type FeedRequest =
  | {
      readonly operation: "move";
      readonly feed: string;
      readonly generation: number | null;
      readonly added: readonly number[];
      readonly dropped: readonly number[];
    }
  | {
      readonly operation: "read";
      readonly feed: string;
      readonly generation: number;
      readonly ids: readonly number[];
      readonly reason: "initial" | "refresh" | "initial-and-refresh";
    }
  | { readonly operation: "after-detach"; readonly feed: "clients" };

interface Change {
  readonly before: FeedState;
  readonly after: FeedState;
}

/** Events in model order. A trace_id groups the requests on one command line. */
export type ModelTraceEvent =
  /** All model subscriptions and feed faults end here. */
  | { readonly event: "closed"; readonly reason: ClosedConnection["reason"] }
  | {
      readonly event: "line";
      readonly trace_id: number;
      readonly started_at: number;
      readonly requests: readonly FeedRequest[];
      readonly counts: { readonly commands: number; readonly requests: number };
    }
  | {
      readonly event: "reply";
      readonly trace_id: number;
      readonly index: number;
      readonly request: FeedRequest;
      readonly duration_ms: number;
      readonly outcome: RequestOutcome["kind"];
      readonly afterClose: boolean;
      readonly error?: string;
      readonly read?: "written" | "invalid" | "dropped";
      readonly change?: Change;
    }
  | {
      readonly event: "want";
      readonly feed: string;
      readonly ids: readonly number[];
      readonly outcome: "queued" | "already-wanted" | "in-flight" | "not-held";
    }
  | {
      readonly event: "notification";
      readonly feed: string;
      readonly id: number;
      readonly outcome: "written" | "not-held";
    }
  | {
      readonly event: "report";
      readonly feed: string;
      readonly generation: number;
      readonly outcome: "written" | "invalid";
      readonly answeredWant: boolean;
      readonly change: Change;
    }
  | { readonly event: "report"; readonly outcome: "ignored" }
  | {
      readonly event: "refusal-cleared";
      readonly feed: string;
      readonly change: Change;
    };

type Listener = (event: ModelTraceEvent) => unknown;
interface Observer {
  readonly listen: Listener;
  readonly key: string;
}

interface Line {
  readonly trace_id: number;
  readonly started_at: number;
  readonly requests: readonly FeedRequest[];
}

// [LAW:effects-at-boundaries] Snapshots contain only trace-owned records
// and arrays. A listener cannot rewrite another listener's evidence or
// the description used to correlate a later reply.
function freezeSnapshot(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value))
    return;
  Object.freeze(value);
  for (const field of Object.values(value)) freezeSnapshot(field);
}

// [LAW:nothing-unseen] A line and all of its settlements pass through
// one boundary. Observers run after delivery, never inside a tmux batch.
export class ModelTrace {
  constructor(private readonly lifecycle: { readonly live: boolean }) {}
  private readonly observers = new Set<Observer>();
  private nextObserver = 0;
  private nextLine = 0;
  private nextVariable = 0;
  variable(): string {
    return "variable-" + ++this.nextVariable;
  }
  readonly failures = observable.map<string, Error>(undefined, { deep: false });

  subscribe(listen: Listener): () => void {
    const observer = { listen, key: "trace listener " + ++this.nextObserver };
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
      runInAction(() => this.failures.delete(observer.key));
    };
  }

  get enabled(): boolean {
    return this.observers.size > 0;
  }

  emit(event: ModelTraceEvent): void {
    freezeSnapshot(event);
    for (const observer of this.observers) {
      queueMicrotask(() => void this.deliver(observer, event));
    }
  }

  private async deliver(
    observer: Observer,
    event: ModelTraceEvent,
  ): Promise<void> {
    if (!this.observers.has(observer)) return;
    try {
      await observer.listen(event);
    } catch (error) {
      // A late rejection from a listener the caller disposed is retired too.
      if (this.observers.delete(observer)) {
        runInAction(() => this.failures.set(observer.key, asError(error)));
      }
    }
  }

  send(
    client: Pick<TmuxClient, "request">,
    steps: readonly [Step, ...Step[]],
  ): void {
    const line = this.enabled
      ? {
          trace_id: ++this.nextLine,
          started_at: Date.now(),
          requests: steps.map((step) => step.describe()),
        }
      : undefined;
    if (line)
      this.emit({
        event: "line",
        ...line,
        counts: {
          requests: steps.length,
          commands: steps.reduce((n, s) => n + s.commands.length, 0),
        },
      });
    const [first, ...rest] = steps;
    client.request([
      this.request(first, 0, line),
      ...rest.map((step, i) => this.request(step, i + 1, line)),
    ]);
  }

  private request(
    step: Step,
    index: number,
    line: Line | undefined,
  ): TmuxRequest {
    return {
      commands: step.commands,
      settle: (outcome) => {
        // A spawned process can drain buffered replies after dispose().
        // Correlate them without reopening a closed model's generations.
        const afterClose = !this.lifecycle.live;
        const before = line && !afterClose ? step.state?.() : undefined;
        if (!afterClose && outcome.kind !== "cut-off")
          runInAction(() => step.settle(outcome));
        if (!line || !this.enabled) return;
        const request = line.requests[index];
        const after = before && step.state?.();
        this.emit({
          event: "reply",
          trace_id: line.trace_id,
          index,
          request,
          duration_ms: Date.now() - line.started_at,
          outcome: outcome.kind,
          afterClose,
          ...(outcome.kind === "answered"
            ? {}
            : {
                error: (outcome.kind === "not-run"
                  ? outcome.failure
                  : outcome.error
                ).name,
              }),
          ...(before && after ? { change: { before, after } } : {}),
          ...(request.operation === "read"
            ? {
                read:
                  afterClose || outcome.kind !== "answered"
                    ? "dropped"
                    : after?.fault
                      ? "invalid"
                      : "written",
              }
            : {}),
        });
      },
    };
  }
}

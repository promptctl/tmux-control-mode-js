// src/window-terminal/engine/pane-stream.ts
//
// `PaneStream` — environment-agnostic pane data carrier. Owns the
// idle→seeding→live↔detached→disposed state machine for a single tmux pane,
// dispatches live byte chunks to an attached `TerminalSink`, and maintains a
// detached-mode activity counter (lastByteAt + bytesSinceLastAttach) coalesced
// to a single timer per stream.
//
// No DOM. No xterm. No React. Sinks come in over the seam declared in
// ./terminal-sink.ts; the renderer is the consumer's choice (BufferingSink for
// tests/buffering, XtermSink for the browser).
//
// [LAW:dataflow-not-control-flow] One BytesSink is attached ONCE in the
//   constructor (O2) and runs on every byte chunk for this stream's pane.
//   The same operations execute every byte; the value of `state` decides what
//   happens. `attachBytesSink` with paneScope filters by paneId, so no
//   per-callsite paneId guard exists either — the type carries the filter.
//   No subscribe/unsubscribe churn at TerminalSink attach time.
// [LAW:locality-or-seam] PaneStream's only seam to the byte producer is the
//   `BytesSink` contract via `attachBytesSink`, not the deprecated event surface.
//   This narrows what consumers can do (and what bridges must implement).
// [LAW:single-enforcer] One activity-flush timer per stream. The byte path
//   only sets a flag and calls setTimeout(boundFlush) when no flush is
//   pending — there is exactly one path that emits 'activity-changed'.
// [LAW:one-source-of-truth] State transitions live in `setState` only.
//   External views (`get state()`) read from `currentState` directly.

import type { Grid, TerminalSink } from "./terminal-sink.js";
import type { CaptureRequest } from "../../pane-screen.js";
import {
  observePaneFlow,
  type OutputBlock,
  type PaneFlowSink,
} from "../../pane-output.js";
import {
  buildSeed,
  parseGrid,
  parseSeedState,
  prepareSeedCapture,
  type Seed,
  type SeedState,
} from "./seed-builder.js";
import {
  renditionScreen,
  RenditionTracker,
  type RenditionCheckpoint,
  type RenditionChunk,
  type RenditionScreen,
  type WireScreen,
} from "./rendition.js";
// [LAW:one-way-deps] The window-terminal engine runs in the browser; it imports
// the pure pane-output core from `browser.ts`, never the root entry `index.ts`
// (which pulls the Node-only transport and breaks browser bundlers).
import type {
  SubscriptionSurface,
  TmuxClient,
  TmuxConnection,
} from "../../client.js";
import type { Outcome } from "../../delivery-queue.js";
import type { TmuxEventMap } from "../../emitter.js";
import { paneScope } from "../../pane-output.js";
import { isConnectionGone, TmuxReplyFormatError } from "../../errors.js";
import { isLiveSendRefusal, successfulReply } from "../../errors.js";
import { watchReports, type ReportWatch } from "../../watch-format.js";
import type { CommandResponse } from "../../protocol/index.js";
import { readFlag } from "../../protocol/flag.js";
import { readPanePid } from "../../protocol/pane-process.js";
import { recordFields, recordFormat } from "../../protocol/record.js";

/**
 * What a window terminal runs over: a connection whose format subscriptions
 * are its own methods, so a bridge can end them when the page goes away.
 * `TmuxClient`, `WebSocketTmuxClient` and the Electron renderer client are all
 * one.
 *
 * [LAW:no-ambient-temporal-coupling] A seed also relies on an order the types
 * cannot state, which every one of them keeps: events and pane bytes arrive in
 * the order tmux wrote them, and a command's reply resolves after its `begin`
 * event. A reply that outruns its `begin` fails the seed (`lastError`).
 */
// [LAW:composability] Only rendering belongs to the stream. The caller
// owns the sink, and a headless sink has no visibility to measure.
export type PaneSink = Pick<TerminalSink, "resize" | "seed" | "write"> &
  Partial<Pick<TerminalSink, "isVisible">>;
export type PaneConnection = TmuxConnection & SubscriptionSurface;
export type TerminalConnection = PaneConnection & Pick<TmuxClient, "claimSize">;
import {
  getScheduler,
  type ReseedPriority,
  type ReseedTarget,
} from "./reseed-scheduler.js";

// `setTimeout`/`clearTimeout`/`Date` exist in every host (browser, Node, Bun,
// Deno). Declare the minimal shapes here so the env-agnostic core
// (tsconfig.core.json — no DOM, no @types/node) still compiles.
declare const setTimeout: (handler: () => void, ms?: number) => unknown;
declare const clearTimeout: (id: unknown) => void;
declare const Date: { now(): number };

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type PaneStreamState =
  | "idle"
  | "seeding"
  | "live"
  | "detached"
  | "disposed";

export interface PaneActivity {
  readonly lastByteAt: number;
  readonly bytesSinceLastAttach: number;
}

/**
 * Which effect seam failed. `PaneStream` performs exactly two tmux effects
 * whose failure would otherwise go unseen:
 *
 * - `"subscribe"` — observing changes tmux reports about this pane. A
 *   refusal leaves its last picture visible while tmux can move on.
 * - `"seed"` — the `capture-pane` + `display-message` snapshot at attach. A
 *   failed seed leaves the consumer unable to tell "seed failed" from "the pane
 *   is genuinely blank."
 */
export type PaneStreamErrorPhase = "subscribe" | "seed";

/**
 * An effect at one of `PaneStream`'s tmux seams failed in a way that alters
 * what the consumer sees (a blank pane). Delivered on the `'error'` event and
 * retained on {@link PaneStream.lastError} so a consumer that subscribes after
 * a construction-time subscribe failure can still read it.
 *
 * Connection-gone failures ({@link isConnectionGone}) are NOT reported here:
 * the whole connection is tearing down and `reconnected` re-drives the seed /
 * subscription, so a pane-level signal for that would be noise. Only failures
 * where tmux was alive and the outcome matters reach this type.
 *
 * [LAW:no-silent-failure] Having a signal is not optional; what the consumer
 *   DOES with it (retry, fallback size, error UI) is the consumer's business.
 */
export interface PaneStreamError {
  readonly phase: PaneStreamErrorPhase;
  readonly paneId: number;
  /** The original rejection, for consumers that want to inspect the class. */
  readonly cause: unknown;
}

// Per the design doc (O6), visibility is owned by the *sink* — the sink
// knows its own DOM container's IntersectionObserver / document.visibilityState
// state. PaneStream delegates to `sink.isVisible()` when computing reseed
// priority. There is no stream-side `Visibility` type or setter.

export interface PaneStreamOptions {
  readonly client: PaneConnection;
  readonly paneId: number;
  /**
   * Lines of scrollback to include in the seed (`capture-pane -S -<N>`).
   * Default 2000 — matches tmux's default `history-limit`, so a freshly
   * attached pane can scroll back through its existing history (a pane with
   * no seeded scrollback has nothing to scroll into). Set 0 for a
   * visible-screen-only seed when minimum attach latency matters more than
   * history; higher values capture deeper history at more attach cost.
   */
  readonly historyLines?: number;
  /**
   * Coalescing window for `'activity-changed'` events. Default 100ms (O7).
   * The activity counters update synchronously on every byte; the *event*
   * fires at most once per window.
   */
  readonly activityThrottleMs?: number;
}

// [LAW:one-source-of-truth] Each event's payload is named here and nowhere
//   else; the event names, listener types, and listener registry all derive
//   from this map.
// `reconnected` listeners take no payload. We model them with `[]` instead
// of `void` so the listener type stays a plain function with zero params,
// dodging `@typescript-eslint/no-invalid-void-type` while keeping the
// per-event payload type checked.
interface PaneStreamEvents {
  "state-changed": [PaneStreamState];
  "activity-changed": [PaneActivity];
  reconnected: [];
  /** Output was lost, even if the stream was already taking a picture. */
  interrupted: [NonNullable<OutputBlock>];
  error: [PaneStreamError];
  /** A seam's outstanding failure is cleared: the seam worked since. */
  recovered: [PaneStreamErrorPhase];
}

type EventName = keyof PaneStreamEvents;

type Listener<E extends EventName> = (...args: PaneStreamEvents[E]) => void;

// [LAW:types-are-the-program] The event name is the key, so a listener can
//   only ever be stored under its own event — indexing with a generic `E`
//   yields `Set<Listener<E>>` with no cast to vouch for the pairing.
type ListenerRegistry = { [E in EventName]: Set<Listener<E>> };

type Unsubscribe = () => void;

/**
 * The capture-pane RPC phase for one stream — "is a capture in flight, and is
 * a fresh one owed?" as a single value.
 *
 * - `idle` — no capture-pane RPC outstanding.
 * - `capturing` — a capture is in flight, with the pane's bytes since it was
 *   issued and where each reply's `%begin` fell among them. `then` is what
 *   its resolution does with it (see {@link CaptureThen}).
 *
 * [LAW:types-are-the-program] Everything a capture needs lives on its
 *   `capturing` value and dies with it. Only the delivery queue exists
 *   during `presenting`, when renderer callbacks may synchronously emit bytes.
 *   [LAW:single-enforcer] `markSeedStale` and `resized` are the only `then`
 *   writes.
 *
 * Distinct, orthogonal axes deliberately kept separate: `lastCapture` (the cached
 * picture a re-attach replays) and `ReseedScheduler.currentRun` (the
 * cross-stream sweep guard, one per client). Neither is a capture *phase*.
 */
type SeedCycle = { readonly phase: "idle" } | Capturing | Presenting;
interface Presenting {
  readonly phase: "presenting";
  readonly buffer: Uint8Array[];
  then: CaptureThen;
}

// [LAW:composability] A bytes sink borrows its input only during write.
// Snapshot delivery retains a copy, with its arrival time for capture replay.
function bufferChunk(
  cycle: Capturing | Presenting,
  data: Uint8Array,
  receivedAt: number,
): void {
  const copy = new Uint8Array(data);
  if (cycle.phase === "capturing")
    cycle.buffer.push({ data: copy, receivedAt });
  else cycle.buffer.push(copy);
}

/**
 * What a capture's resolution does with it.
 * - `draw` — it is the newest picture: hand it to the sink.
 * - `draw-then-retake` — the pane changed size after it was issued. It is
 *   still exact at the size it was taken at, so it is drawn, and the pane is
 *   taken again: a pane resized continuously is drawn a picture per capture,
 *   not frozen until the resizing stops.
 * - `drop` — the pane changed under it in a way the picture cannot show (a
 *   reconnect, `%pause`, a byte while detached): dropped, and taken again
 *   while a sink is attached. A `%continue` after the capture ran drops it
 *   the same way (see `resumed`).
 */
type CaptureThen = "draw" | "draw-then-retake" | "drop";

interface Capturing {
  readonly phase: "capturing";
  then: CaptureThen;
  // Every chunk of the pane's bytes since the capture was issued, while a sink
  // waits for it (a byte while detached marks the capture stale instead). The
  // ones after the capture's `%begin` are the seed's `trailing`.
  readonly buffer: RenditionChunk[];
  // Each reply `%begin` seen while the capture flies, by tmux's command
  // number (see {@link Begin}). tmux parses a pane's bytes into its grid as it
  // writes them to the control client and runs a whole command line between
  // two of those writes, so the capture holds every byte before its line's
  // `%begin` and none after.
  readonly begins: Map<number, Begin>;
  // The `%continue`s seen while the capture flies.
  continues: number;
}

/**
 * Where a reply's `%begin` fell: how many chunks the buffer held, and how
 * many `%continue`s had come, when it came.
 */
interface Begin {
  readonly at: number;
  readonly continues: number;
  readonly rendition: RenditionCheckpoint;
}

/** A capture's reply, parsed, with where its `%begin` fell. */
interface PaneCapture {
  readonly output: readonly string[];
  readonly state: SeedState;
  readonly rendition: RenditionCheckpoint;
}

interface CaptureReply extends PaneCapture {
  readonly begunAt: number;
  // tmux resumed the pane after the capture ran: the capture misses what
  // tmux dropped while the pane was paused.
  readonly resumedAfter: boolean;
}

// [LAW:types-are-the-program] Only a main picture delivered to this
// attachment can stand in for a fresh capture on return from alternate.
// An outstanding format report can be consumed before a capture runs.
type MainScreen =
  | { readonly kind: "unknown" | "waiting" | "reported" | "watch-refused" }
  | { readonly kind: "drawn"; readonly picture: Picture };

// ---------------------------------------------------------------------------
// PaneStream
// ---------------------------------------------------------------------------

export class PaneStream implements ReseedTarget {
  readonly paneId: number;

  private readonly client: PaneConnection;
  private readonly historyLines: number;
  private readonly activityThrottleMs: number;
  private readonly paneReports: ReportWatch;
  private mainScreen: MainScreen = { kind: "unknown" };

  private currentState: PaneStreamState = "idle";
  private sink: PaneSink | null = null;
  // The captured rows and state as of a capture nothing has followed, so a
  // re-attach can hand the new sink that picture WITHOUT a fresh capture-pane
  // round-trip (re-mount churn on an idle pane → exactly one capture). Set
  // inside seed(); cleared by every byte and by anything else that moves the
  // pane (reconnect, `%pause`, `%continue`, a resize).
  private lastCapture: PaneCapture | null = null;
  // [LAW:single-enforcer] One in-flight capture-pane RPC per stream at a time,
  // plus its staleness, as a single value (see {@link SeedCycle}). attach() and
  // reseed() short-circuit while the phase is not `idle` (the resolution will
  // pick up `this.sink` whatever it is then) — required under React StrictMode,
  // where mount→cleanup→mount happens synchronously *inside* one rendered frame,
  // landing both attaches before the first capture-pane resolves. All writes
  // live in `startSeedCycle` (start), `seed()` (resolution), `markSeedStale`
  // and `resized`.
  private seedCycle: SeedCycle = { phase: "idle" };
  // Continue or an acknowledged enable can restore coverage. For an
  // unclassified gap, the first new byte is enough to request a picture.
  private blockedUntil: OutputBlock;
  private startingIdle = false;
  private snapshotOnly = false;
  // The size the newest capture was taken at, which its state line states;
  // null before the first and after a failed capture, which took no size.
  // [LAW:one-source-of-truth] The only size the stream holds. tmux's size
  //   report lags (one check a second, quiet while its value is the one it
  //   last sent) and a layout cell is not the pane (border status and
  //   scrollbars shrink it inside the cell), so neither is drawn at: each
  //   only says the pane may have moved past this picture.
  private captured: Picture | null = null;
  private readonly rendition = new RenditionTracker();
  // A rejected capture invalidates the picture, while the pane's observed
  // output can still be continuous. Only a successful capture binds its PID.
  private renditionPid: number | null | undefined;
  // The renderer can be a capture behind the observed bytes while seeding.
  private renderedScreen: RenditionScreen | undefined;

  // Activity accounting. Updated synchronously on every byte event.
  // The flush emits a frozen snapshot at most every `activityThrottleMs`.
  private currentLastByteAt = 0;
  private currentBytesSinceAttach = 0;
  private flushTimerId: unknown = null;

  // Listener registry. Per-event Sets so add/remove is O(1).
  private readonly listeners: ListenerRegistry = {
    "state-changed": new Set(),
    "activity-changed": new Set(),
    reconnected: new Set(),
    interrupted: new Set(),
    error: new Set(),
    recovered: new Set(),
  };

  // [LAW:no-silent-failure] Outstanding seam failures, retained for the pull
  //   model (`get lastError()`). The subscribe effect fires in the constructor,
  //   before any consumer can attach an `'error'` listener, so a push-only
  //   signal would emit into the void; retaining it lets a consumer that
  //   subscribes afterwards still observe the failure. Mirrors the dual
  //   push/pull the class already uses for state and activity.
  //
  // [LAW:one-source-of-truth] Keyed PER PHASE, not a single slot: subscribe and
  //   seed are independent seams that can BOTH be outstanding. A single slot
  //   would let a recovery at one seam (`clearError`) erase a still-live failure
  //   at the other — re-manufacturing the silent failure this ticket removes.
  //   Insertion order is recency (report re-inserts), so `lastError` can return
  //   the most-recent still-outstanding failure.
  private readonly seamErrors = new Map<
    PaneStreamErrorPhase,
    PaneStreamError
  >();

  // Pre-bound handlers for the non-byte events PaneStream still consumes
  // from the emitter (`reconnected`, `subscription-changed`) and for the
  // throttled activity flush. Each is allocated once at construction so
  // `client.off(...)` can find the same reference at dispose. None of these
  // are on the [HOT-PATH] — the per-byte path lives in the `BytesSink`
  // attached via `client.attachBytesSink(...)`, whose `write` closure is
  // also allocated once (in the constructor's `paneSink` literal below).
  private readonly onReconnected: (ev: TmuxEventMap["reconnected"]) => void;
  private readonly boundFlushActivity: () => void;
  private readonly onPause: (ev: TmuxEventMap["pause"]) => void;
  private readonly onContinue: (ev: { paneId?: number }) => void;
  private readonly onSessionChanged: () => void;
  private readonly onBegin: (ev: TmuxEventMap["begin"]) => void;

  // [LAW:one-source-of-truth] The byte path's only attach point. Set once in
  //   the constructor by `client.attachBytesSink(...)`; called exactly once
  //   from `dispose()`. The library's disposer is itself idempotent, so a
  //   double-call would be a no-op — guarding here is a structural assertion
  //   that PaneStream owns one attachment, not a defensive check.
  private paneSinkDisposer: (() => void) | null = null;

  constructor(opts: PaneStreamOptions) {
    this.client = opts.client;
    this.paneId = opts.paneId;
    this.historyLines = opts.historyLines ?? 2000;
    this.activityThrottleMs = opts.activityThrottleMs ?? 100;

    let block: () => OutputBlock = () => undefined;
    this.onReconnected = () => {
      // A pause belonged to the connection that carried it.
      this.startingIdle = false;
      this.blockedUntil = block();
      // The pane moved while we were disconnected: the cache and any
      // capture-pane in flight are pre-reconnect pictures, so the
      // ReseedScheduler's upcoming reseed() (or the next attach()) captures
      // afresh.
      this.rendition.reset();
      this.markSeedStale();
      // [LAW:no-ambient-temporal-coupling] The scheduler visits one pane
      // at a time. Stop writing to the old screen as soon as we reconnect.
      if (this.sink) this.setState("seeding");
      // ReseedScheduler owns dispatch; we just notify our own listeners
      // so consumers (e.g. status badges) can react.
      for (const h of this.listeners.reconnected) h();
    };
    this.boundFlushActivity = () => this.flushActivity();

    // O2: attach the byte sink at construction via `attachBytesSink` with
    // paneScope. The sink's `write` closure runs for every chunk on this
    // pane's scope for the lifetime of the attachment; state value decides
    // what happens with each chunk.
    //
    // The sink is a private object literal — PaneStream does NOT expose
    // `write` publicly because that would let consumers bypass the state
    // machine. The closure forwards into `handlePaneBytes`.
    //
    // [LAW:locality-or-seam] One attachment, one disposer. `BytesSink` via
    //   `attachBytesSink` is the pane-byte subscription surface; `reconnected`
    //   and `subscription-changed` are non-byte events and stay on the emitter.
    const paneSink: PaneFlowSink = {
      [observePaneFlow]: (read, idle = false) => {
        this.startingIdle = idle;
        block = read;
        this.blockedUntil = read();
      },
      write: (msg) => this.handlePaneBytes(msg.data),
      gap: () => {
        if (!this.blockedUntil) this.interrupt(block() ?? "write");
      },
      // [LAW:types-are-the-program] end() is required by BytesSink contract.
      // PaneStream.dispose() owns teardown; end() is a no-op here.
      end(): void {
        /* stateless sink — PaneStream.dispose() owns teardown */
      },
    };
    this.paneSinkDisposer = this.client.attachBytesSink(paneSink, {
      scope: paneScope(this.paneId),
    });

    this.client.on("reconnected", this.onReconnected);

    this.paneReports = watchReports(
      this.client,
      `%${this.paneId}`,
      PANE_REPORT_FORMAT,
      (notice) => {
        if (notice.status === "value")
          this.handlePaneReport(notice.report, notice.requested);
        else if (notice.status === "error") {
          if (this.mainScreen.kind === "waiting")
            this.mainScreen = { kind: "watch-refused" };
          this.reportError("subscribe", notice.cause);
        }
      },
    );

    // A flood: something (a bridge's backpressure, `pause-after`) paused this
    // pane's output. tmux drops what the pane writes while paused, so the
    // picture is known to be behind from the pause on, and only a fresh
    // capture after `%continue` makes it whole again. `seeding` is the state
    // that says so.
    this.onPause = (ev) => {
      if (ev.paneId !== this.paneId) return;
      this.interrupt("continue");
    };
    this.onContinue = (ev) => {
      if (ev.paneId !== undefined && ev.paneId !== this.paneId) return;
      if (ev.paneId === undefined && !this.blockedUntil) return;
      this.startingIdle = false;
      this.blockedUntil = block();
      this.resumed();
    };
    this.client.on("pause", this.onPause);
    this.client.on("continue", this.onContinue);
    this.client.on("output-enabled", this.onContinue);

    // [LAW:no-ambient-temporal-coupling] A session switch breaks output
    // without disabling it. A quiet prompt can wait for input forever.
    // Recheck flow control now, retaining the first-write boundary.
    this.onSessionChanged = () => {
      if (this.blockedUntil !== "write") return;
      this.blockedUntil = block();
      this.boundary = "first-write";
      if (!this.snapshotOnly) void this.reseed();
    };
    this.client.on("session-changed", this.onSessionChanged);

    // A `begin` arrives in tmux's order with the pane bytes, and no byte
    // falls inside a reply block, so the buffer's length when it arrives is
    // where that reply sits in the pane's bytes.
    this.onBegin = (ev) => {
      if (this.seedCycle.phase !== "capturing") return;
      this.seedCycle.begins.set(ev.commandNumber, {
        at: this.seedCycle.buffer.length,
        continues: this.seedCycle.continues,
        rendition: this.rendition.checkpoint(Date.now()),
      });
    };
    this.client.on("begin", this.onBegin);

    // [LAW:one-source-of-truth] Per-client reseed scheduler. Registering at
    // construction means the scheduler can include this stream in its very
    // first reconnect dispatch — even if the consumer hasn't called
    // attach() yet (priority() will tag it 'detached', so dispatch skips it).
    getScheduler(this.client).register(this);
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  get state(): PaneStreamState {
    return this.currentState;
  }

  // [LAW:one-source-of-truth] Live bytes may flow after the initial
  // capture failed. Only a successful, settled capture supplies a picture.
  get hasPicture(): boolean {
    return this.currentState === "live" && this.captured !== null;
  }

  get activity(): PaneActivity {
    // [LAW:no-defensive-null-guards] Always a valid value; consumers that
    // want a snapshot subscribe to 'activity-changed'.
    return Object.freeze({
      lastByteAt: this.currentLastByteAt,
      bytesSinceLastAttach: this.currentBytesSinceAttach,
    });
  }

  /**
   * The most recent STILL-OUTSTANDING seam failure, or `null` if every seam is
   * healthy. A failure at one seam that has since recovered does not mask a
   * failure still outstanding at the other — each seam is tracked independently,
   * so a subscribe failure remains visible here even after a seed failure was
   * reported and then recovered. `null` after a connection-gone failure too —
   * those are deliberately not surfaced (see {@link PaneStreamError}).
   * Pull-model companion to the `'error'` event, for consumers that subscribe
   * after a construction-time subscribe failure.
   */
  get lastError(): PaneStreamError | null {
    // Map iterates in insertion order and `reportError` re-inserts, so the last
    // value is the most-recently-surfaced outstanding failure.
    let latest: PaneStreamError | null = null;
    for (const err of this.seamErrors.values()) latest = err;
    return latest;
  }

  /**
   * The pane may have changed size since the newest picture: drop the cache
   * and take it again, attached or detached. A capture in flight is still
   * drawn, at the size it was taken at, and the pane is taken again after
   * it; one dropped stays dropped.
   *
   * A host calls it when the pane's cell in its window's layout changes
   * (`%layout-change`: a resize, a zoom, a split). tmux sends the change
   * ahead of the reply to any command run after it, so the capture this
   * issues is at the new size, however quickly the change is undone; the
   * size report is quiet for a change undone inside one of its checks.
   */
  resized(): void {
    this.retake();
  }

  // [LAW:no-ambient-temporal-coupling] tmux can retain a prefix while
  // outside the session and send it with the next write. Replace the
  // picture on that write without disturbing other readers of the bytes.
  // All viewers require a fresh picture after known loss. Only a return
  // from another session also has to account for a retained first write.
  private boundary: "first-write" | "refresh" | undefined;
  suspendCoverage(): void {
    this.detach();
    this.rendition.reset();
    this.markSeedStale();
    this.boundary = "first-write";
  }

  // [LAW:single-enforcer] A gap retires both the cached picture and any
  // capture in flight. Only the recovery signal differs.
  private interrupt(until: NonNullable<OutputBlock>): void {
    // An idle pause requested before attachment can arrive afterwards.
    // A new block interrupts coverage only once,
    // even when both the byte sink and notification report the pause.
    const changed =
      this.blockedUntil !== until &&
      !(until === "continue" && this.startingIdle);
    this.blockedUntil = until;
    this.rendition.reset();
    // A live gap cannot interrupt delivery of a snapshot-only picture.
    if (this.snapshotOnly) {
      this.lastCapture = null;
      return;
    }
    this.boundary ??= "refresh";
    this.markSeedStale();
    if (!this.sink) return;
    this.setState("seeding");
    if (changed) for (const h of this.listeners.interrupted) h(until);
  }

  // The newest picture is not the pane's now: see `resized`.
  private retake(): void {
    this.lastCapture = null;
    if (this.seedCycle.phase === "idle") void this.reseed();
    else if (this.seedCycle.then === "draw") {
      this.seedCycle.then = "draw-then-retake";
    }
  }

  /**
   * Attach a sink.
   *
   * - **First attach** (no cached seed) — issues one command line,
   *   capture-pane then the cursor-and-modes query, buffers the live bytes
   *   that arrive in the meantime, and on the reply seeds the sink with the
   *   snapshot and the bytes after the reply's `%begin`. State path:
   *   `idle → seeding → live`.
   * - **Re-attach** (a prior attach already seeded successfully) — replays
   *   the cached seed to the new sink synchronously, no tmux round-trip.
   *   State path: `detached → live`. This is the re-attach contract: mount churn
   *   (visibility flicker, React strict-mode, tab restore) must not multiply
   *   tmux load on an idle pane. Any byte invalidates the cache (the pane has
   *   moved past it), as do reconnect, `%pause`, `%continue`, a resize and a
   *   respawn.
   * - **Capture in flight** — waits for it; its resolution seeds this sink.
   */
  attach(sink: PaneSink, snapshotOnly = false): void {
    if (this.currentState === "disposed") return;
    if (this.sink !== null) {
      // Already attached. Treat as no-op rather than silently swap, which
      // would orphan the previous sink's lifecycle.
      return;
    }
    this.snapshotOnly = snapshotOnly;
    this.sink = sink;
    // Reset attach-scoped activity counter so consumers see "since I started
    // looking", not "since the universe began."
    this.currentBytesSinceAttach = 0;

    if (this.seedCycle.phase !== "idle") {
      // A capture-pane is already in flight from a previous attach (e.g.
      // React StrictMode's mount→cleanup→remount happens before the first
      // RPC resolves). Don't issue a second capture — when the in-flight
      // one resolves, it will read `this.sink` and seed it. The exactly-one-
      // capture guarantee under StrictMode depends on this short-circuit.
      // Checked before the cache: the capture in flight is newer than it.
      this.setState("seeding");
      return;
    }

    const cached = this.lastCapture;
    const expiresAt = cached?.rendition.expiresAt;
    if (cached && (expiresAt === undefined || Date.now() < expiresAt)) {
      // Build the repaint for the new renderer from the cached capture.
      // Any later pane byte clears the cache, so there are no trailing bytes.
      this.present(sink, cached, [], false);
      return;
    }

    this.lastCapture = null;
    void this.startSeedCycle();
  }

  /**
   * Detach the current sink. State flips to 'detached'; live bytes continue
   * to arrive at the output handler but only update the activity counter,
   * and mark a capture in flight stale. A capture nothing followed still
   * serves a re-attach (StrictMode's mount→cleanup→mount, synchronous: one
   * capture). Re-attaching is allowed and re-seeds.
   */
  detach(): void {
    if (this.currentState === "disposed") return;
    if (this.sink === null && this.currentState === "detached") return;
    this.sink = null;
    this.renderedScreen = undefined;
    this.forgetDrawnMain();
    if (this.seedCycle.phase === "presenting")
      this.seedCycle = { phase: "idle" };
    this.setState("detached");
    if (this.currentState === "detached") {
      const previous = this.mainScreen.kind;
      this.mainScreen = { kind: "unknown" };
      if (
        previous === "waiting" ||
        previous === "reported" ||
        previous === "watch-refused"
      )
        this.paneReports.rearm(`%${this.paneId}`);
    }
  }

  on<E extends EventName>(event: E, handler: Listener<E>): Unsubscribe {
    const set = this.listeners[event];
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  dispose(
    onCleanupError: (cause: unknown) => void = (cause) => {
      throw cause;
    },
  ): void {
    if (this.currentState === "disposed") return;
    this.setState("disposed");
    this.seedCycle = { phase: "idle" };

    // [LAW:single-enforcer] One disposer per attachment. The library's
    //   `attachBytesSink` returned function is idempotent and fires
    //   `sink.end?.()` exactly once — null-out the field so a future call
    //   path that re-enters dispose() observes "already torn down" via the
    //   value, not via a separate boolean guard.
    this.paneSinkDisposer?.();
    this.paneSinkDisposer = null;
    this.client.off("reconnected", this.onReconnected);

    this.client.off("pause", this.onPause);
    this.client.off("continue", this.onContinue);
    this.client.off("output-enabled", this.onContinue);
    this.client.off("session-changed", this.onSessionChanged);
    this.client.off("begin", this.onBegin);
    // [LAW:no-silent-failure] A public mount retains its error callback
    // after the stream's listeners detach.
    void this.paneReports.dispose().catch(onCleanupError);

    if (this.flushTimerId !== null) {
      clearTimeout(this.flushTimerId);
      this.flushTimerId = null;
    }
    this.sink = null;
    for (const set of Object.values(this.listeners)) set.clear();
    // [LAW:single-enforcer] dispose() is the one teardown — drop the retained
    //   error chain too, so a consumer holding a disposed stream can't read a
    //   stale failure and the PaneStreamError.cause chain is free to GC.
    this.seamErrors.clear();
    getScheduler(this.client).unregister(this);
  }

  // -------------------------------------------------------------------------
  // ReseedTarget
  // -------------------------------------------------------------------------

  priority(): ReseedPriority {
    if (this.currentState === "disposed") return 2;
    if (this.sink === null) return 2;
    // O6: visibility is owned by the sink. Visible-attached comes first;
    // attached-but-hidden is second. The scheduler skips priority>=2.
    return this.sink.isVisible?.() === false ? 1 : 0;
  }

  async reseed(): Promise<void> {
    if (this.currentState === "disposed") return;
    if (this.sink === null) return;
    // [LAW:single-enforcer] One in-flight capture-pane per stream. If a seed
    // is already running (the reconnect handler marked it stale, so it'll
    // auto-re-issue on resolution), there's nothing for reseed() to do.
    if (this.seedCycle.phase !== "idle") return;
    await this.startSeedCycle();
  }

  /**
   * tmux resumed the pane (`%continue`), having dropped what it wrote while
   * the pane was paused: drop the cache, and capture again. A capture in
   * flight whose `%begin` has not come runs after the `%continue` in tmux's
   * order, so it holds the pane whole and is the capture again; one whose
   * `%begin` came is dropped at its resolution and re-issues while a sink is
   * attached. So a stream attached to a pane its own attachment continued
   * takes one capture.
   */
  private resumed(): void {
    this.lastCapture = null;
    this.forgetDrawnMain();
    if (this.seedCycle.phase === "capturing") this.seedCycle.continues += 1;
    else void this.reseed();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  // [HOT-PATH] Per-byte byte-arrival path: must not allocate per call.
  // Branching on values (currentState) is fine — the rule forbids
  // allocation expressions, not conditionals.
  //
  // [LAW:types-are-the-program] No paneId parameter: `attachBytesSink` with
  //   `paneScope(paneId)` filters at the attach site, so this method receives
  //   only bytes destined for *this* PaneStream. The earlier
  //   `if (paneId !== this.paneId) return` guard existed because the
  //   `on('output', …)` emitter fan-out delivered every pane's bytes to
  //   every listener; the sink contract makes that mismatch unrepresentable
  //   at the call boundary.
  private handlePaneBytes(data: Uint8Array): void {
    this.startingIdle = false;
    if (this.currentState === "disposed") return;

    // [LAW:no-ambient-temporal-coupling] A buffered or visually skipped byte
    // can still change the pen. Observe it before deciding where it draws.
    const previousWireScreen = this.rendition.wireScreen;
    const receivedAt = Date.now();
    const stringExpired = this.rendition.feed(data, receivedAt);

    // Activity accounting (no allocation: number arithmetic + getters).
    this.currentLastByteAt = receivedAt;
    this.currentBytesSinceAttach += data.byteLength;

    // [LAW:one-source-of-truth] The cached seed is the pane's picture as of
    // its capture; any byte moves the pane past it, in every state, so the
    // next attach() captures afresh instead of replaying an older screen. A
    // single property write, allocation-free, so the [HOT-PATH] rule holds.
    this.lastCapture = null;

    // [LAW:no-ambient-temporal-coupling] Arm the throttled flush before
    // writing so a sink that disposes during write can cancel it.
    if (this.flushTimerId === null) {
      this.flushTimerId = setTimeout(
        this.boundFlushActivity,
        this.activityThrottleMs,
      );
    }

    if (this.blockedUntil === "write") this.blockedUntil = undefined;
    if (stringExpired && !this.snapshotOnly && this.sink) {
      // tmux recovered silently. A repaint closes the renderer's stale
      // control string, using a snapshot that already holds this output.
      this.markSeedStale();
      this.boundary ??= "refresh";
    }
    // [LAW:single-enforcer] Never append to an interrupted picture, even
    // after a refused capture. An in-flight capture already owns this byte.
    if (
      this.boundary &&
      !this.blockedUntil &&
      this.sink &&
      this.seedCycle.phase === "idle"
    ) {
      this.boundary = "refresh";
      void this.reseed();
      return;
    }

    if (this.currentState === "live") {
      this.followWireScreen(previousWireScreen);
      // sink is non-null in 'live' by construction (attach assigns it
      // before transitioning). Trust the state machine.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this.sink!.write(data);
    } else if (this.sink === null) {
      this.markSeedStale();
    } else if (this.seedCycle.phase !== "idle") {
      bufferChunk(this.seedCycle, data, receivedAt);
    }
  }

  private flushActivity(): void {
    this.flushTimerId = null;
    if (this.currentState === "disposed") return;
    if (this.listeners["activity-changed"].size === 0) return;
    // [LAW:single-enforcer] One frozen snapshot per window — the only
    // allocation in the byte path, well under the 2MB/60s allocation budget.
    const snap: PaneActivity = Object.freeze({
      lastByteAt: this.currentLastByteAt,
      bytesSinceLastAttach: this.currentBytesSinceAttach,
    });
    for (const h of this.listeners["activity-changed"]) h(snap);
  }

  /**
   * Begin a new seed cycle: enter `capturing`, then issue the capture.
   *
   * [LAW:no-ambient-temporal-coupling] The cycle exists before `seed()` sends
   *   the RPC: a synchronous connection (the mock server, the chaos
   *   transport) announces the reply's `%begin` inside `execute()`, and only a
   *   capturing cycle records it. A fresh cycle is also what resets
   *   staleness — there is no separate flag to clear.
   *
   * [LAW:single-enforcer] The capture's start, here, and its resolution, in
   *   `seed()`, are the only `this.seedCycle` writes besides `markSeedStale`
   *   and `resized`. And the one place a capture is issued, so the one place
   *   none is while tmux has the pane paused: tmux drops the pane's output
   *   then, so no capture taken is whole, and `%continue` takes the pane.
   */
  private startSeedCycle(): Promise<void> {
    if (this.blockedUntil && !this.snapshotOnly) {
      this.interrupt(this.blockedUntil);
      return Promise.resolve();
    }
    const cycle: Capturing = {
      phase: "capturing",
      then: "draw",
      buffer: [],
      begins: new Map(),
      continues: 0,
    };
    this.seedCycle = cycle;
    // State listeners may synchronously deliver pane bytes or retire the
    // attachment. The cycle must own those bytes before announcing it.
    this.setState("seeding");
    if (this.seedCycle !== cycle) return Promise.resolve();
    if (this.snapshotOnly || !this.blockedUntil) return this.seed(cycle);
    this.seedCycle = { phase: "idle" };
    return Promise.resolve();
  }

  /**
   * The pane moved past every picture of it this stream holds: drop the cache
   * and mark an in-flight capture stale. The triggers are a reconnect,
   * `%pause` and a byte while detached. [LAW:single-enforcer]
   * One of the two places a capture is marked stale: here, whatever its
   * `%begin`, and `resumed`, which counts a `%continue` that stales only a
   * capture whose `%begin` came before it. Both drop the cache with it, so a
   * stale capture never has a cache to fall back on. (A byte
   * behind an attached capture moves the pane past the cache but not the
   * capture — the capture's buffer holds it — so there the byte path drops
   * only the cache.)
   * [LAW:no-mode-explosion] Staleness is only meaningful mid-capture: a no-op
   * when `idle`.
   */
  private markSeedStale(): void {
    this.lastCapture = null;
    this.forgetDrawnMain();
    if (this.seedCycle.phase === "capturing") {
      this.seedCycle.then = "drop";
    } else if (this.seedCycle.phase === "presenting") {
      this.seedCycle = { phase: "idle" };
    }
  }

  private async seed(cycle: Capturing): Promise<void> {
    // `cycle` starts as `draw`. If the pane moves before the resolution
    // below, `markSeedStale` or `resized` changes what it does with it.

    // [LAW:one-source-of-truth] Keep the capture command number for the
    // %begin cut. The final row includes cursor and modes as well as size.
    const request = prepareSeedCapture(this.paneId, this.historyLines);
    let outcome: Outcome<CommandResponse>;
    try {
      const value = successfulReply(await this.client.execute(request.command));
      outcome = { ok: true, value };
    } catch (error) {
      outcome = { ok: false, error };
    }
    // [LAW:no-ambient-temporal-coupling] This capture is no longer in flight;
    // it idles the field only while the field is still its own, so a resolution
    // never ends a capture issued after it.
    if (this.seedCycle === cycle) this.seedCycle = { phase: "idle" };

    // Re-check liveness after the await; consumer may have disposed in the
    // meantime.
    if (this.currentState === "disposed") return;
    // Every failed capture reports, even one dropped below: a failure is true
    // of the pane whether or not this capture is used.
    const reply = this.readCapture(cycle, request, outcome);

    // A capture taken while tmux has the pane paused misses what tmux dropped:
    // drop it and stay seeding. `%continue` reseeds.
    if (this.blockedUntil && !this.snapshotOnly) return;

    // Stale mid-flight: the pane moved between RPC issue and now (see
    // `markSeedStale`), or tmux resumed it after the capture ran (see
    // `resumed`), so the snapshot is not the current pane state. Drop it. If
    // anyone is still attached, kick off a fresh seed — through
    // `startSeedCycle` so `this.seedCycle` follows the new cycle.
    if (cycle.then === "drop" || reply?.resumedAfter === true) {
      // No `lastSeed === null` guard: `markSeedStale` and `resumed` drop the
      // cache, so a stale in-flight
      // capture provably has no cache to fall back on. Guarding on it here
      // would be dead control-flow whose only reachable-false behavior —
      // silently skipping the re-issue and leaving a stale screen — is
      // exactly the [LAW:no-silent-failure] trap to avoid; re-issuing when a
      // sink is still attached is the fail-safe direction regardless.
      // The stale cycle's bytes all precede the new capture, so the new
      // snapshot holds them; the new cycle buffers and cuts its own.
      if (this.sink !== null) void this.startSeedCycle();
      return;
    }

    // [LAW:single-enforcer] The whole seeding→live transition lives below.
    // The capture buffer ends here. Bytes arriving in renderer callbacks
    // belong to the presentation queue.
    //
    // The pure capture-grid reconstruction (flag→escape selection, blank-row
    // padding, Latin-1→bytes) lives in `buildSeed`; PaneStream owns only the
    // effects around it — the RPCs that produced these inputs, the cache, and
    // the sink handoff below.
    // The buffered bytes tmux wrote before the capture's `%begin` are in the
    // snapshot; `trailing` is the rest. A failed capture holds none of them.
    const trailing = cycle.buffer.slice(reply === null ? 0 : reply.begunAt);

    if (!reply && (this.boundary || this.captured)) {
      this.forgetDrawnMain();
      this.captured = null;
      this.boundary ??= "refresh";
      return;
    }
    if (this.boundary === "first-write" && trailing.length) {
      this.boundary = "refresh";
      if (this.sink) void this.startSeedCycle();
      return;
    }
    if (this.boundary === "refresh") this.boundary = undefined;
    const capture = reply && this.acceptCapture(reply, trailing);
    // Cache for the next attach() — a re-attach reuses this without a fresh
    // capture-pane round-trip. A failed capture is no picture, so it is never
    // cached and the next attach is the natural recovery point. Bytes behind
    // the capture already moved the pane past the snapshot, so only a capture
    // nothing followed, and the pane did not change size after, is the
    // current picture.
    this.lastCapture =
      trailing.length === 0 && cycle.then === "draw" ? capture : null;
    // The newest capture's size and process. A failed capture took none, and
    // the sink then holds bytes of no known size: any report differs from
    // null and takes the pane again.
    this.captured = capture && {
      size: capture.state.size,
      pid: capture.state.pid,
    };
    // Bytes before the cutoff were skipped in favor of captured rows. An
    // alternate capture cannot vouch for any changes those bytes made to main.
    if (reply && reply.begunAt > 0) this.forgetDrawnMain();
    // The seed seam just succeeded (past the stale-drop guard above), so any
    // outstanding seed failure is moot — clear it so lastError stops
    // reporting a recovered transient failure.
    if (capture !== null) this.clearError("seed");

    // If no sink is attached at resolution (e.g. detach() after the RPC was
    // issued), the cache above will serve the next attach() — no extra
    // capture-pane round-trip — unless bytes followed the capture.
    const liveSink = this.sink;
    if (liveSink === null) return;

    this.present(
      liveSink,
      capture,
      trailing.map(({ data }) => data),
      cycle.then === "draw-then-retake",
    );
  }

  private acceptCapture(
    reply: CaptureReply,
    trailing: readonly RenditionChunk[],
  ): PaneCapture {
    const { output, state, rendition } = reply;
    const observed = this.rendition.reconcileCapture(
      state,
      rendition,
      this.renditionPid === state.pid,
      trailing,
    );
    this.renditionPid = state.pid;
    return { output, state, rendition: observed };
  }

  // [LAW:no-ambient-temporal-coupling] A renderer may detach or dispose
  // synchronously from any callback. Only the same attachment can finish.
  private present(
    sink: PaneSink,
    capture: PaneCapture | null,
    trailing: readonly Uint8Array[],
    retake: boolean,
  ): void {
    const wireAtCapture = capture?.rendition.wireScreen;
    const delivery: Presenting = {
      phase: "presenting",
      then: retake ? "draw-then-retake" : "draw",
      buffer: capture ? [] : trailing.slice(),
    };
    this.seedCycle = delivery;
    if (capture !== null) {
      const { output, state, rendition } = capture;
      const picture = buildSeed(output, state, this.historyLines, {
        observed: rendition,
        renderedScreen: this.renderedScreen,
      });
      sink.resize(picture.size.cols, picture.size.rows);
      if (this.seedCycle !== delivery) return;
      this.startingIdle = false;
      sink.seed(picture.captured, trailing);
      if (this.seedCycle !== delivery) return;
      this.renderedScreen = renditionScreen(rendition);
      this.followWireScreen(wireAtCapture);
      this.followMainScreen(picture);
    }
    // Array iteration includes any chunks appended by a synchronous write.
    for (const chunk of delivery.buffer) {
      if (this.seedCycle !== delivery) return;
      sink.write(chunk);
    }
    if (this.seedCycle !== delivery) return;
    this.followWireScreen(wireAtCapture);
    this.seedCycle = { phase: "idle" };
    if (delivery.then === "draw-then-retake") void this.reseed();
    else this.setState("live");
  }

  private followWireScreen(previous: WireScreen | undefined): void {
    const current = this.rendition.wireScreen;
    if (current === undefined || current === previous) return;
    this.renderedScreen = current.screen;
    if (current.resets !== (previous?.resets ?? 0)) this.forgetDrawnMain();
  }

  private forgetDrawnMain(): void {
    if (this.mainScreen.kind === "drawn") this.mainScreen = { kind: "unknown" };
  }

  private followMainScreen(picture: Seed): void {
    const previous = this.mainScreen;
    if (!picture.alternateScreen || picture.dead) {
      this.mainScreen = picture.alternateScreen
        ? { kind: "unknown" }
        : { kind: "drawn", picture: { size: picture.size, pid: picture.pid } };
      if (
        previous.kind === "waiting" ||
        previous.kind === "reported" ||
        previous.kind === "watch-refused"
      )
        this.paneReports.rearm(`%${this.paneId}`);
      return;
    }
    if (previous.kind === "waiting") return;
    if (previous.kind === "drawn" && showsPane(previous.picture, picture))
      return;
    // [LAW:no-ambient-temporal-coupling] A fresh name sees a return even
    // when tmux never sampled the preceding visit to alternate. Use %*
    // because newer tmux skips dead panes in single-pane subscriptions.
    this.mainScreen = { kind: "waiting" };
    this.paneReports.rearm("%*");
  }

  /**
   * The capture's picture and where its `%begin` fell among the buffered
   * bytes, or null when there is none to seed with.
   *
   * An initial capture failure can fall back to plain writes. After a
   * gap or a failed replacement, keep the last picture until another
   * capture succeeds. `lastError` records the failure.
   *
   * [LAW:no-silent-failure] "Went live without a picture" is
   *   indistinguishable from "the pane is genuinely blank" — so the failure is
   *   lifted to the 'error' seam. `reportError` classifies connection-gone as
   *   quiet (the reconnect handler re-drives the seed); a live tmux failure
   *   (%error, corrupted terminator), a connection that settled the reply
   *   ahead of its `%begin`, or a state reply not in `SEED_STATE_FORMAT`'s
   *   shape surfaces.
   */
  private readCapture(
    cycle: Capturing,
    capture: CaptureRequest,
    outcome: Outcome<CommandResponse>,
  ): CaptureReply | null {
    if (!outcome.ok) {
      this.reportError("seed", outcome.error);
      return null;
    }
    const { commandNumber, output } = outcome.value;
    const begin = cycle.begins.get(commandNumber);
    if (begin === undefined) {
      this.reportError(
        "seed",
        new Error(
          `capture of %${this.paneId} resolved before its %begin ` +
            `(command ${commandNumber}): the connection does not deliver ` +
            `a reply after the events tmux wrote before it`,
        ),
      );
      return null;
    }
    try {
      const { rows, state: stateLine } = capture.read(output);
      const state = parseSeedState(stateLine);
      if (state === null)
        throw new TmuxReplyFormatError(capture.command, [stateLine]);
      return {
        output: rows,
        state,
        begunAt: begin.at,
        rendition: begin.rendition,
        resumedAfter: begin.continues < cycle.continues,
      };
    } catch (error) {
      this.reportError("seed", error);
      return null;
    }
  }

  private handlePaneReport(
    ev: TmuxEventMap["subscription-changed"],
    requested: boolean,
  ): void {
    if (ev.paneId !== this.paneId) return;
    if (this.currentState === "disposed") return;
    const report = parsePaneReport(ev.value);
    if (report === null) {
      this.reportError(
        "subscribe",
        new TmuxReplyFormatError(PANE_REPORT_FORMAT, [ev.value]),
      );
      return;
    }
    const refused = this.mainScreen.kind === "watch-refused";
    const finished =
      (this.mainScreen.kind === "waiting" || refused) &&
      (!report.alternateScreen || report.dead);
    if (finished) this.mainScreen = { kind: "reported" };
    else if (refused && requested) this.mainScreen = { kind: "waiting" };
    // A fallback still describes geometry. Only the requested registration
    // or a report that finds main again answers the handoff failure.
    if (requested || finished) this.clearError("subscribe");
    // A report is not a size to draw at: tmux sends it up to a second late.
    // It says only whether the newest picture is at the pane's size and of
    // its process. A size that differs means the pane moved past the picture
    // with no layout change (border status, scrollbars) or the picture is
    // older than the change. A process that differs means a respawn, which
    // clears the screen with no output. Either way: take it again, detached
    // too, since neither prints anything that would. A stream with no
    // picture of known size takes it again too. tmux sends a report only
    // when its value changes, so a late one costs one capture at most.
    if (finished || !showsPane(this.captured, report)) this.retake();
  }

  private setState(next: PaneStreamState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    for (const h of this.listeners["state-changed"]) h(next);
  }

  // [LAW:effects-at-boundaries] The pure interior kept computing (the stream
  //   still flips to live, bytes still flow); this is the edge REPORTING the
  //   effect's failure. Single enforcer for the 'error' seam: every seam
  //   failure routes through here, so classification lives in exactly one place.
  //
  // [LAW:no-silent-failure] Classify by error CLASS, never tmux English.
  //   When the connection is down, reconnect re-drives observation and
  //   capture. A ready connection can refuse a write without closing.
  //   Pass the cause through for consumers to inspect.
  private reportError(phase: PaneStreamErrorPhase, cause: unknown): void {
    if (this.currentState === "disposed") return;
    if (
      isConnectionGone(cause) &&
      !isLiveSendRefusal(cause, this.client.connectionState)
    )
      return;
    const error: PaneStreamError = { phase, paneId: this.paneId, cause };
    // Delete-then-set so a re-reported phase moves to the end of the Map's
    // insertion order — keeps `lastError` recency-correct across both seams.
    this.seamErrors.delete(phase);
    this.seamErrors.set(phase, error);
    for (const h of this.listeners.error) h(error);
  }

  // [LAW:one-source-of-truth] `lastError` claims "an outstanding failure at this
  //   seam." That claim is superseded the moment the SAME seam demonstrates
  //   success — a recovered seed for the "seed" phase, a delivered pane size for
  //   the "subscribe" phase. Clearing then (and only then) keeps the pull-model
  //   value honest instead of stranding a stale error after recovery. Phase-
  //   gated so a seed success never wipes an outstanding subscribe failure, and
  //   vice versa. (Reconnect is NOT a clear point: it re-issues the seed and
  //   the subscription, but only a delivered size vouches for the latter.)
  private clearError(phase: PaneStreamErrorPhase): void {
    if (!this.seamErrors.delete(phase)) return;
    for (const h of this.listeners.recovered) h(phase);
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// What a picture was taken of: the pane's size and its process.
interface Picture {
  readonly size: Grid;
  readonly pid: number | null;
}

interface PaneReport extends Picture {
  readonly alternateScreen: boolean;
  readonly dead: boolean;
}

// [LAW:one-source-of-truth] The report PaneStream subscribes to and the
//   grammar `parsePaneReport` reads.
const PANE_REPORT_FIELDS = [
  "pane_width",
  "pane_height",
  "pane_pid",
  "alternate_on",
  "pane_dead",
] as const;
export const PANE_REPORT_FORMAT = recordFormat(
  PANE_REPORT_FIELDS.map((field) => `#{${field}}`),
);

// [LAW:parse-dont-validate] A report can drive a retake only once its pane
// dimensions, process and flags have a valid wire representation.
function parsePaneReport(value: string): PaneReport | null {
  const fields = recordFields(value);
  if (fields?.length !== PANE_REPORT_FIELDS.length) return null;
  const values = Object.fromEntries(
    PANE_REPORT_FIELDS.map((name, i) => [name, fields[i]] as const),
  );
  const size = parseGrid(values.pane_width, values.pane_height);
  const pid = readPanePid(values.pane_pid);
  const alternateScreen = readFlag(values.alternate_on);
  const dead = readFlag(values.pane_dead);
  return size === null ||
    pid === undefined ||
    alternateScreen === undefined ||
    dead === undefined
    ? null
    : { size, pid, alternateScreen, dead };
}

// Whether a picture shows the pane a report describes. With no picture of
// known size, none does.
function showsPane(picture: Picture | null, report: Picture): boolean {
  return (
    picture !== null &&
    picture.size.cols === report.size.cols &&
    picture.size.rows === report.size.rows &&
    picture.pid === report.pid
  );
}

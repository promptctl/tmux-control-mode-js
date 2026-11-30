// examples/web-multiplexer/web/bisect-store.ts
//
// BisectStore — the IO boundary for "bisect a TUI bug in a recorded session". It
// captures a session exactly as the .9 time machine and .10 moment diff do —
// seed every pane with a `capture-pane -e -p -S - -E -` snapshot, THEN record the
// forward firehose — and in review runs git-bisect over the selected pane's
// recorded byte stream. The user is the oracle: at each step the store
// reconstructs the screen at the probe offset and the user judges "bug present?".
// Each verdict halves the search until it pins the offending byte, which the pure
// engine names back to its escape sequence.
//
// [LAW:no-ambient-temporal-coupling] ORDERING IS OWNED, NOT INCIDENTAL: the seed
//   capture must COMPLETE before firehose buffering opens, or a forward byte
//   would be counted twice (baked into a later seed AND in the stream).
//   `startRecording` awaits every `capture-pane`, THEN moves `capture` to
//   "recording"; only from that move does `onFirehoseBytes` buffer. Identical to
//   the .10 store — the verbatim-identical capture pieces are imported from
//   `recording-capture`, not re-stated. [LAW:one-source-of-truth]
// [LAW:effects-at-boundaries] The firehose subscription + buffering + the wall
//   clock live here; the bisect math (reducer, reconstruction, culprit naming) is
//   the pure `bisect-engine`. The store holds the bisect STATE and reconstructs
//   the probe screen; it owns no search logic of its own.
// [LAW:dataflow-not-control-flow] The oracle's verdict is a value the user
//   supplies via `markPresent`/`markAbsent`; the reducer is blind to its source,
//   so this store and the engine's `autoBisect` drive the identical reducer.

import { makeAutoObservable, observable, runInAction } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import {
  EMPTY_RECORDING,
  buildRecording,
  busiestPane,
  locateOffset,
  paneStreamBytes,
  type PaneGeometry,
  type Recording,
  type RecordedChunk,
  type StreamLocation,
} from "./session-recording-engine.ts";
import { type ScrollbackSnapshot, type Timeline } from "./scrollback-engine.ts";
import type { AttributionGrid } from "./byte-attribution-engine.ts";
import {
  type BisectState,
  type Culprit,
  type OffendingSequence,
  culprit,
  culpritSequence,
  gridFromStream,
  isConverged,
  probeOffset,
  recordVerdict,
  startBisect,
} from "./bisect-engine.ts";
import {
  IDLE,
  MAX_RECORDING_BYTES,
  captureSeeds,
  firstKey,
  limitHit,
  now,
  seedTruncated,
  type CapturePhase,
} from "./recording-capture.ts";

/** Cadence of the live elapsed-time counter shown while recording. */
const TICK_INTERVAL_MS = 100;

export type BisectPhase = CapturePhase["kind"];

export class BisectStore {
  /** Where the capture stands. [LAW:no-mode-explosion] One union, no flags. */
  capture: CapturePhase = IDLE;
  /** The firehose subscription, held while the mode is active. */
  private tap: (() => void) | null = null;

  /** The frozen forward artifact, available in `review`. */
  recording: Recording = EMPTY_RECORDING;
  /** Per-pane seed snapshots captured at record-start; empty until `review`. */
  snapshots: ReadonlyMap<number, ScrollbackSnapshot> = new Map();

  liveDurationMs = 0;

  /** Which recorded pane the bisect searches. */
  selectedPaneId: number | null = null;

  /**
   * The live binary search over the selected pane's byte stream, or null before
   * review / when the pane recorded no forward bytes (nothing to bisect). The
   * user's verdicts narrow it; the engine reads the culprit off it.
   */
  bisect: BisectState | null = null;

  /** Every probe the user has judged, oldest first — the search path. */
  steps: { readonly offset: number; readonly verdict: "present" | "absent" }[] =
    [];

  // --- capture buffer (non-observable; frozen into `recording` on stop) ---
  private buffer: RecordedChunk[] = [];
  private capturedBytes = 0;
  private captureStartedAt = 0;
  private pendingSeeds = new Map<number, ScrollbackSnapshot>();
  private readonly geometry = new Map<number, PaneGeometry>();

  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(private readonly bridge: TmuxBridge) {
    makeAutoObservable<
      this,
      | "bridge"
      | "buffer"
      | "capturedBytes"
      | "captureStartedAt"
      | "pendingSeeds"
      | "geometry"
      | "ticker"
      | "tap"
    >(this, {
      capture: observable.ref,
      tap: observable.ref,
      bridge: false,
      buffer: false,
      capturedBytes: false,
      captureStartedAt: false,
      pendingSeeds: false,
      geometry: false,
      ticker: false,
    });

    this.ticker = setInterval(() => this.tick(), TICK_INTERVAL_MS);
  }

  dispose(): void {
    this.stop();
    clearInterval(this.ticker);
  }

  get phase(): BisectPhase {
    return this.capture.kind;
  }

  /** True while the mode is active. */
  get active(): boolean {
    return this.tap !== null;
  }

  get limitHit(): boolean {
    return limitHit(this.capture);
  }

  get seedTruncated(): boolean {
    return seedTruncated(this.capture);
  }

  // -------------------------------------------------------------------------
  // Firehose lifecycle (mode active)
  // -------------------------------------------------------------------------

  /** Subscribe to the firehose. Idempotent. Called on entering the mode. */
  start(): void {
    if (this.tap !== null) return;
    this.tap = this.bridge.onFirehose((paneId, data) =>
      this.onFirehoseBytes(paneId, data),
    );
  }

  /**
   * Unsubscribe on leaving the mode: a capture in progress is frozen for
   * review, and one still seeding is abandoned.
   */
  stop(): void {
    if (this.tap === null) return;
    if (this.capture.kind === "recording") this.stopRecording();
    if (this.capture.kind === "seeding") this.capture = IDLE;
    this.tap();
    this.tap = null;
  }

  // -------------------------------------------------------------------------
  // Recording lifecycle
  // -------------------------------------------------------------------------

  /**
   * Arm and begin recording: FIRST capture every pane's scrollback seed, THEN
   * open forward buffering. The await between the two halves guarantees no
   * forward byte is both seeded and streamed. A double Record is ignored while
   * seeding or recording, and a Record outside the mode has no bytes to take.
   */
  startRecording(): void {
    const kind = this.capture.kind;
    if (this.tap === null || kind === "seeding" || kind === "recording") return;
    const seeding = { kind: "seeding" } as const;
    runInAction(() => {
      this.capture = seeding;
      this.recording = EMPTY_RECORDING;
      this.snapshots = new Map();
      this.selectedPaneId = null;
      this.bisect = null;
      this.steps = [];
      this.liveDurationMs = 0;
    });
    void captureSeeds(this.bridge, "bisect").then(({ seeds, truncated }) => {
      // Leaving the mode or a reset while seeds were in flight abandoned them.
      if (this.capture !== seeding) return;
      this.pendingSeeds = seeds;
      this.geometry.clear();
      for (const [paneId, snap] of seeds)
        this.geometry.set(paneId, snap.geometry);
      this.buffer = [];
      this.capturedBytes = 0;
      this.captureStartedAt = now();
      runInAction(() => {
        this.capture = { kind: "recording", seedTruncated: truncated };
      });
    });
  }

  /** Freeze the forward buffer + seeds into the review artifacts. */
  stopRecording(): void {
    this.freeze(false);
  }

  /** Freeze the capture for review; `byLimit` says the byte cap ended it. */
  private freeze(byLimit: boolean): void {
    const capture = this.capture;
    if (capture.kind !== "recording") return;
    const rec = buildRecording(this.buffer, this.geometry);
    const seeds = this.pendingSeeds;
    // The bisectable panes are the SEEDED ones; prefer the busiest among them so
    // review opens on the most interesting pane that can actually be searched.
    const busiest = busiestPane(rec);
    const selected =
      busiest !== null && seeds.has(busiest) ? busiest : firstKey(seeds);
    runInAction(() => {
      this.recording = rec;
      this.snapshots = seeds;
      this.capture = {
        kind: "review",
        seedTruncated: capture.seedTruncated,
        limitHit: byLimit,
      };
      this.selectedPaneId = selected;
      this.bisect = this.freshBisect(selected, rec);
      this.steps = [];
    });
  }

  /** Discard the current recording and return to idle (armed). */
  reset(): void {
    runInAction(() => {
      this.capture = IDLE;
      this.recording = EMPTY_RECORDING;
      this.snapshots = new Map();
      this.selectedPaneId = null;
      this.bisect = null;
      this.steps = [];
      this.liveDurationMs = 0;
    });
  }

  private onFirehoseBytes(paneId: number, data: Uint8Array): void {
    if (this.capture.kind !== "recording") return;
    // Own the bytes immutably — the transport may reuse its backing buffer.
    const bytes = data.slice();
    this.buffer.push({ paneId, tMs: now() - this.captureStartedAt, bytes });
    this.capturedBytes += bytes.length;
    if (this.capturedBytes >= MAX_RECORDING_BYTES) this.freeze(true);
  }

  // -------------------------------------------------------------------------
  // Review — the bisect
  // -------------------------------------------------------------------------

  /** Build the per-pane timeline the engine reconstructs from. */
  timelineFor(paneId: number): Timeline | null {
    const snapshot = this.snapshots.get(paneId);
    if (snapshot === undefined) return null;
    return {
      snapshot,
      recording: this.recording,
      paneId,
      durationMs: this.recording.durationMs,
    };
  }

  /** The selected pane's timeline, or null if none is bisectable. */
  get timeline(): Timeline | null {
    return this.selectedPaneId === null
      ? null
      : this.timelineFor(this.selectedPaneId);
  }

  /**
   * The selected pane's whole forward byte stream — the axis the search runs
   * over. Memoized by MobX, so the many probe reconstructions concatenate it
   * once. [LAW:one-source-of-truth] derived from the recording, never tracked.
   */
  get stream(): Uint8Array {
    if (this.selectedPaneId === null) return new Uint8Array(0);
    return paneStreamBytes(this.recording, this.selectedPaneId);
  }

  /** A fresh search bracketing the pane's whole stream, or null if it's empty. */
  private freshBisect(
    paneId: number | null,
    rec: Recording,
  ): BisectState | null {
    if (paneId === null) return null;
    const len = paneStreamBytes(rec, paneId).length;
    return len <= 0 ? null : startBisect(len);
  }

  /** True once the search has pinned the offending byte. */
  get converged(): boolean {
    return this.bisect !== null && isConverged(this.bisect);
  }

  /**
   * The byte offset whose reconstructed screen the user is currently judging.
   * While searching it is the midpoint probe; once converged it is the bad-end
   * (the first broken screen), so the user sees what they were hunting. Null when
   * there is nothing to bisect. [LAW:dataflow-not-control-flow] one offset feeds
   * the same reconstruction every render; only its value changes.
   */
  get displayOffset(): number | null {
    if (this.bisect === null) return null;
    const c = culprit(this.bisect);
    return c !== null ? c.badOffset : probeOffset(this.bisect);
  }

  /** The reconstructed screen at `displayOffset` — the grid the view paints. */
  get displayGrid(): AttributionGrid | null {
    const tl = this.timeline;
    const offset = this.displayOffset;
    if (tl === null || offset === null) return null;
    return gridFromStream(
      tl.snapshot,
      tl.snapshot.geometry,
      this.stream,
      offset,
    );
  }

  /** The culprit once converged, else null — the offending byte boundary. */
  get culprit(): Culprit | null {
    return this.bisect === null ? null : culprit(this.bisect);
  }

  /** The escape sequence (or text run) the culprit byte belongs to. */
  get offendingSequence(): OffendingSequence | null {
    const c = this.culprit;
    return c === null ? null : culpritSequence(this.stream, c.byteOffset);
  }

  /** When + which `%output` chunk delivered the culprit byte (.8 provenance). */
  get culpritLocation(): StreamLocation | null {
    const c = this.culprit;
    if (c === null || this.selectedPaneId === null) return null;
    return locateOffset(this.recording, this.selectedPaneId, c.byteOffset);
  }

  /** How many more probes remain at most — log2 of the open interval. */
  get probesRemaining(): number {
    if (this.bisect === null || isConverged(this.bisect)) return 0;
    return Math.ceil(Math.log2(this.bisect.hi - this.bisect.lo));
  }

  selectPane(paneId: number): void {
    runInAction(() => {
      this.selectedPaneId = paneId;
      this.bisect = this.freshBisect(paneId, this.recording);
      this.steps = [];
    });
  }

  /** Mark the probe screen as showing the bug — narrow the bad ceiling down. */
  markPresent(): void {
    this.applyVerdict("present");
  }

  /** Mark the probe screen as clean — lift the good floor up. */
  markAbsent(): void {
    this.applyVerdict("absent");
  }

  private applyVerdict(verdict: "present" | "absent"): void {
    // Capture into a local so the non-null/unconverged narrowing survives into
    // the action closure — no cast needed across the observable read.
    const state = this.bisect;
    if (state === null || isConverged(state)) return;
    const offset = probeOffset(state);
    runInAction(() => {
      this.steps = [...this.steps, { offset, verdict }];
      this.bisect = recordVerdict(state, verdict);
    });
  }

  /** Restart the search over the same pane from the full bracket. */
  restartBisect(): void {
    runInAction(() => {
      this.bisect = this.freshBisect(this.selectedPaneId, this.recording);
      this.steps = [];
    });
  }

  /**
   * The single timing authority: while recording, advance the live elapsed
   * counter. The bisect is static, so the ticker does nothing outside recording.
   * [LAW:no-ambient-temporal-coupling] one owner for the only clock this store has.
   */
  private tick(): void {
    if (this.capture.kind !== "recording") return;
    runInAction(() => {
      this.liveDurationMs = now() - this.captureStartedAt;
    });
  }
}

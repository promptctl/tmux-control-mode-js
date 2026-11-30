// examples/web-multiplexer/web/moment-diff-store.ts
//
// MomentDiffStore — the IO boundary for "diff two moments in pane history". It
// captures a session exactly as the .9 time machine does — seed every pane with
// a `capture-pane -e -p -S - -E -` snapshot, THEN record the forward firehose —
// and in review exposes TWO playheads (A and B) over recorded time. The pure
// `moment-diff-engine` reconstructs the pane's screen at each, seeded from the
// SAME snapshot, and reports cell-by-cell + cursor what changed. There is no
// playback clock: a diff is static, not animated.
//
// [LAW:no-ambient-temporal-coupling] ORDERING IS OWNED, NOT INCIDENTAL: the seed
//   capture must COMPLETE before firehose buffering opens, or a forward byte
//   would be counted twice (once baked into a later seed, once in the stream).
//   `startRecording` awaits every `capture-pane`, THEN moves `capture` to
//   "recording"; only from that move does `onFirehoseBytes` buffer.
// [LAW:effects-at-boundaries] The firehose subscription + buffering live here;
//   the wall clock too. The seed capture (list-panes + capture-pane) is shared
//   IO lifted to `recording-capture`, and the diff math (`diffMoments`) is pure.
// [LAW:one-source-of-truth] The frozen `Recording` + the per-pane snapshot map
//   are the artifacts; the `diff` getter DERIVES everything the view shows from
//   them via the engine, never tracked as parallel state. The verbatim-identical
//   capture pieces this store shares with the .9 time machine (`captureSeeds`,
//   `parsePaneList`, the caps, `firstKey`, `now`) are imported from
//   `recording-capture`, not re-stated — both seeding stores read one definition.
//   What stays here is the firehose/phase state machine, which genuinely diverges
//   from .9's (a static two-playhead diff vs a single playhead with a playback
//   clock), so it is not forced into a shared base. [LAW:no-mode-explosion]

import { makeAutoObservable, observable, runInAction } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import {
  EMPTY_RECORDING,
  buildRecording,
  busiestPane,
  type PaneGeometry,
  type Recording,
  type RecordedChunk,
} from "./session-recording-engine.ts";
import { type ScrollbackSnapshot, type Timeline } from "./scrollback-engine.ts";
import { diffMoments, type MomentDiff } from "./moment-diff-engine.ts";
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

export type DiffPhase = CapturePhase["kind"];

export class MomentDiffStore {
  /** Where the capture stands. [LAW:no-mode-explosion] One union, no flags. */
  capture: CapturePhase = IDLE;
  /** The firehose subscription, held while the mode is active. */
  private tap: (() => void) | null = null;

  /** The frozen forward artifact, available in `review`. */
  recording: Recording = EMPTY_RECORDING;
  /** Per-pane seed snapshots captured at record-start; empty until `review`. */
  snapshots: ReadonlyMap<number, ScrollbackSnapshot> = new Map();

  /** Elapsed capture time, ticked live so the UI can show a duration counter. */
  liveDurationMs = 0;

  /** Which recorded pane the diff renders. */
  selectedPaneId: number | null = null;

  /**
   * The two playheads as fractions `[0,1]` of recorded time (A = before, B =
   * after). A diff operates purely on recorded time — both moments share the one
   * seed — so there is no history-scroll region to map, unlike the .9 axis.
   * Defaults span the whole clip: "what changed from start to end".
   */
  posA = 0;
  posB = 1;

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

  get phase(): DiffPhase {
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
   * open forward buffering. The await between the two halves is the whole point —
   * it guarantees no forward byte is both seeded and streamed. A double Record is
   * ignored while seeding or recording. A Record outside the mode has no bytes
   * to take.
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
      this.liveDurationMs = 0;
    });
    void captureSeeds(this.bridge, "moment diff").then(
      ({ seeds, truncated }) => {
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
      },
    );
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
    // The diffable panes are the SEEDED ones; prefer the busiest among them so
    // review opens on the most interesting pane that can actually be diffed.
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
      // Open spanning the whole clip: A at the start, B at the end.
      this.posA = 0;
      this.posB = 1;
    });
  }

  /** Discard the current recording and return to idle (armed). */
  reset(): void {
    runInAction(() => {
      this.capture = IDLE;
      this.recording = EMPTY_RECORDING;
      this.snapshots = new Map();
      this.selectedPaneId = null;
      this.posA = 0;
      this.posB = 1;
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
  // Review
  // -------------------------------------------------------------------------

  /** Build the per-pane timeline the engine diffs. Null if the pane has no seed. */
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

  /** The selected pane's timeline, or null if none is diffable. */
  get timeline(): Timeline | null {
    return this.selectedPaneId === null
      ? null
      : this.timelineFor(this.selectedPaneId);
  }

  /** Recorded time (ms) of playhead A. */
  get tAMs(): number {
    const tl = this.timeline;
    return tl === null ? 0 : this.posA * tl.durationMs;
  }

  /** Recorded time (ms) of playhead B. */
  get tBMs(): number {
    const tl = this.timeline;
    return tl === null ? 0 : this.posB * tl.durationMs;
  }

  /**
   * The diff the view renders — derived from the two playheads against the
   * selected pane's timeline. Null when no pane is diffable. [LAW:one-source-of-
   * truth] the single place "what changed" is computed.
   */
  get diff(): MomentDiff | null {
    const tl = this.timeline;
    if (tl === null) return null;
    return diffMoments(tl, this.tAMs, this.tBMs);
  }

  selectPane(paneId: number): void {
    this.selectedPaneId = paneId;
    this.posA = 0;
    this.posB = 1;
  }

  /** Scrub playhead A to an absolute fraction `[0,1]`, clamped. */
  seekA(frac: number): void {
    this.posA = Math.max(0, Math.min(1, frac));
  }

  /** Scrub playhead B to an absolute fraction `[0,1]`, clamped. */
  seekB(frac: number): void {
    this.posB = Math.max(0, Math.min(1, frac));
  }

  /**
   * The single timing authority: while recording, advance the live elapsed
   * counter. A diff is static, so the ticker does nothing outside recording.
   * [LAW:no-ambient-temporal-coupling] one owner for the only clock this store has.
   */
  private tick(): void {
    if (this.capture.kind !== "recording") return;
    runInAction(() => {
      this.liveDurationMs = now() - this.captureStartedAt;
    });
  }
}

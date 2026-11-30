// examples/web-multiplexer/web/sync-store.ts
//
// SyncScrollStore — the IO boundary for "synchronized scrollback across linked
// panes". It captures the same way the .9 time machine does (seed every pane with
// a `capture-pane -e` snapshot at record-start, THEN record the forward firehose),
// and adds the .13 axis: ONE shared scrub cursor drives N linked panes in
// lockstep, every one reconstructed at the same recorded instant.
//
// WHAT DIVERGES FROM .9 (why this is its own store, not a base class — the
// SHOWCASE warns against forcing one shape over genuinely different demos
// [LAW:no-mode-explosion]): .9 scrubs ONE pane on a unified history+time axis;
// .13 scrubs N panes on a LIVE-ONLY shared axis. Scrollback rows are
// untimestamped, so there is no shared scrollback position across panes — the sync
// cursor is recorded time and only recorded time. The identical capture pieces
// (`captureSeeds`, the caps, `now`) are imported from `recording-capture`, not
// re-stated. [LAW:one-source-of-truth]
//
// [LAW:no-ambient-temporal-coupling] ORDERING IS OWNED: the seed capture must
//   COMPLETE before firehose buffering opens, or a forward byte would be counted
//   twice (baked into a seed AND streamed). `startRecording` awaits every
//   `capture-pane`, then flips `phase` and stamps `captureStartedAt`.
// [LAW:effects-at-boundaries] The firehose subscription, the wall clock and the
//   playback ticker live here. The byte math the view paints — `paintAt`,
//   `forwardDelta`, `syncFrame` — is pure and unit-tested in `sync-engine`.

import { makeAutoObservable, observable, runInAction } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import {
  EMPTY_RECORDING,
  buildRecording,
  type PaneGeometry,
  type Recording,
  type RecordedChunk,
} from "./session-recording-engine.ts";
import type { ScrollbackSnapshot } from "./scrollback-engine.ts";
import {
  type SyncGroup,
  cursorMs,
  groupDuration,
  linkablePanes,
} from "./sync-engine.ts";
import {
  IDLE,
  MAX_RECORDING_BYTES,
  captureSeeds,
  limitHit,
  now,
  seedTruncated,
  type CapturePhase,
} from "./recording-capture.ts";

/** Playback ticker cadence — ~30fps is smooth for a scrubbing terminal. */
const TICK_INTERVAL_MS = 33;

export type RecorderPhase = CapturePhase["kind"];

/** What review adds to a capture: whether the playhead is running. */
interface Playback {
  readonly playing: boolean;
}

/** Available playback speeds. */
export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export class SyncScrollStore {
  /** Where the capture stands. [LAW:no-mode-explosion] One union, no flags. */
  capture: CapturePhase<Playback> = IDLE;
  /** The firehose subscription, held while the mode is active. */
  private tap: (() => void) | null = null;

  /** The frozen forward artifact, available in `review`. */
  recording: Recording = EMPTY_RECORDING;
  /** Per-pane seed snapshots captured at record-start; empty until `review`. */
  snapshots: ReadonlyMap<number, ScrollbackSnapshot> = new Map();
  /**
   * Which seeded panes are linked into lockstep playback. A MobX-observable Set —
   * membership IS the value, so toggling never mutates an object key (no
   * `delete`). [LAW:dataflow-not-control-flow]
   */
  linked = new Set<number>();

  /** Elapsed capture time, ticked live so the UI can show a duration counter. */
  liveDurationMs = 0;

  /** The one shared scrub position on the `[0,1]` recorded-time axis. */
  pos = 0;
  rate: PlaybackRate = 1;

  // --- capture buffer (non-observable; frozen into `recording` on stop) ---
  private buffer: RecordedChunk[] = [];
  private capturedBytes = 0;
  private captureStartedAt = 0;
  private pendingSeeds = new Map<number, ScrollbackSnapshot>();
  private readonly geometry = new Map<number, PaneGeometry>();

  // --- playback clock ---
  private lastTickAt = 0;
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
      | "lastTickAt"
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
      lastTickAt: false,
      ticker: false,
    });

    this.lastTickAt = now();
    this.ticker = setInterval(() => this.tick(), TICK_INTERVAL_MS);
  }

  dispose(): void {
    this.stop();
    clearInterval(this.ticker);
  }

  get phase(): RecorderPhase {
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

  /** True while review plays the recording forward. */
  get playing(): boolean {
    return this.capture.kind === "review" && this.capture.playing;
  }

  /** Run or stop the playhead; only a review has one. */
  private setPlaying(playing: boolean): void {
    const capture = this.capture;
    if (capture.kind === "review") this.capture = { ...capture, playing };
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
   * open forward buffering. The await between the two halves guarantees no forward
   * byte is both seeded and streamed. A double Record is ignored while seeding or
   * recording. A Record outside the mode has no bytes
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
      this.linked = new Set();
      this.pos = 0;
      this.liveDurationMs = 0;
    });
    void captureSeeds(this.bridge, "sync scrollback").then(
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

  /** Freeze the forward buffer + seeds into the review artifacts; link every pane. */
  stopRecording(): void {
    this.freeze(false);
  }

  /** Freeze the capture for review; `byLimit` says the byte cap ended it. */
  private freeze(byLimit: boolean): void {
    const capture = this.capture;
    if (capture.kind !== "recording") return;
    const rec = buildRecording(this.buffer, this.geometry);
    const seeds = this.pendingSeeds;
    runInAction(() => {
      this.recording = rec;
      this.snapshots = seeds;
      // Default: link every seeded pane — you recorded them all, so the
      // synchronized view shows them all; the user can unlink to declutter.
      this.linked = new Set(
        linkablePanes({ recording: rec, snapshots: seeds, linked: new Set() }),
      );
      this.capture = {
        kind: "review",
        seedTruncated: capture.seedTruncated,
        limitHit: byLimit,
        playing: false,
      };
      // Open at the end (the latest moment) so the first drag rewinds every pane
      // together — the synchronized-rewind story is visible immediately.
      this.pos = 1;
    });
  }

  /** Discard the current recording and return to idle (armed). */
  reset(): void {
    runInAction(() => {
      this.capture = IDLE;
      this.recording = EMPTY_RECORDING;
      this.snapshots = new Map();
      this.linked = new Set();
      this.pos = 0;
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
  // Review: the synchronized group + shared cursor
  // -------------------------------------------------------------------------

  /** The synchronized group the engine projects — recording + seeds + linked set. */
  get group(): SyncGroup {
    return {
      recording: this.recording,
      snapshots: this.snapshots,
      linked: this.linked,
    };
  }

  /** The shared recorded instant the cursor currently addresses. */
  get cursorMs(): number {
    return cursorMs(this.pos, groupDuration(this.group));
  }

  /** Toggle one seeded pane in or out of the synchronized group. */
  toggleLinked(paneId: number): void {
    if (this.linked.has(paneId)) this.linked.delete(paneId);
    else this.linked.add(paneId);
  }

  linkAll(): void {
    this.linked = new Set(linkablePanes(this.group));
  }

  linkNone(): void {
    this.linked = new Set();
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  togglePlay(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  play(): void {
    if (groupDuration(this.group) <= 0) return;
    // Restart from the beginning when parked at the end — standard transport UX.
    if (this.pos >= 1) this.pos = 0;
    this.lastTickAt = now();
    this.setPlaying(true);
  }

  pause(): void {
    this.setPlaying(false);
  }

  /** Scrub to an absolute fraction `[0,1]`, clamped. Dragging does not pause. */
  seek(frac: number): void {
    this.pos = Math.max(0, Math.min(1, frac));
  }

  setRate(rate: PlaybackRate): void {
    this.rate = rate;
  }

  /**
   * The single timing authority. While recording it advances the live counter;
   * while playing it advances the ONE shared `pos` by real elapsed time × rate
   * and parks at the end. Every linked pane reads this same `pos`, so they move in
   * lockstep by construction. [LAW:no-ambient-temporal-coupling] one owner for the
   * playhead, one playhead for all panes.
   */
  private tick(): void {
    const t = now();
    const dt = t - this.lastTickAt;
    this.lastTickAt = t;
    if (this.capture.kind === "recording") {
      runInAction(() => {
        this.liveDurationMs = t - this.captureStartedAt;
      });
      return;
    }
    if (!this.playing) return;
    const dur = groupDuration(this.group);
    if (dur <= 0) {
      this.setPlaying(false);
      return;
    }
    runInAction(() => {
      const next = this.pos + (dt * this.rate) / dur;
      if (next >= 1) {
        this.pos = 1;
        this.setPlaying(false);
      } else {
        this.pos = next;
      }
    });
  }
}

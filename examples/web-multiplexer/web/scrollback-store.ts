// examples/web-multiplexer/web/scrollback-store.ts
//
// ScrollbackTimeMachineStore — the IO boundary for the bidirectional time
// machine. It does what the .5 recorder does (capture the all-pane firehose with
// timing, freeze it, drive one scrub clock) and adds the .9 axis: at the instant
// recording begins it takes a `capture-pane -e -p -S - -E -` SEED of every pane —
// each pane's full scrollback PLUS visible screen, re-encoded by tmux as
// SGR-bearing rows. The seed is the pre-record history the browser never attached
// to; the firehose is the forward stream. The pure `scrollback-engine` binds them
// into one scrubbable timeline. This store owns only the clocks and the tmux IO.
//
// [LAW:no-ambient-temporal-coupling] ORDERING IS OWNED, NOT INCIDENTAL: the seed
//   capture must COMPLETE before firehose buffering opens, or a forward byte
//   would be counted twice (once baked into a later seed, once in the stream).
//   `startRecording` awaits every `capture-pane`, THEN flips `phase` to
//   "recording" and stamps `captureStartedAt`; only from that flip does
//   `onFirehoseBytes` buffer. The cost is a sub-frame gap between the capture
//   instant and the first buffered byte — surfaced here, not hidden.
// [LAW:effects-at-boundaries] The firehose subscription, the wall clock, and the
//   playback ticker live here. The seed capture (list-panes + capture-pane) is
//   shared IO lifted to `recording-capture`; the byte math it feeds —
//   `momentBytes` / `bytesUpTo` — is pure and unit-tested.
// [LAW:one-source-of-truth] The frozen `Recording` + the per-pane snapshot map
//   are the two artifacts; everything the view shows is DERIVED from them by the
//   engine, never tracked as parallel state. The verbatim-identical capture
//   pieces shared with the .10 moment diff (`captureSeeds`, `parsePaneList`, the
//   caps, `firstKey`, `now`) are imported from `recording-capture`, not re-stated.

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
import {
  splitFraction,
  type ScrollbackSnapshot,
  type Timeline,
} from "./scrollback-engine.ts";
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

export class ScrollbackTimeMachineStore {
  /** Where the capture stands. [LAW:no-mode-explosion] One union, no flags. */
  capture: CapturePhase<Playback> = IDLE;
  /** The firehose subscription, held while the mode is active. */
  private tap: (() => void) | null = null;

  /** The frozen forward artifact, available in `review`. */
  recording: Recording = EMPTY_RECORDING;
  /** Per-pane seed snapshots captured at record-start; empty until `review`. */
  snapshots: ReadonlyMap<number, ScrollbackSnapshot> = new Map();

  /** Elapsed capture time, ticked live so the UI can show a duration counter. */
  liveDurationMs = 0;

  /** Which recorded pane the time machine renders. */
  selectedPaneId: number | null = null;

  /** Scrub position on the unified `[0,1]` history→time axis. */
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
      this.pos = 0;
      this.liveDurationMs = 0;
    });
    void captureSeeds(this.bridge, "time machine").then(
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
    // The replayable panes are the SEEDED ones; prefer the busiest among them so
    // review opens on the most interesting pane that can actually be scrubbed.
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
        playing: false,
      };
      this.selectedPaneId = selected;
      // Open at the "now" boundary (t=0) when there is history to scrub back
      // into — both directions are then one drag away. A pure-forward recording
      // opens at its end, like the .5 recorder.
      const tl = selected === null ? null : this.timelineFor(selected);
      this.pos = tl === null ? 0 : openingPos(tl);
    });
  }

  /** Discard the current recording and return to idle (armed). */
  reset(): void {
    runInAction(() => {
      this.capture = IDLE;
      this.recording = EMPTY_RECORDING;
      this.snapshots = new Map();
      this.selectedPaneId = null;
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
  // Review / playback
  // -------------------------------------------------------------------------

  /** Build the per-pane timeline the engine renders. Null if the pane has no seed. */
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

  /** The selected pane's timeline, or null if none is renderable. */
  get timeline(): Timeline | null {
    return this.selectedPaneId === null
      ? null
      : this.timelineFor(this.selectedPaneId);
  }

  selectPane(paneId: number): void {
    this.selectedPaneId = paneId;
    this.setPlaying(false);
    const tl = this.timelineFor(paneId);
    this.pos = tl === null ? 0 : openingPos(tl);
  }

  togglePlay(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  play(): void {
    const tl = this.timeline;
    if (tl === null || tl.durationMs <= 0) return;
    // Pressing play restarts forward from the "now" boundary when parked at the
    // end — standard transport UX.
    if (this.pos >= 1) this.pos = splitFraction(tl);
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
   * while playing it advances `pos` through the LIVE region only (history is
   * spatial, not temporal) by real elapsed time × rate, snapping into the live
   * region first if play began from a scrollback position, and parking at the end.
   * [LAW:no-ambient-temporal-coupling] one owner for the playhead.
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
    const tl = this.timeline;
    if (tl === null || tl.durationMs <= 0) {
      this.setPlaying(false);
      return;
    }
    const split = splitFraction(tl);
    const span = 1 - split;
    runInAction(() => {
      // Entering playback from history starts the clock at t=0.
      const from = this.pos < split ? split : this.pos;
      const dPos = span <= 0 ? 0 : ((dt * this.rate) / tl.durationMs) * span;
      const next = from + dPos;
      if (next >= 1) {
        this.pos = 1;
        this.setPlaying(false);
      } else {
        this.pos = next;
      }
    });
  }
}

/**
 * Where to park the scrub head when review opens: the "now" boundary when there
 * is scrollback to walk back into (so both directions are one drag away),
 * otherwise the end of the recording (a pure-forward clip, like the .5 recorder).
 */
function openingPos(tl: Timeline): number {
  const split = splitFraction(tl);
  return split > 0 && split < 1 ? split : 1;
}

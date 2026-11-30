// examples/web-multiplexer/web/scrollback-store.ts
//
// ScrollbackTimeMachineStore — the IO boundary for the bidirectional time
// machine. It does what the .5 recorder does (capture the all-pane firehose with
// timing, freeze it, drive one scrub clock) and adds the .9 axis: at the instant
// recording begins it takes a `capture-pane -e -p -S - -E -` SEED of every pane —
// each pane's full scrollback PLUS visible screen, re-encoded by tmux as
// SGR-bearing rows. The seed is the pre-record history the browser never attached
// to; the firehose is the forward stream. The pure `scrollback-engine` binds them
// into one scrubbable timeline. This store owns only the playback clock.
//
// [LAW:effects-at-boundaries] The capture — seeds, then the forward firehose —
//   is `RecordingCapture`; the playback ticker lives here; the byte math it
//   feeds — `momentBytes` / `bytesUpTo` — is pure and unit-tested.
// [LAW:one-source-of-truth] The frozen `Recording` + the per-pane snapshot map
//   are the two artifacts; everything the view shows is DERIVED from them by the
//   engine, never tracked as parallel state.

import { makeAutoObservable } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import type { Recording } from "./session-recording-engine.ts";
import {
  splitFraction,
  type ScrollbackSnapshot,
  type Timeline,
} from "./scrollback-engine.ts";
import {
  RecordingCapture,
  busiestSeededPane,
  now,
  seededTimeline,
} from "./recording-capture.ts";

/** Playback ticker cadence — ~30fps is smooth for a scrubbing terminal. */
const TICK_INTERVAL_MS = 33;

/** What review holds: the pane on screen, the scrub position on the unified
 *  `[0,1]` history→time axis, and whether the playhead runs. */
interface Playback {
  readonly selectedPaneId: number | null;
  readonly pos: number;
  readonly playing: boolean;
}

/** Available playback speeds. */
export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export class ScrollbackTimeMachineStore {
  readonly capture: RecordingCapture<Playback>;
  rate: PlaybackRate = 1;

  // --- playback clock ---
  private lastTickAt = 0;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(bridge: TmuxBridge) {
    this.capture = new RecordingCapture(bridge, {
      label: "time machine",
      seeds: "scrollback",
      openReview: (frozen) => {
        // Review opens on the busiest pane that can actually be scrubbed.
        const selectedPaneId = busiestSeededPane(frozen);
        const tl =
          selectedPaneId === null
            ? null
            : seededTimeline(frozen, selectedPaneId);
        // Open at the "now" boundary (t=0) when there is history to scrub back
        // into — both directions are then one drag away. A pure-forward
        // recording opens at its end, like the .5 recorder.
        return {
          selectedPaneId,
          pos: tl === null ? 0 : openingPos(tl),
          playing: false,
        };
      },
    });
    makeAutoObservable<this, "lastTickAt" | "ticker">(this, {
      capture: false,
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

  /** True while the mode is active. */
  get active(): boolean {
    return this.capture.active;
  }

  /** The frozen forward artifact; empty outside review. */
  get recording(): Recording {
    return this.capture.recording;
  }

  /** Per-pane seed snapshots captured at record-start; empty outside review. */
  get snapshots(): ReadonlyMap<number, ScrollbackSnapshot> {
    return this.capture.seeds;
  }

  /** Which recorded pane the time machine renders. */
  get selectedPaneId(): number | null {
    return this.capture.review?.selectedPaneId ?? null;
  }

  /** Scrub position on the unified `[0,1]` history→time axis. */
  get pos(): number {
    return this.capture.review?.pos ?? 0;
  }

  /** True while review plays the recording forward. */
  get playing(): boolean {
    return this.capture.review?.playing ?? false;
  }

  /** Hold the firehose. Called on entering the mode. */
  start(): void {
    this.capture.start();
  }

  /** Let the firehose go on leaving the mode: a capture in progress is frozen
   *  for review, and one still seeding is abandoned. */
  stop(): void {
    this.capture.stop();
  }

  // -------------------------------------------------------------------------
  // Review / playback
  // -------------------------------------------------------------------------

  /** The selected pane's timeline, or null if none is renderable. */
  get timeline(): Timeline | null {
    const paneId = this.selectedPaneId;
    return paneId === null ? null : seededTimeline(this.capture, paneId);
  }

  selectPane(paneId: number): void {
    const tl = seededTimeline(this.capture, paneId);
    this.capture.updateReview(() => ({
      selectedPaneId: paneId,
      pos: tl === null ? 0 : openingPos(tl),
      playing: false,
    }));
  }

  togglePlay(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  play(): void {
    const tl = this.timeline;
    if (tl === null || tl.durationMs <= 0) return;
    this.lastTickAt = now();
    // Pressing play restarts forward from the "now" boundary when parked at the
    // end — standard transport UX.
    this.capture.updateReview((r) => ({
      ...r,
      pos: r.pos >= 1 ? splitFraction(tl) : r.pos,
      playing: true,
    }));
  }

  pause(): void {
    this.capture.updateReview((r) => ({ ...r, playing: false }));
  }

  /** Scrub to an absolute fraction `[0,1]`, clamped. Dragging does not pause. */
  seek(frac: number): void {
    const pos = Math.max(0, Math.min(1, frac));
    this.capture.updateReview((r) => ({ ...r, pos }));
  }

  setRate(rate: PlaybackRate): void {
    this.rate = rate;
  }

  /**
   * The single playback timing authority. While playing it advances `pos`
   * through the LIVE region only (history is spatial, not temporal) by real
   * elapsed time × rate, snapping into the live region first if play began
   * from a scrollback position, and parking at the end.
   * [LAW:no-ambient-temporal-coupling] one owner for the playhead.
   */
  private tick(): void {
    const t = now();
    const dt = t - this.lastTickAt;
    this.lastTickAt = t;
    if (!this.playing) return;
    const tl = this.timeline;
    if (tl === null || tl.durationMs <= 0) {
      this.pause();
      return;
    }
    const split = splitFraction(tl);
    const span = 1 - split;
    const dPos = span <= 0 ? 0 : ((dt * this.rate) / tl.durationMs) * span;
    this.capture.updateReview((r) => {
      // Entering playback from history starts the clock at t=0.
      const next = Math.max(r.pos, split) + dPos;
      return next >= 1 ? { ...r, pos: 1, playing: false } : { ...r, pos: next };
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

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
// cursor is recorded time and only recorded time. The capture itself is the
// one every recording demo runs, `RecordingCapture`. [LAW:one-source-of-truth]
//
// [LAW:effects-at-boundaries] The playback ticker lives here. The byte math
//   the view paints — `paintAt`, `forwardDelta`, `syncFrame` — is pure and
//   unit-tested in `sync-engine`.

import { makeAutoObservable } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import type { Recording } from "./session-recording-engine.ts";
import type { ScrollbackSnapshot } from "./scrollback-engine.ts";
import {
  type SyncGroup,
  cursorMs,
  groupDuration,
  linkablePanes,
} from "./sync-engine.ts";
import { RecordingCapture, now } from "./recording-capture.ts";

/** Playback ticker cadence — ~30fps is smooth for a scrubbing terminal. */
const TICK_INTERVAL_MS = 33;

/** What review holds: which seeded panes are linked into lockstep playback,
 *  the one shared scrub position on the `[0,1]` recorded-time axis, and
 *  whether the playhead runs. */
interface Playback {
  readonly linked: ReadonlySet<number>;
  readonly pos: number;
  readonly playing: boolean;
}

const NONE_LINKED: ReadonlySet<number> = new Set();

/** Available playback speeds. */
export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export class SyncScrollStore {
  readonly capture: RecordingCapture<Playback>;
  rate: PlaybackRate = 1;

  // --- playback clock ---
  private lastTickAt = 0;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(bridge: TmuxBridge) {
    this.capture = new RecordingCapture(bridge, {
      label: "sync scrollback",
      seeds: "scrollback",
      openReview: ({ recording, seeds }) => ({
        // Every seeded pane starts linked — you recorded them all, so the
        // synchronized view shows them all; the user can unlink to declutter.
        linked: new Set(
          linkablePanes({ recording, snapshots: seeds, linked: NONE_LINKED }),
        ),
        // Open at the end (the latest moment) so the first drag rewinds every
        // pane together — the synchronized-rewind story is visible at once.
        pos: 1,
        playing: false,
      }),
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

  /** Which seeded panes are linked into lockstep playback. */
  get linked(): ReadonlySet<number> {
    return this.capture.review?.linked ?? NONE_LINKED;
  }

  /** The one shared scrub position on the `[0,1]` recorded-time axis. */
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
    this.capture.updateReview((r) => {
      const linked = new Set(r.linked);
      if (!linked.delete(paneId)) linked.add(paneId);
      return { ...r, linked };
    });
  }

  linkAll(): void {
    const linked = new Set(linkablePanes(this.group));
    this.capture.updateReview((r) => ({ ...r, linked }));
  }

  linkNone(): void {
    this.capture.updateReview((r) => ({ ...r, linked: NONE_LINKED }));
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
    this.lastTickAt = now();
    // Restart from the beginning when parked at the end — standard transport UX.
    this.capture.updateReview((r) => ({
      ...r,
      pos: r.pos >= 1 ? 0 : r.pos,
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
   * The single playback timing authority. While playing it advances the ONE
   * shared `pos` by real elapsed time × rate and parks at the end. Every
   * linked pane reads this same `pos`, so they move in lockstep by
   * construction. [LAW:no-ambient-temporal-coupling] one owner for the
   * playhead, one playhead for all panes.
   */
  private tick(): void {
    const t = now();
    const dt = t - this.lastTickAt;
    this.lastTickAt = t;
    if (!this.playing) return;
    const dur = groupDuration(this.group);
    if (dur <= 0) {
      this.pause();
      return;
    }
    this.capture.updateReview((r) => {
      const next = r.pos + (dt * this.rate) / dur;
      return next >= 1 ? { ...r, pos: 1, playing: false } : { ...r, pos: next };
    });
  }
}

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
// [LAW:effects-at-boundaries] The capture — seeds, then the forward firehose —
//   is `RecordingCapture`, and the diff math (`diffMoments`) is pure.
// [LAW:one-source-of-truth] The frozen `Recording` + the per-pane snapshot map
//   are the artifacts; the `diff` getter DERIVES everything the view shows from
//   them via the engine, never tracked as parallel state.

import { makeAutoObservable } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import type { Recording } from "./session-recording-engine.ts";
import { type ScrollbackSnapshot, type Timeline } from "./scrollback-engine.ts";
import { diffMoments, type MomentDiff } from "./moment-diff-engine.ts";
import {
  RecordingCapture,
  busiestSeededPane,
  seededTimeline,
} from "./recording-capture.ts";

/**
 * What review holds: the pane being diffed, and the two playheads as
 * fractions `[0,1]` of recorded time (A = before, B = after). A diff operates
 * purely on recorded time — both moments share the one seed — so there is no
 * history-scroll region to map, unlike the .9 axis.
 */
interface Playheads {
  readonly selectedPaneId: number | null;
  readonly posA: number;
  readonly posB: number;
}

/** Playheads spanning the whole clip: "what changed from start to end". */
const WHOLE_CLIP = { posA: 0, posB: 1 } as const;

export class MomentDiffStore {
  readonly capture: RecordingCapture<Playheads>;

  constructor(bridge: TmuxBridge) {
    this.capture = new RecordingCapture(bridge, {
      label: "moment diff",
      seeds: "scrollback",
      // Review opens on the busiest pane that can actually be diffed.
      openReview: (frozen) => ({
        selectedPaneId: busiestSeededPane(frozen),
        ...WHOLE_CLIP,
      }),
    });
    makeAutoObservable(this, { capture: false });
  }

  dispose(): void {
    this.stop();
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

  /** Which recorded pane the diff renders. */
  get selectedPaneId(): number | null {
    return this.capture.review?.selectedPaneId ?? null;
  }

  get posA(): number {
    return this.capture.review?.posA ?? WHOLE_CLIP.posA;
  }

  get posB(): number {
    return this.capture.review?.posB ?? WHOLE_CLIP.posB;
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
  // Review
  // -------------------------------------------------------------------------

  /** The selected pane's timeline, or null if none is diffable. */
  get timeline(): Timeline | null {
    const paneId = this.selectedPaneId;
    return paneId === null ? null : seededTimeline(this.capture, paneId);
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
    this.capture.updateReview(() => ({
      selectedPaneId: paneId,
      ...WHOLE_CLIP,
    }));
  }

  /** Scrub playhead A to an absolute fraction `[0,1]`, clamped. */
  seekA(frac: number): void {
    const posA = Math.max(0, Math.min(1, frac));
    this.capture.updateReview((r) => ({ ...r, posA }));
  }

  /** Scrub playhead B to an absolute fraction `[0,1]`, clamped. */
  seekB(frac: number): void {
    const posB = Math.max(0, Math.min(1, frac));
    this.capture.updateReview((r) => ({ ...r, posB }));
  }
}

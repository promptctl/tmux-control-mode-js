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
// [LAW:effects-at-boundaries] The capture — seeds, then the forward firehose —
//   is `RecordingCapture`; the bisect math (reducer, reconstruction, culprit
//   naming) is the pure `bisect-engine`. The store holds the bisect STATE and
//   reconstructs the probe screen; it owns no search logic of its own.
// [LAW:dataflow-not-control-flow] The oracle's verdict is a value the user
//   supplies via `markPresent`/`markAbsent`; the reducer is blind to its source,
//   so this store and the engine's `autoBisect` drive the identical reducer.

import { makeAutoObservable } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import {
  locateOffset,
  paneStreamBytes,
  type Recording,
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
  RecordingCapture,
  busiestSeededPane,
  seededTimeline,
} from "./recording-capture.ts";

type Verdict = "present" | "absent";

/** What review holds: the pane being searched, the search, and every probe
 *  the user has judged, oldest first. */
interface Search {
  readonly selectedPaneId: number | null;
  /**
   * The live binary search over the selected pane's byte stream, or null
   * when the pane recorded no forward bytes (nothing to bisect). The user's
   * verdicts narrow it; the engine reads the culprit off it.
   */
  readonly bisect: BisectState | null;
  readonly steps: readonly {
    readonly offset: number;
    readonly verdict: Verdict;
  }[];
}

/** A fresh search over `paneId`'s whole stream in `rec`. */
function freshSearch(paneId: number | null, rec: Recording): Search {
  const len = paneId === null ? 0 : paneStreamBytes(rec, paneId).length;
  return {
    selectedPaneId: paneId,
    bisect: len <= 0 ? null : startBisect(len),
    steps: [],
  };
}

export class BisectStore {
  readonly capture: RecordingCapture<Search>;

  constructor(bridge: TmuxBridge) {
    this.capture = new RecordingCapture(bridge, {
      label: "bisect",
      seeds: "scrollback",
      // Review opens on the busiest pane that can actually be searched.
      openReview: (frozen) =>
        freshSearch(busiestSeededPane(frozen), frozen.recording),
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

  /** Which recorded pane the bisect searches. */
  get selectedPaneId(): number | null {
    return this.capture.review?.selectedPaneId ?? null;
  }

  /** The search, or null outside review or over an empty stream. */
  get bisect(): BisectState | null {
    return this.capture.review?.bisect ?? null;
  }

  /** Every probe the user has judged, oldest first — the search path. */
  get steps(): Search["steps"] {
    return this.capture.review?.steps ?? [];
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
  // Review — the bisect
  // -------------------------------------------------------------------------

  /** The selected pane's timeline, or null if none is bisectable. */
  get timeline(): Timeline | null {
    const paneId = this.selectedPaneId;
    return paneId === null ? null : seededTimeline(this.capture, paneId);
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
    this.capture.updateReview(() => freshSearch(paneId, this.recording));
  }

  /** Mark the probe screen as showing the bug — narrow the bad ceiling down. */
  markPresent(): void {
    this.applyVerdict("present");
  }

  /** Mark the probe screen as clean — lift the good floor up. */
  markAbsent(): void {
    this.applyVerdict("absent");
  }

  private applyVerdict(verdict: Verdict): void {
    this.capture.updateReview((search) => {
      const state = search.bisect;
      if (state === null || isConverged(state)) return search;
      return {
        ...search,
        bisect: recordVerdict(state, verdict),
        steps: [...search.steps, { offset: probeOffset(state), verdict }],
      };
    });
  }

  /** Restart the search over the same pane from the full bracket. */
  restartBisect(): void {
    this.capture.updateReview((search) =>
      freshSearch(search.selectedPaneId, this.recording),
    );
  }
}

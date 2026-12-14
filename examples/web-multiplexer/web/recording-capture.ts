// examples/web-multiplexer/web/recording-capture.ts
//
// The capture every recording demo runs: the session recorder, the scrollback
// time machine, the moment diff, the bisect and the synchronized scrollback.
// A capture optionally seeds every pane with a `capture-pane -e -p -S - -E -`
// snapshot (its full scrollback PLUS visible screen, re-encoded by tmux as
// SGR-bearing rows), then records the forward firehose until it is stopped,
// hits the byte cap, or the firehose ends under it, and freezes what it
// recorded for review.
//
// [LAW:single-enforcer] `RecordingCapture` is the one capture lifecycle: the
//   phase, abandoning seeds still in flight, the buffer and its byte cap, why
//   a recording ended, the firehose subscription and the seed capture. A store
//   supplies what differs: its label, whether it seeds, and the review state
//   it opens on a frozen capture.
// [LAW:no-ambient-temporal-coupling] The seed capture COMPLETES before the
//   forward buffer opens, so no forward byte is both seeded and streamed.
// [LAW:no-silent-failure] exception: What a pane prints between its own seed
//   and the start of recording, which waits on every pane's seed, is in
//   neither, and the capture does not report it (tmux-audit-a2h.zlw).
// [LAW:effects-at-boundaries] The IO is the bridge the capture is built on and
//   the clock it stamps chunks with; the recording it freezes is built by the
//   pure `session-recording-engine`.

import { makeAutoObservable, observable } from "mobx";
import type { FirehoseStatus, TmuxBridge } from "./bridge.ts";
import {
  EMPTY_RECORDING,
  buildRecording,
  busiestPane,
  type PaneGeometry,
  type Recording,
  type RecordedChunk,
} from "./session-recording-engine.ts";
import {
  parseCaptureReply,
  type ScrollbackSnapshot,
  type Timeline,
} from "./scrollback-engine.ts";
import { Subscription } from "./subscription.ts";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.ts";
import { describeError } from "../shared/describe-error.ts";

/**
 * Soft cap on a single recording's captured forward bytes — a showcase clip is
 * meant to be scrubbed, not an unbounded log. Past this the capture stops
 * itself and says so. [LAW:no-silent-failure]
 */
export const MAX_RECORDING_BYTES = 16 * 1024 * 1024;

/**
 * Cap on how many panes get seeded at record-start. Seeding is an O(panes ×
 * scrollback) burst of `capture-pane` calls; the panes past it are listed as
 * unseeded. [LAW:no-silent-failure]
 */
export const MAX_SEEDED_PANES = 24;

/** How often the elapsed time of a recording in progress is updated. */
const ELAPSED_TICK_MS = 100;

/** One pane as reported by `list-panes -a`: id + the geometry to seed it on. */
interface PaneInfo {
  readonly paneId: number;
  readonly geometry: PaneGeometry;
}

/** Monotonic wall clock for capture + playback timing. */
export function now(): number {
  return performance.now();
}

/** The capture's clock: monotonic time, and the system's timers. */
const MONOTONIC_CLOCK: Clock = { now, after: SYSTEM_CLOCK.after };

/** First key of a map in insertion order, or null when empty. */
function firstKey(m: ReadonlyMap<number, unknown>): number | null {
  for (const k of m.keys()) return k;
  return null;
}

/**
 * Parse `%<id> <cols> <rows>` rows from `list-panes -a -F`.
 * [LAW:parse-dont-validate] A row that is not a pane and its size makes the
 * reply unreadable: skipping it would drop that pane from the capture unseen.
 */
function parsePaneList(lines: readonly string[]): PaneInfo[] {
  return lines.map((line) => {
    const m = /^%?(\d+)\s+(\d+)\s+(\d+)/.exec(line.trim());
    if (m !== null) {
      const geometry = { cols: Number(m[2]), rows: Number(m[3]) };
      if (geometry.cols > 0 && geometry.rows > 0) {
        return { paneId: Number(m[1]), geometry };
      }
    }
    throw new Error(`tmux listed a pane as ${JSON.stringify(line)}`);
  });
}

/** Parse a `#{pane_width};#{pane_height}` reply (e.g. `80;24`). */
function parseGeometry(line: string | undefined): PaneGeometry | null {
  if (line === undefined) return null;
  const m = /^(\d+);(\d+)/.exec(line.trim());
  if (m === null) return null;
  const cols = Number(m[1]);
  const rows = Number(m[2]);
  if (cols <= 0 || rows <= 0) return null;
  return { cols, rows };
}

/**
 * A pane's size, as tmux reports it now. Rejects when tmux refuses the query,
 * or answers with something that is not a size.
 * [LAW:parse-dont-validate] The reply is parsed here, once; an unreadable one
 * is a failure the caller hears, never a missing size it cannot tell apart.
 */
export async function queryPaneGeometry(
  bridge: TmuxBridge,
  paneId: number,
): Promise<PaneGeometry> {
  const reply = await bridge.execute(
    `display-message -p -t %${paneId} '#{pane_width};#{pane_height}'`,
  );
  const geometry = parseGeometry(reply.output[0]);
  if (geometry === null) {
    throw new Error(
      `tmux answered the size query with ${JSON.stringify(reply.output.join("\n"))}`,
    );
  }
  return geometry;
}

/** A pane the capture holds no seed for, and why. */
export interface UnseededPane {
  readonly paneId: number;
  readonly reason: string;
}

/** What one seed pass found. A capture that cannot list the panes has no
 *  seeds to record against. */
export type SeedCapture =
  | {
      readonly kind: "seeded";
      readonly seeds: ReadonlyMap<number, ScrollbackSnapshot>;
      readonly unseeded: readonly UnseededPane[];
    }
  | { readonly kind: "failed"; readonly reason: string };

type Seeded = Extract<SeedCapture, { kind: "seeded" }>;

const NO_SEEDS: Seeded = { kind: "seeded", seeds: new Map(), unseeded: [] };

/**
 * Seed every pane in parallel: `list-panes` to enumerate, then a
 * `capture-pane -e -p -S - -E -` per pane, up to `MAX_SEEDED_PANES`. Never
 * rejects: a pane past the cap or whose capture failed is listed as unseeded,
 * and a `list-panes` that failed, or that answered with a row that is not a
 * pane, fails the pass.
 */
export async function captureSeeds(bridge: TmuxBridge): Promise<SeedCapture> {
  let panes: PaneInfo[];
  try {
    const list = await bridge.execute(
      "list-panes -a -F '#{pane_id} #{pane_width} #{pane_height}'",
    );
    panes = parsePaneList(list.output);
  } catch (err: unknown) {
    return {
      kind: "failed",
      reason: `list-panes failed: ${describeError(err)}`,
    };
  }
  const outcomes = await Promise.all(
    panes.slice(0, MAX_SEEDED_PANES).map(async (p) => {
      try {
        const r = await bridge.execute(
          `capture-pane -e -p -S - -E - -t %${p.paneId}`,
        );
        return {
          kind: "seed",
          seed: parseCaptureReply(r.output, p.geometry, p.paneId),
        } as const;
      } catch (err: unknown) {
        return {
          kind: "unseeded",
          pane: {
            paneId: p.paneId,
            reason: `capture-pane failed: ${describeError(err)}`,
          },
        } as const;
      }
    }),
  );
  const seeds = new Map<number, ScrollbackSnapshot>();
  const unseeded: UnseededPane[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "seed") seeds.set(outcome.seed.paneId, outcome.seed);
    else unseeded.push(outcome.pane);
  }
  for (const p of panes.slice(MAX_SEEDED_PANES)) {
    unseeded.push({
      paneId: p.paneId,
      reason: `past the ${MAX_SEEDED_PANES}-pane seeding cap`,
    });
  }
  return { kind: "seeded", seeds, unseeded };
}

/** Why a recording ended. */
export type CaptureEnd =
  | { readonly kind: "stopped" }
  | { readonly kind: "limit" }
  /** The firehose ended under the recording, so it holds everything up to the
   *  gap and nothing after. */
  | { readonly kind: "feed-ended"; readonly reason: string };

const STOPPED: CaptureEnd = { kind: "stopped" };
const LIMIT: CaptureEnd = { kind: "limit" };

/** A capture frozen for review. */
export interface FrozenCapture {
  readonly recording: Recording;
  readonly seeds: ReadonlyMap<number, ScrollbackSnapshot>;
  readonly unseeded: readonly UnseededPane[];
  readonly ended: CaptureEnd;
}

/** What a frozen capture replays: its forward recording over its seeds. */
type Replayable = Pick<FrozenCapture, "recording" | "seeds">;

/** A seeded pane's timeline, or null for a pane with no seed to start from. */
export function seededTimeline(
  { recording, seeds }: Replayable,
  paneId: number,
): Timeline | null {
  const snapshot = seeds.get(paneId);
  if (snapshot === undefined) return null;
  return { snapshot, recording, paneId, durationMs: recording.durationMs };
}

/** The pane review opens on: the busiest of the seeded panes, which are the
 *  ones review can reconstruct, or the first seeded one. */
export function busiestSeededPane({
  recording,
  seeds,
}: Replayable): number | null {
  const busiest = busiestPane(recording);
  return busiest !== null && seeds.has(busiest) ? busiest : firstKey(seeds);
}

/** One recording's forward bytes as they arrive, and the pane sizes they
 *  replay at. A size that answers after the recording froze lands here, on a
 *  tape nobody reads again. */
interface Tape {
  readonly startedAt: number;
  readonly chunks: RecordedChunk[];
  bytes: number;
  readonly geometry: Map<number, PaneGeometry>;
  /** The panes whose size is known or has been asked for. */
  readonly sized: Set<number>;
}

/**
 * Where a capture stands. [LAW:types-are-the-program] Each fact lives in the
 * one phase where it holds: a tape and its ticking elapsed time only while
 * `recording`, the frozen capture and the store's review state `R` only in
 * `review`, and a capture that could not record says why in `failed`.
 */
export type CapturePhase<R> =
  | { readonly kind: "idle" }
  | { readonly kind: "seeding" }
  | {
      readonly kind: "recording";
      readonly tape: Tape;
      readonly seeds: ReadonlyMap<number, ScrollbackSnapshot>;
      readonly unseeded: readonly UnseededPane[];
      readonly elapsedMs: number;
      readonly stopTicking: () => void;
    }
  | {
      readonly kind: "review";
      readonly frozen: FrozenCapture;
      readonly review: R;
    }
  | { readonly kind: "failed"; readonly reason: string };

const IDLE = { kind: "idle" } as const;

export interface CaptureConfig<R> {
  /** Names the capture in what it logs. */
  readonly label: string;
  /** Whether the capture seeds every pane's scrollback before it records. */
  readonly seeds: "scrollback" | "none";
  /** The store's review state for a capture just frozen. */
  readonly openReview: (frozen: FrozenCapture) => R;
}

/** Why the firehose is not delivering, or null while it is open. */
function feedDown(status: FirehoseStatus): string | null {
  switch (status.kind) {
    case "open":
      return null;
    case "closed":
      return "the firehose closed";
    case "suspended":
      return "the page disconnected";
    case "opening":
      return "it has not opened yet";
    case "reopening":
      return status.reason;
    case "failed":
      return status.reason;
  }
}

export class RecordingCapture<R> {
  phase: CapturePhase<R> = IDLE;

  private feedStatus: FirehoseStatus = { kind: "closed" };
  // [LAW:one-source-of-truth] The firehose's bytes and its status come
  //   through one subscription, so a capture never hears one without the
  //   other.
  private readonly feed = new Subscription(() => {
    const offBytes = this.bridge.onFirehose((paneId, data) =>
      this.take(paneId, data),
    );
    const offStatus = this.bridge.onFirehoseStatus((status) =>
      this.heard(status),
    );
    return () => {
      offStatus();
      offBytes();
    };
  });

  constructor(
    private readonly bridge: TmuxBridge,
    private readonly config: CaptureConfig<R>,
    private readonly clock: Clock = MONOTONIC_CLOCK,
  ) {
    makeAutoObservable<
      this,
      "feedStatus" | "feed" | "bridge" | "config" | "clock"
    >(this, {
      phase: observable.ref,
      feedStatus: false,
      feed: false,
      bridge: false,
      config: false,
      clock: false,
    });
  }

  /** True while the capture holds the firehose. */
  get active(): boolean {
    return this.feed.active;
  }

  /** The capture in review, or null in any other phase. */
  get frozen(): FrozenCapture | null {
    return this.phase.kind === "review" ? this.phase.frozen : null;
  }

  /** The review state, or null outside review. */
  get review(): R | null {
    return this.phase.kind === "review" ? this.phase.review : null;
  }

  /** The frozen recording; empty outside review. */
  get recording(): Recording {
    return this.frozen?.recording ?? EMPTY_RECORDING;
  }

  /** The frozen seeds; empty outside review. */
  get seeds(): ReadonlyMap<number, ScrollbackSnapshot> {
    return this.frozen?.seeds ?? NO_SEEDS.seeds;
  }

  /** Hold the firehose. Called on entering the mode. */
  start(): void {
    this.feed.open();
  }

  /**
   * Let the firehose go. Called on leaving the mode: a recording in progress
   * is frozen for review, and one still seeding is abandoned.
   */
  stop(): void {
    const kind = this.phase.kind;
    if (kind === "recording") this.freeze(STOPPED);
    if (kind === "seeding") this.move(IDLE);
    this.feed.close();
  }

  /**
   * Seed (if this capture seeds), then record. A Record while seeding or
   * recording, or outside the mode, does nothing; a Record while the firehose
   * is not delivering fails at once, since the recording would start inside
   * a gap.
   */
  startRecording(): void {
    const kind = this.phase.kind;
    if (!this.feed.active || kind === "seeding" || kind === "recording") return;
    const down = feedDown(this.feedStatus);
    if (down !== null) {
      this.move({
        kind: "failed",
        reason: `the firehose is not delivering: ${down}`,
      });
      return;
    }
    switch (this.config.seeds) {
      case "none":
        this.record(NO_SEEDS);
        return;
      case "scrollback": {
        const seeding = { kind: "seeding" } as const;
        this.move(seeding);
        void captureSeeds(this.bridge).then((capture) =>
          this.seeded(seeding, capture),
        );
        return;
      }
    }
  }

  /** Freeze the recording in progress for review. */
  stopRecording(): void {
    this.freeze(STOPPED);
  }

  /** Discard the capture and return to idle; seeds in flight are abandoned. */
  reset(): void {
    this.move(IDLE);
  }

  /** Replace the review state; outside review there is none to replace. */
  updateReview(update: (review: R) => R): void {
    const phase = this.phase;
    if (phase.kind !== "review") return;
    this.phase = { ...phase, review: update(phase.review) };
  }

  private seeded(seeding: CapturePhase<R>, capture: SeedCapture): void {
    // Leaving the mode or a reset while seeds were in flight abandoned them.
    if (this.phase !== seeding) return;
    switch (capture.kind) {
      case "seeded":
        this.record(capture);
        return;
      case "failed":
        this.move({ kind: "failed", reason: capture.reason });
        return;
    }
  }

  private record({ seeds, unseeded }: Seeded): void {
    const tape: Tape = {
      startedAt: this.clock.now(),
      chunks: [],
      bytes: 0,
      geometry: new Map([...seeds].map(([id, s]) => [id, s.geometry])),
      sized: new Set(seeds.keys()),
    };
    this.move({
      kind: "recording",
      tape,
      seeds,
      unseeded,
      elapsedMs: 0,
      stopTicking: this.tickElapsed(tape),
    });
  }

  /** Update the elapsed time every `ELAPSED_TICK_MS` until cancelled. */
  private tickElapsed(tape: Tape): () => void {
    const tick = (): void => {
      this.elapsed(this.clock.now() - tape.startedAt);
      cancel = this.clock.after(ELAPSED_TICK_MS, tick);
    };
    let cancel = this.clock.after(ELAPSED_TICK_MS, tick);
    return () => cancel();
  }

  private elapsed(elapsedMs: number): void {
    const phase = this.phase;
    if (phase.kind === "recording") this.phase = { ...phase, elapsedMs };
  }

  private take(paneId: number, data: Uint8Array): void {
    const phase = this.phase;
    if (phase.kind !== "recording") return;
    const tape = phase.tape;
    // Own the bytes immutably — the transport may reuse its backing buffer.
    const bytes = data.slice();
    tape.chunks.push({ paneId, tMs: this.clock.now() - tape.startedAt, bytes });
    tape.bytes += bytes.length;
    if (!tape.sized.has(paneId)) this.learnGeometry(tape, paneId);
    if (tape.bytes >= MAX_RECORDING_BYTES) this.freeze(LIMIT);
  }

  /** Ask once for the size of a pane the seeds did not size. */
  private learnGeometry(tape: Tape, paneId: number): void {
    tape.sized.add(paneId);
    void queryPaneGeometry(this.bridge, paneId).then(
      (geometry) => {
        tape.geometry.set(paneId, geometry);
      },
      (err: unknown) => {
        // [LAW:no-silent-failure] The pane replays at the default size, and
        //   the log says why.
        console.warn(
          `${this.config.label}: the size of %${paneId} is unknown: ${describeError(err)}`,
        );
      },
    );
  }

  private heard(status: FirehoseStatus): void {
    this.feedStatus = status;
    const down = feedDown(status);
    if (down === null) return;
    switch (this.phase.kind) {
      case "recording":
        this.freeze({ kind: "feed-ended", reason: down });
        return;
      case "seeding":
        this.move({
          kind: "failed",
          reason: `the firehose ended while the panes were seeded: ${down}`,
        });
        return;
      case "idle":
      case "review":
      case "failed":
        return;
    }
  }

  private freeze(ended: CaptureEnd): void {
    const phase = this.phase;
    if (phase.kind !== "recording") return;
    const frozen: FrozenCapture = {
      recording: buildRecording(phase.tape.chunks, phase.tape.geometry),
      seeds: phase.seeds,
      unseeded: phase.unseeded,
      ended,
    };
    this.move({
      kind: "review",
      frozen,
      review: this.config.openReview(frozen),
    });
  }

  /**
   * [LAW:single-enforcer] Every phase change comes through here, so a
   * recording's elapsed-time ticker stops whichever way the recording ends.
   */
  private move(next: CapturePhase<R>): void {
    const phase = this.phase;
    if (phase.kind === "recording") phase.stopTicking();
    this.phase = next;
  }
}

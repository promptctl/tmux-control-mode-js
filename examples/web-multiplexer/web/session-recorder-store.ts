// examples/web-multiplexer/web/session-recorder-store.ts
//
// SessionRecorderStore — record/replay. It captures the live firehose of EVERY
// pane (the same all-sessions byte stream the regex and image demos tap) into
// a timestamped log, freezes that log into an immutable `Recording`, and then
// drives a single playback clock that the view turns into a scrubbable
// terminal. The reconstruction math is the pure `session-recording-engine`;
// the capture is `RecordingCapture`; this store owns only the playback.
//
// Why the firehose and not the attached `%output`: `%output` only flows for the
// window a control client is viewing, and is tmux-emulated. The firehose taps
// `pipe-pane` — raw pty bytes from every pane regardless of focus — which is the
// asciinema model: record the bytes the program wrote, replay them into a fresh
// emulator. So recording is view-independent: no `select-window`, no scratch
// pane. (Contrast the escape playground, which DOES render a live pane and must
// hijack the client's view.)
//
// [LAW:no-ambient-temporal-coupling] The single ticker is the sole authority
//   that advances `scrubMs` during playback. The view never runs its own
//   clock — it reacts to `scrubMs`.
// [LAW:one-source-of-truth] The frozen `Recording` is the single artifact;
//   `panes`, `durationMs`, and the activity histogram are DERIVED from it by the
//   engine, never tracked as parallel state.

import { makeAutoObservable } from "mobx";
import type { TmuxBridge } from "./bridge.ts";
import { busiestPane, type Recording } from "./session-recording-engine.ts";
import { RecordingCapture, now } from "./recording-capture.ts";

/** Playback ticker cadence — ~30fps is smooth for a scrubbing terminal. */
const TICK_INTERVAL_MS = 33;

/** What review holds: the pane on screen, the playhead (ms into the
 *  recording), and whether it runs. */
interface Playback {
  readonly selectedPaneId: number | null;
  readonly scrubMs: number;
  readonly playing: boolean;
}

/** Available playback speeds. */
export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export class SessionRecorderStore {
  readonly capture: RecordingCapture<Playback>;
  rate: PlaybackRate = 1;

  // --- playback clock ---
  private lastTickAt = 0;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(bridge: TmuxBridge) {
    this.capture = new RecordingCapture(bridge, {
      label: "recorder",
      seeds: "none",
      // Open on the final frame so the capture is visibly non-empty; the user
      // scrubs back from there or hits play to replay from the start.
      openReview: ({ recording }) => ({
        selectedPaneId: busiestPane(recording),
        scrubMs: recording.durationMs,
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

  /** True while record mode is active. */
  get active(): boolean {
    return this.capture.active;
  }

  /** The frozen artifact; empty outside review. */
  get recording(): Recording {
    return this.capture.recording;
  }

  /** Which recorded pane the replay surface renders. */
  get selectedPaneId(): number | null {
    return this.capture.review?.selectedPaneId ?? null;
  }

  /** Playback position (ms into the recording) — what the terminal reconstructs. */
  get scrubMs(): number {
    return this.capture.review?.scrubMs ?? 0;
  }

  /** True while review plays the recording forward. */
  get playing(): boolean {
    return this.capture.review?.playing ?? false;
  }

  /** Hold the firehose. Called on entering record mode. */
  start(): void {
    this.capture.start();
  }

  /**
   * Let the firehose go on leaving record mode — idle panes shouldn't keep
   * paying the pipe-pane cost. A recording in progress is frozen first so its
   * bytes aren't lost, and a finished one is kept so re-entering the tab still
   * shows it.
   */
  stop(): void {
    this.capture.stop();
  }

  // -------------------------------------------------------------------------
  // Playback
  // -------------------------------------------------------------------------

  selectPane(paneId: number): void {
    this.capture.updateReview((r) => ({ ...r, selectedPaneId: paneId }));
  }

  togglePlay(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  play(): void {
    const durationMs = this.recording.durationMs;
    if (durationMs <= 0) return;
    this.lastTickAt = now();
    // Pressing play at the end restarts from the top — standard transport UX.
    this.capture.updateReview((r) => ({
      ...r,
      scrubMs: r.scrubMs >= durationMs ? 0 : r.scrubMs,
      playing: true,
    }));
  }

  pause(): void {
    this.capture.updateReview((r) => ({ ...r, playing: false }));
  }

  /** Scrub to an absolute position (ms), clamped. Dragging does not pause. */
  seek(ms: number): void {
    const scrubMs = Math.max(0, Math.min(this.recording.durationMs, ms));
    this.capture.updateReview((r) => ({ ...r, scrubMs }));
  }

  setRate(rate: PlaybackRate): void {
    this.rate = rate;
  }

  /**
   * The single playback timing authority. Runs every tick for the store's
   * whole life; while playing it advances `scrubMs` by real elapsed time ×
   * rate and pauses at the end. `lastTickAt` updates every tick so a resume
   * never jumps.
   */
  private tick(): void {
    const t = now();
    const dt = t - this.lastTickAt;
    this.lastTickAt = t;
    if (!this.playing) return;
    const durationMs = this.recording.durationMs;
    this.capture.updateReview((r) => {
      const next = r.scrubMs + dt * this.rate;
      return next >= durationMs
        ? { ...r, scrubMs: durationMs, playing: false }
        : { ...r, scrubMs: next };
    });
  }
}

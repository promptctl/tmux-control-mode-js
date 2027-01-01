// examples/web-multiplexer/web/recording-capture.test.ts
//
// RecordingCapture over the page's real FirehoseFeed, whose taps the test
// drives, and a bridge whose tmux replies the test settles: what a capture
// records, how each way it can end shows in review, and how a capture that
// cannot record says why.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "@promptctl/tmux-control-mode-js/chaos";
import type { CommandResponse } from "@promptctl/tmux-control-mode-js/protocol";
import { OK, fakeBridge } from "./fake-bridge.ts";
import {
  FirehoseFeed,
  type FirehoseTapEvents,
  type TapEnd,
} from "./firehose-feed.ts";
import {
  MAX_RECORDING_BYTES,
  MAX_SEEDED_PANES,
  RecordingCapture,
  queryPaneGeometry,
  type CaptureConfig,
} from "./recording-capture.ts";
import { deferred, tick, type Deferred } from "./test-utils.ts";

const reply = (...output: string[]): CommandResponse => ({ ...OK, output });

/** tmux, as far as a capture asks it anything: each command waits for the
 *  test to answer it. */
interface Tmux {
  readonly asked: {
    readonly command: string;
    readonly answer: Deferred<CommandResponse>;
  }[];
  /** Answer the first unanswered command that contains `commandText`. */
  answer(commandText: string, response: CommandResponse | Error): void;
}

/** Whether the test's firehose transport opens as soon as it is asked, or
 *  when the test says. */
type Opens = "at-once" | "when-told";

function rig(
  seeds: CaptureConfig<unknown>["seeds"] = "scrollback",
  opens: Opens = "at-once",
) {
  const clock = new ManualClock();
  const taps: FirehoseTapEvents[] = [];
  const closes: number[] = [];
  const feed = new FirehoseFeed(
    (events) => {
      const index = taps.push(events) - 1;
      closes[index] = 0;
      if (opens === "at-once") events.opened();
      return { close: () => (closes[index] += 1) };
    },
    clock,
    () => undefined,
    (err) => {
      throw err;
    },
  );
  const asked: Tmux["asked"][number][] = [];
  const answered = new Set<number>();
  const tmux: Tmux = {
    asked,
    answer(commandText, response) {
      const i = asked.findIndex(
        (q, n) => !answered.has(n) && q.command.includes(commandText),
      );
      if (i === -1) throw new Error(`no request contains ${commandText}`);
      answered.add(i);
      if (response instanceof Error) asked[i].answer.reject(response);
      else asked[i].answer.resolve(response);
    },
  };
  const bridge = fakeBridge({
    execute: (command) => {
      const answer = deferred<CommandResponse>();
      asked.push({ command, answer });
      return answer.promise;
    },
    onFirehose: (h) => feed.subscribe(h),
    onFirehoseStatus: (h) => feed.onStatus(h),
  });
  const capture = new RecordingCapture(
    bridge,
    { label: "test", seeds, openReview: () => "review state" },
    clock,
  );
  return { capture, clock, taps, closes, tmux, feed };
}

const lost = (reason: string): TapEnd => ({ kind: "lost", reason });
const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);

async function answerSeedMeasurements(
  tmux: Tmux,
  panes: string[],
  rows: number,
): Promise<void> {
  for (const pane of panes) {
    tmux.answer(`display-message -p -t '${pane}' `, reply(`80\t${rows}\t0\t`));
  }
  await tick();
}

/** Answer the seed pass: list the panes, then measure and capture each one. */
async function seed(tmux: Tmux, panes: string[]): Promise<void> {
  tmux.answer("list-panes", reply(...panes));
  await tick();
  await answerSeedMeasurements(tmux, panes, 24);
  for (const pane of panes) {
    tmux.answer(
      `capture-pane -peqN -S - -t ${pane} `,
      reply("$ seeded", ...Array<string>(23).fill(""), "0\t"),
    );
  }
  await tick();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RecordingCapture", () => {
  it("ends the tape visibly on detach and keeps new output out of review", () => {
    const { capture, feed, taps } = rig("none");
    capture.start();
    capture.startRecording();
    taps[0].bytes(1, bytes(65));
    feed.suspend();
    feed.resume();
    taps[1].bytes(1, bytes(66));
    const phase = capture.phase;
    if (phase.kind !== "review") throw new Error(`in ${phase.kind}`);
    expect(phase.frozen.ended).toEqual({
      kind: "feed-ended",
      reason: "the page disconnected",
    });
    expect(phase.frozen.recording.chunks.map((c) => c.bytes)).toEqual([
      bytes(65),
    ]);
    capture.stop();
  });
  it("records only the bytes after the seeds land, and freezes them for review", async () => {
    const { capture, clock, taps, tmux } = rig();
    capture.start();
    capture.startRecording();

    taps[0].bytes(1, bytes(0x61));
    expect(capture.phase.kind).toBe("seeding");

    await seed(tmux, ["%1"]);
    clock.advance(40);
    taps[0].bytes(1, bytes(0x62));
    capture.stopRecording();

    const phase = capture.phase;
    if (phase.kind !== "review") throw new Error(`in ${phase.kind}`);
    expect(phase.review).toBe("review state");
    expect(phase.frozen.ended).toEqual({ kind: "stopped" });
    expect(phase.frozen.recording.chunks).toEqual([
      { paneId: 1, tMs: 40, bytes: bytes(0x62) },
    ]);
    expect([...phase.frozen.seeds.keys()]).toEqual([1]);
    expect(phase.frozen.recording.panes[0].geometry).toEqual({
      cols: 80,
      rows: 24,
    });
  });

  it("fails, showing why, when tmux will not list the panes", async () => {
    const { capture, tmux } = rig();
    capture.start();
    capture.startRecording();

    tmux.answer("list-panes", new Error("no server running"));
    await tick();

    expect(capture.phase).toEqual({
      kind: "failed",
      reason: "list-panes failed: no server running",
    });
  });

  it("fails, naming the row, when tmux lists a pane it cannot read", async () => {
    const { capture, tmux } = rig();
    capture.start();
    capture.startRecording();

    tmux.answer("list-panes", reply("%1", "%bad"));
    await tick();

    expect(capture.phase).toEqual({
      kind: "failed",
      reason: expect.stringMatching(/list-panes failed: .*%bad/),
    });
  });

  it("lists every pane it holds no seed for: one tmux would not capture, and those past the cap", async () => {
    const { capture, tmux } = rig();
    capture.start();
    capture.startRecording();
    const panes = Array.from(
      { length: MAX_SEEDED_PANES + 1 },
      (_, i) => `%${i}`,
    );

    tmux.answer("list-panes", reply(...panes));
    await tick();
    const requested = panes.slice(0, MAX_SEEDED_PANES);
    await answerSeedMeasurements(tmux, requested, 1);
    tmux.answer("capture-pane -peqN -S - -t %0", new Error("can't find pane"));
    for (const pane of requested.slice(1)) {
      tmux.answer(`capture-pane -peqN -S - -t ${pane} `, reply("$", "0\t"));
    }
    await tick();

    const phase = capture.phase;
    if (phase.kind !== "recording") throw new Error(`in ${phase.kind}`);
    expect(phase.unseeded).toEqual([
      { paneId: 0, reason: "capture-pane failed: can't find pane" },
      {
        paneId: MAX_SEEDED_PANES,
        reason: `past the ${MAX_SEEDED_PANES}-pane seeding cap`,
      },
    ]);
    expect(phase.seeds.size).toBe(MAX_SEEDED_PANES - 1);
  });

  it("freezes a recording the firehose ended under, saying where it ends", async () => {
    const { capture, taps, tmux } = rig();
    capture.start();
    capture.startRecording();
    await seed(tmux, ["%1"]);
    taps[0].bytes(1, bytes(0x61));

    taps[0].ended(lost("socket closed (1011: tmux connection lost)"));

    const phase = capture.phase;
    if (phase.kind !== "review") throw new Error(`in ${phase.kind}`);
    expect(phase.frozen.ended).toEqual({
      kind: "feed-ended",
      reason: "socket closed (1011: tmux connection lost)",
    });
    expect(phase.frozen.recording.chunks).toHaveLength(1);
  });

  it("fails a capture whose firehose ends while the panes are seeded", async () => {
    const { capture, taps, tmux } = rig();
    capture.start();
    capture.startRecording();

    taps[0].ended(lost("down"));
    await seed(tmux, ["%1"]);

    expect(capture.phase).toEqual({
      kind: "failed",
      reason: "the firehose ended while the panes were seeded: down",
    });
  });

  it("fails a Record made while the firehose is down, rather than start inside the gap", () => {
    const { capture, taps } = rig("none");
    capture.start();
    taps[0].ended(lost("down"));

    capture.startRecording();

    expect(capture.phase).toEqual({
      kind: "failed",
      reason: "the firehose is not delivering: down",
    });
  });

  it("fails a Record made before the firehose opens, and records once it has", () => {
    const { capture, taps } = rig("none", "when-told");
    capture.start();

    capture.startRecording();
    expect(capture.phase).toEqual({
      kind: "failed",
      reason: "the firehose is not delivering: it has not opened yet",
    });

    taps[0].opened();
    capture.startRecording();
    expect(capture.phase.kind).toBe("recording");
  });

  it("abandons seeds still in flight when the mode is left", async () => {
    const { capture, closes, tmux } = rig();
    capture.start();
    capture.startRecording();

    capture.stop();
    await seed(tmux, ["%1"]);

    expect(capture.phase).toEqual({ kind: "idle" });
    expect(closes[0]).toBe(1);
  });

  it("freezes a recording in progress when the mode is left, and lets the firehose go", () => {
    const { capture, closes } = rig("none");
    capture.start();
    capture.startRecording();

    capture.stop();

    expect(capture.phase.kind).toBe("review");
    expect(capture.active).toBe(false);
    expect(closes[0]).toBe(1);
  });

  it("stops itself at the byte cap, and says so", () => {
    const { capture, taps } = rig("none");
    capture.start();
    capture.startRecording();

    taps[0].bytes(1, new Uint8Array(MAX_RECORDING_BYTES));

    const phase = capture.phase;
    if (phase.kind !== "review") throw new Error(`in ${phase.kind}`);
    expect(phase.frozen.ended).toEqual({ kind: "limit" });
  });

  it("counts the elapsed time while recording, and stops counting once frozen", () => {
    const { capture, clock } = rig("none");
    capture.start();
    capture.startRecording();

    clock.advance(250);
    const phase = capture.phase;
    if (phase.kind !== "recording") throw new Error(`in ${phase.kind}`);
    expect(phase.elapsedMs).toBe(200);

    capture.stopRecording();
    expect(clock.pending).toBe(0);
  });

  it("asks once for the size of a pane it holds no seed for, and logs a reply that is not a size", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { capture, taps, tmux } = rig("none");
    capture.start();
    capture.startRecording();

    taps[0].bytes(3, bytes(0x61));
    taps[0].bytes(3, bytes(0x62));
    tmux.answer("display-message", reply("no size here"));
    await tick();

    expect(tmux.asked.map((q) => q.command)).toEqual([
      "display-message -p -t %3 '#{pane_width};#{pane_height}'",
    ]);
    expect(warn).toHaveBeenCalledWith(
      'test: the size of %3 is unknown: tmux answered the size query with "no size here"',
    );
  });

  it("does nothing on a Record outside the mode", () => {
    const { capture, tmux } = rig();

    capture.startRecording();

    expect(capture.phase).toEqual({ kind: "idle" });
    expect(tmux.asked).toEqual([]);
  });

  it("replaces the review state only in review", () => {
    const { capture } = rig("none");
    capture.start();

    capture.updateReview(() => "changed");
    expect(capture.review).toBeNull();

    capture.startRecording();
    capture.stopRecording();
    capture.updateReview((r) => `${r}, changed`);
    expect(capture.review).toBe("review state, changed");
  });
});

describe("queryPaneGeometry", () => {
  it("reads tmux's size reply", async () => {
    const bridge = fakeBridge({
      execute: () => Promise.resolve(reply("120;40")),
    });

    await expect(queryPaneGeometry(bridge, 2)).resolves.toEqual({
      cols: 120,
      rows: 40,
    });
  });

  it("rejects a reply that is not a size, naming it", async () => {
    const bridge = fakeBridge({ execute: () => Promise.resolve(reply("0;0")) });

    await expect(queryPaneGeometry(bridge, 2)).rejects.toThrow(
      'tmux answered the size query with "0;0"',
    );
  });
});

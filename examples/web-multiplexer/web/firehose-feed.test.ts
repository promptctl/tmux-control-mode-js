// examples/web-multiplexer/web/firehose-feed.test.ts
//
// FirehoseFeed over taps the test drives: a tap is open exactly while some
// handler is subscribed, one that ends unasked reopens, after a backoff on a
// clock only the test moves, for as long as it is still wanted, and one that
// breaks the protocol stops the feed.

import { describe, expect, it, vi } from "vitest";
import { fakeBridge, OK } from "./fake-bridge.ts";
import { ByteAttributionStore } from "./byte-attribution-store.ts";
import { deferred } from "./test-utils.ts";
import { RegexMatcherStore } from "./regex-matcher-store.ts";
import { ReaderStore } from "./reader-store.ts";
import { ManualClock } from "@promptctl/tmux-control-mode-js/chaos";
import type { FirehoseStatus } from "./bridge.ts";
import {
  FIRST_REOPEN_MS,
  FirehoseFeed,
  MAX_REOPEN_MS,
  type FirehoseTapEvents,
  type OpenFirehose,
  type TapEnd,
} from "./firehose-feed.ts";

interface Tap {
  readonly events: FirehoseTapEvents;
  closes: number;
}

/** What the test's `open` does before it hands back a tap. */
type Opening = (events: FirehoseTapEvents) => void;

function rig(opening: Opening = () => undefined): {
  feed: FirehoseFeed;
  taps: Tap[];
  clock: ManualClock;
  reports: string[];
  thrown: unknown[];
} {
  const taps: Tap[] = [];
  const clock = new ManualClock();
  const reports: string[] = [];
  const thrown: unknown[] = [];
  const open: OpenFirehose = (events) => {
    const tap: Tap = { events, closes: 0 };
    taps.push(tap);
    opening(events);
    return {
      close: () => {
        tap.closes += 1;
      },
    };
  };
  const feed = new FirehoseFeed(
    open,
    clock,
    (message) => reports.push(message),
    (err) => thrown.push(err),
  );
  return { feed, taps, clock, reports, thrown };
}

const BYTE = new Uint8Array([0x61]);

const lost = (reason: string): TapEnd => ({ kind: "lost", reason });

/** The statuses `feed` announces from now on, the current one first. */
function statuses(feed: FirehoseFeed): FirehoseStatus[] {
  const heard: FirehoseStatus[] = [];
  feed.onStatus((status) => heard.push(status));
  return heard;
}

describe("FirehoseFeed", () => {
  it("does not acquire a tap when a listener detaches on opening", () => {
    const { feed, taps } = rig();
    feed.onStatus((s) => {
      if (s.kind === "opening") feed.suspend();
    });
    feed.subscribe(() => undefined);
    expect(taps).toHaveLength(0);
    expect(feed.status.kind).toBe("suspended");
  });

  it("keeps a late pane size with its original capture when the next server reuses the pane ID", async () => {
    vi.useFakeTimers();
    const { feed, taps } = rig();
    const old = deferred<typeof OK>();
    const bridge = fakeBridge({
      onFirehose: (h) => feed.subscribe(h),
      onFirehoseStatus: (h) => feed.onStatus(h),
      execute: vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockResolvedValue({ ...OK, output: ["100;30"] }),
    });
    const view = new ByteAttributionStore(bridge);
    try {
      view.start();
      taps[0].events.bytes(1, BYTE);
      feed.suspend();
      feed.resume();
      taps[1].events.bytes(1, BYTE);
      await vi.advanceTimersByTimeAsync(150);
      old.resolve({ ...OK, output: ["20;5"] });
      await vi.advanceTimersByTimeAsync(150);
      expect(view.paneList).toMatchObject([{ paneId: 1, byteCount: 1 }]);
      expect(view.sizeFor(1)).toEqual({ cols: 100, rows: 30 });
    } finally {
      view.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["detach", "loss", "detach in a reader"])(
    "keeps text on opposite sides of %s separate",
    (gap) => {
      vi.useFakeTimers();
      const { feed, taps, clock } = rig();
      const bridge = fakeBridge({
        onFirehose: (h) => feed.subscribe(h),
        onFirehoseStatus: (h) => feed.onStatus(h),
      });
      const reader = new ReaderStore(bridge);
      const matcher = new RegexMatcherStore(bridge);
      const text = new TextEncoder();
      try {
        const stop = feed.subscribe((_pane, data) => {
          if (gap === "detach in a reader" && data[0] === "R".charCodeAt(0))
            feed.suspend();
        });
        reader.start();
        matcher.setPattern("^ERROR$");
        matcher.start();
        taps[0].events.bytes(1, text.encode("E"));
        vi.advanceTimersByTime(200);
        taps[0].events.bytes(1, text.encode("R"));
        stop();
        if (gap !== "loss") {
          if (gap === "detach") feed.suspend();
          feed.resume();
        } else {
          taps[0].events.ended(lost("disconnected"));
          clock.advance(FIRST_REOPEN_MS);
        }
        taps[1].events.bytes(1, text.encode("ROR\nERROR\n"));
        vi.advanceTimersByTime(200);
        expect(reader.segments).toMatchObject([
          { text: "ROR" },
          { text: "ERROR" },
        ]);
        expect(matcher.matches).toHaveLength(1);
      } finally {
        reader.dispose();
        matcher.dispose();
        vi.useRealTimers();
      }
    },
  );
  it("opens one tap for any number of handlers, and closes it when the last one goes", () => {
    const { feed, taps } = rig();

    const first = feed.subscribe(() => undefined);
    const second = feed.subscribe(() => undefined);
    first();

    expect(taps).toHaveLength(1);
    expect(taps[0].closes).toBe(0);

    second();
    second();

    expect(taps[0].closes).toBe(1);
  });

  it("counts the same function subscribed twice as two subscriptions", () => {
    const { feed, taps } = rig();
    const received: number[] = [];
    const handler = (paneId: number): void => {
      received.push(paneId);
    };

    const first = feed.subscribe(handler);
    feed.subscribe(handler);
    taps[0].events.bytes(1, BYTE);
    first();
    taps[0].events.bytes(2, BYTE);

    expect(received).toEqual([1, 1, 2]);
    expect(taps[0].closes).toBe(0);
  });

  it("delivers each chunk to every handler, and a handler's throw stops none of the rest", () => {
    const { feed, taps, thrown } = rig();
    const received: number[] = [];
    feed.subscribe(() => {
      throw new Error("handler broke");
    });
    feed.subscribe((paneId) => received.push(paneId));

    taps[0].events.bytes(7, BYTE);

    expect(received).toEqual([7]);
    expect(thrown).toEqual([new Error("handler broke")]);
  });

  it("reports an unasked end once, closes that tap, and reopens after the first backoff", () => {
    const { feed, taps, clock, reports } = rig();
    feed.subscribe(() => undefined);

    taps[0].events.ended(lost("socket closed (1011: tmux connection lost)"));
    // The tap reports its own close as an end too; it is the same end.
    taps[0].events.ended(lost("socket closed (1000)"));

    expect(reports).toEqual([
      "firehose ended: socket closed (1011: tmux connection lost); reopening in 0.5s",
    ]);
    expect(taps[0].closes).toBe(1);

    clock.advance(FIRST_REOPEN_MS - 1);
    expect(taps).toHaveLength(1);
    clock.advance(1);
    expect(taps).toHaveLength(2);
  });

  it("doubles the wait for each end with no byte between, and a byte resets it", () => {
    const { feed, taps, clock, reports } = rig();
    feed.subscribe(() => undefined);

    taps[0].events.ended(lost("down"));
    clock.advance(FIRST_REOPEN_MS);
    taps[1].events.ended(lost("down"));
    clock.advance(2 * FIRST_REOPEN_MS);
    taps[2].events.bytes(1, BYTE);
    taps[2].events.ended(lost("down"));

    expect(reports.map((r) => r.split("; ")[1])).toEqual([
      "reopening in 0.5s",
      "reopening in 1s",
      "reopening in 0.5s",
    ]);
  });

  it("never waits longer than the cap", () => {
    const { feed, taps, clock, reports } = rig();
    feed.subscribe(() => undefined);

    for (let i = 0; i < 12; i++) {
      taps[i].events.ended(lost("down"));
      clock.advance(MAX_REOPEN_MS);
    }

    expect(reports.at(-1)).toBe(
      `firehose ended: down; reopening in ${MAX_REOPEN_MS / 1000}s`,
    );
  });

  it("does not reopen once the last handler has gone while it waited", () => {
    const { feed, taps, clock } = rig();
    const dispose = feed.subscribe(() => undefined);

    taps[0].events.ended(lost("down"));
    dispose();
    clock.advance(MAX_REOPEN_MS);

    expect(taps).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });

  it("delivers nothing a closed tap still sends", () => {
    const { feed, taps } = rig();
    const received: number[] = [];
    feed.subscribe((paneId) => received.push(paneId))();
    feed.subscribe((paneId) => received.push(paneId));

    taps[0].events.bytes(1, BYTE);
    taps[1].events.bytes(2, BYTE);

    expect(received).toEqual([2]);
  });

  it("reports a failure that ended nothing, and keeps the tap", () => {
    const { feed, taps, reports } = rig();
    feed.subscribe(() => undefined);

    taps[0].events.failed("stop refused");

    expect(reports).toEqual(["firehose: stop refused"]);
    expect(taps[0].closes).toBe(0);
  });

  it("takes an open that throws as an end: reported, backed off, and opened again", () => {
    let refusals = 2;
    const { feed, taps, clock, reports } = rig(() => {
      if (refusals-- > 0) throw new Error("no socket for you");
    });
    feed.subscribe(() => undefined);

    clock.advance(FIRST_REOPEN_MS);
    clock.advance(2 * FIRST_REOPEN_MS);

    expect(reports).toEqual([
      "firehose ended: opening failed: no socket for you; reopening in 0.5s",
      "firehose ended: opening failed: no socket for you; reopening in 1s",
    ]);
    expect(taps).toHaveLength(3);
    expect(feed.status).toEqual({ kind: "opening" });
  });

  it("takes an end the tap reports while it opens, and closes that tap once it is handed over", () => {
    const { feed, taps, clock, reports } = rig((events) => {
      if (taps.length === 1) events.ended(lost("refused at once"));
    });
    feed.subscribe(() => undefined);

    expect(reports).toEqual([
      "firehose ended: refused at once; reopening in 0.5s",
    ]);
    expect(taps[0].closes).toBe(1);

    clock.advance(FIRST_REOPEN_MS);
    expect(taps).toHaveLength(2);
    expect(taps[1].closes).toBe(0);
  });

  it("says opening until the tap's transport opens, then open, once", () => {
    const { feed, taps } = rig();
    const heard = statuses(feed);
    feed.subscribe(() => undefined);

    expect(feed.status).toEqual({ kind: "opening" });

    taps[0].events.opened();
    taps[0].events.opened();

    expect(heard).toEqual([
      { kind: "closed" },
      { kind: "opening" },
      { kind: "open" },
    ]);
  });

  it("takes a tap's first byte as its transport open", () => {
    const { feed, taps } = rig();
    feed.subscribe(() => undefined);

    taps[0].events.bytes(1, BYTE);

    expect(feed.status).toEqual({ kind: "open" });
  });

  it("takes an open the tap reports while it opens, and still closes that tap on its end", () => {
    const { feed, taps } = rig((events) => events.opened());
    feed.subscribe(() => undefined);

    expect(feed.status).toEqual({ kind: "open" });

    taps[0].events.ended(lost("down"));

    expect(taps[0].closes).toBe(1);
  });

  it("ignores an open from a tap it has let go of", () => {
    const { feed, taps } = rig();
    feed.subscribe(() => undefined)();

    taps[0].events.opened();

    expect(feed.status).toEqual({ kind: "closed" });
  });

  it("delivers bytes the tap sends while it opens", () => {
    const received: number[] = [];
    const { feed } = rig((events) => events.bytes(4, BYTE));

    feed.subscribe((paneId) => received.push(paneId));

    expect(received).toEqual([4]);
  });

  it("stops for good on a protocol error while wanted, and opens afresh once wanted again", () => {
    const { feed, taps, clock, reports } = rig();
    const heard = statuses(feed);
    const dispose = feed.subscribe(() => undefined);

    taps[0].events.ended({
      kind: "protocol-error",
      reason: "frame unreadable",
    });
    feed.subscribe(() => undefined)();
    feed.suspend();
    feed.resume();
    clock.advance(MAX_REOPEN_MS);

    expect(reports).toEqual(["firehose stopped: frame unreadable"]);
    expect(taps).toHaveLength(1);
    expect(taps[0].closes).toBe(1);
    expect(clock.pending).toBe(0);
    expect(heard).toEqual([
      { kind: "closed" },
      { kind: "opening" },
      { kind: "failed", reason: "frame unreadable" },
    ]);

    dispose();
    feed.subscribe(() => undefined);
    expect(taps).toHaveLength(2);
  });

  it("announces each end of a tap, and each reopening, to status handlers", () => {
    const { feed, taps, clock } = rig();
    const heard = statuses(feed);
    const dispose = feed.subscribe(() => undefined);

    taps[0].events.ended(lost("down"));
    clock.advance(FIRST_REOPEN_MS);
    taps[1].events.ended(lost("down again"));
    dispose();

    expect(heard).toEqual([
      { kind: "closed" },
      { kind: "opening" },
      { kind: "reopening", attempt: 1, reason: "down", waitMs: 500 },
      { kind: "opening" },
      { kind: "reopening", attempt: 2, reason: "down again", waitMs: 1000 },
      { kind: "closed" },
    ]);
  });

  it("does not open the firehose for a status handler", () => {
    const { feed, taps } = rig();

    statuses(feed);

    expect(taps).toHaveLength(0);
  });

  it("tells every status handler each move in the order made, even when a handler moves the feed", () => {
    const { feed, taps } = rig();
    const dispose = feed.subscribe(() => undefined);
    // The first handler lets the firehose go as soon as it hears the end; the
    // second still hears the end before the close that followed it.
    feed.onStatus((status) => {
      if (status.kind === "reopening") dispose();
    });
    const heard = statuses(feed);

    taps[0].events.ended(lost("down"));

    expect(heard.map((s) => s.kind)).toEqual([
      "opening",
      "reopening",
      "closed",
    ]);
  });

  it("reports a status handler's throw, and still tells the rest", () => {
    const { feed, taps, thrown } = rig();
    feed.onStatus(() => {
      throw new Error("status handler broke");
    });
    const heard = statuses(feed);

    feed.subscribe(() => undefined);
    taps[0].events.ended(lost("down"));

    expect(heard.map((s) => s.kind)).toEqual([
      "closed",
      "opening",
      "reopening",
    ]);
    expect(thrown).toHaveLength(3);
  });
});

// examples/web-multiplexer/web/firehose-feed.test.ts
//
// FirehoseFeed over taps the test drives: a tap is open exactly while some
// handler is subscribed, and one that ends unasked reopens, after a backoff on
// a clock only the test moves, for as long as it is still wanted.

import { describe, expect, it } from "vitest";
import { ManualClock } from "../../../tests/helpers/manual-clock.ts";
import {
  FIRST_REOPEN_MS,
  FirehoseFeed,
  MAX_REOPEN_MS,
  type FirehoseTapEvents,
} from "./firehose-feed.ts";

interface Tap {
  readonly events: FirehoseTapEvents;
  closes: number;
}

function rig(): {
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
  const feed = new FirehoseFeed(
    (events) => {
      const tap: Tap = { events, closes: 0 };
      taps.push(tap);
      return {
        close: () => {
          tap.closes += 1;
        },
      };
    },
    clock,
    (message) => reports.push(message),
    (err) => thrown.push(err),
  );
  return { feed, taps, clock, reports, thrown };
}

const BYTE = new Uint8Array([0x61]);

describe("FirehoseFeed", () => {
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

    taps[0].events.ended("socket closed (1011: tmux connection lost)");
    // The tap reports its own close as an end too; it is the same end.
    taps[0].events.ended("socket closed (1000)");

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

    taps[0].events.ended("down");
    clock.advance(FIRST_REOPEN_MS);
    taps[1].events.ended("down");
    clock.advance(2 * FIRST_REOPEN_MS);
    taps[2].events.bytes(1, BYTE);
    taps[2].events.ended("down");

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
      taps[i].events.ended("down");
      clock.advance(MAX_REOPEN_MS);
    }

    expect(reports.at(-1)).toBe(
      `firehose ended: down; reopening in ${MAX_REOPEN_MS / 1000}s`,
    );
  });

  it("does not reopen once the last handler has gone while it waited", () => {
    const { feed, taps, clock } = rig();
    const dispose = feed.subscribe(() => undefined);

    taps[0].events.ended("down");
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
});

// tests/unit/electron-page-life.test.ts
//
// The page life Electron main exports for a host's own IPC: whether a message
// came from the page shown now, and hearing that page end, over the fake
// WebContents of the IPC hub.

import { describe, expect, it } from "vitest";
import {
  sentByLivePage,
  watchPageEnd,
} from "../../src/connectors/electron/main.js";
import { createIpcHub, type FakeRenderer } from "./_helpers/ipc-hub.js";

/** A page whose ends `watchPageEnd` counts. */
function watched(): {
  r: FakeRenderer;
  ends: () => number;
  stop: () => void;
} {
  const r = createIpcHub().createRenderer();
  let ends = 0;
  const stop = watchPageEnd(r.event, () => (ends += 1));
  return { r, ends: () => ends, stop };
}

describe("watchPageEnd", () => {
  it.each([
    ["its WebContents is destroyed", (r: FakeRenderer) => r.destroy()],
    ["it reloads in the same frame host", (r: FakeRenderer) => r.navigate()],
    [
      "it navigates to a new frame host",
      (r: FakeRenderer) => r.navigate({ swapFrame: true }),
    ],
    ["its renderer dies", (r: FakeRenderer) => r.crash()],
    [
      "a failed load commits an error page",
      (r: FakeRenderer) => r.failLoad({ commitErrorPage: true }),
    ],
  ])("tells once when %s, and leaves no listener", async (_name, end) => {
    const { r, ends } = watched();

    await end(r);

    expect(ends()).toBe(1);
    expect(r.pageListenerCount()).toBe(0);
  });

  it("does not tell when a failed load commits nothing", () => {
    const { r, ends } = watched();

    r.failLoad({ commitErrorPage: false });

    expect(ends()).toBe(0);
  });

  it("tells nothing of the next page's end", async () => {
    const { r, ends } = watched();

    await r.navigate();
    await r.navigate();

    expect(ends()).toBe(1);
  });

  it("tells nothing once stopped, and leaves no listener", () => {
    const { r, ends, stop } = watched();

    stop();
    r.destroy();

    expect(ends()).toBe(0);
    expect(r.pageListenerCount()).toBe(0);
  });

  it("tells at once of a page that had already ended", async () => {
    const r = createIpcHub().createRenderer();
    const ended = r.event;
    await r.navigate({ swapFrame: true });
    let ends = 0;

    watchPageEnd(ended, () => (ends += 1));

    expect(ends).toBe(1);
    expect(r.pageListenerCount()).toBe(0);
  });
});

describe("sentByLivePage", () => {
  it("is true of the page shown now", () => {
    const r = createIpcHub().createRenderer();

    expect(sentByLivePage(r.event)).toBe(true);
  });

  it.each([
    [
      "navigated to a new frame host",
      (r: FakeRenderer) => r.navigate({ swapFrame: true }),
    ],
    ["lost its renderer", (r: FakeRenderer) => r.crash()],
    ["was destroyed", (r: FakeRenderer) => r.destroy()],
  ])("is false of a page that %s", async (_name, end) => {
    const r = createIpcHub().createRenderer();
    const sent = r.event;

    await end(r);

    expect(sentByLivePage(sent)).toBe(false);
  });

  it("is false of a subframe's message", () => {
    const r = createIpcHub().createRenderer();

    expect(sentByLivePage({ ...r.event, frameId: r.event.frameId + 1 })).toBe(
      false,
    );
  });
});

// tests/unit/electron-page-life.test.ts
//
// The page life Electron main exports for a host's own IPC: the live page a
// message came from, and hearing that page end, over the fake WebContents of
// the IPC hub.

import { describe, expect, it } from "vitest";
import { livePage } from "../../src/connectors/electron/main.js";
import { createIpcHub, type FakeRenderer } from "./_helpers/ipc-hub.js";

/** A page shown now, and the ends its watch has told. */
function watched(): {
  r: FakeRenderer;
  ends: () => number;
  stop: () => void;
} {
  const r = createIpcHub().createRenderer();
  const page = livePage(r.event);
  if (page === undefined) throw new Error("the page shown is not live");
  let ends = 0;
  const stop = page.watchEnd(() => (ends += 1));
  return { r, ends: () => ends, stop };
}

const ENDS: [string, (r: FakeRenderer) => unknown][] = [
  ["its WebContents is destroyed", (r) => r.destroy()],
  ["it reloads in the same frame host", (r) => r.navigate()],
  ["it navigates to a new frame host", (r) => r.navigate({ swapFrame: true })],
  ["its renderer dies", (r) => r.crash()],
  [
    "a failed load commits an error page",
    (r) => r.failLoad({ commitErrorPage: true }),
  ],
];

describe("livePage", () => {
  it("names the page shown now", () => {
    const r = createIpcHub().createRenderer();

    expect(livePage(r.event)?.sender).toBe(r.sender);
  });

  it.each([
    [
      "navigated to a new frame host",
      (r: FakeRenderer) => r.navigate({ swapFrame: true }),
    ],
    ["lost its renderer", (r: FakeRenderer) => r.crash()],
    ["was destroyed", (r: FakeRenderer) => r.destroy()],
  ])("is undefined for a page that %s", async (_name, end) => {
    const r = createIpcHub().createRenderer();
    const sent = r.event;

    await end(r);

    expect(livePage(sent)).toBeUndefined();
  });

  it("is undefined for a subframe's message", () => {
    const r = createIpcHub().createRenderer();

    expect(livePage({ ...r.event, frameId: r.event.frameId + 1 })).toBe(
      undefined,
    );
  });
});

describe("LivePage.watchEnd", () => {
  it.each(ENDS)(
    "tells once when %s, and leaves no listener",
    async (_name, end) => {
      const { r, ends } = watched();

      await end(r);

      expect(ends()).toBe(1);
      expect(r.pageListenerCount()).toBe(0);
    },
  );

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
});

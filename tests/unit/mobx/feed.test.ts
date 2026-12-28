import { ModelTrace } from "../../../src/mobx/trace.js";
import { computed, runInAction } from "mobx";
import { expect, it, vi } from "vitest";
import { Feed } from "../../../src/mobx/feed.js";
import { LISTING } from "../../../src/mobx/feeds.js";

it("drops the entry of an unobserved computed at reconciliation", () => {
  const schedule = vi.fn();
  const feed = new Feed(LISTING, {
    available: true,
    schedule,
    trace: new ModelTrace({ live: true }),
  });
  const listing = computed(() => feed.get(0));
  runInAction(() => listing.get());
  expect(runInAction(() => feed.step())).toEqual([]);
  expect(feed.idle).toBe(true);
  schedule.mockClear();
  // A fresh lookup creates a fresh entry, scheduled for collection.
  feed.get(0);
  expect(schedule).toHaveBeenCalledOnce();
});

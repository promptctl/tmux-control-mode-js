// tests/unit/mobx/observed-entry.test.ts
// The model refuses a MobX it cannot judge observation by —
// tmux-reactive-51u.s60.

import type * as Mobx from "mobx";
import { expect, it, vi } from "vitest";

it("refuses, as it loads, a MobX whose state names no trackingContext", async () => {
  vi.doMock("mobx", async (importOriginal) => {
    const real = await importOriginal<typeof Mobx>();
    const state = { ...real._getGlobalState() };
    Reflect.deleteProperty(state, "trackingContext");
    return { ...real, _getGlobalState: () => state };
  });
  await expect(import("../../../src/mobx/observed-entry.js")).rejects.toThrow(
    "trackingContext",
  );
  vi.doUnmock("mobx");
});

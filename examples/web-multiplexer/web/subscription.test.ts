// examples/web-multiplexer/web/subscription.test.ts
//
// Subscription: one hold on one subscription, opened and closed as often as a
// store likes, with `active` read off the hold.

import { describe, expect, it } from "vitest";
import { Subscription } from "./subscription.ts";

function rig(): {
  sub: Subscription;
  opens: () => number;
  disposals: () => number;
  /** What the hold said of itself while its disposer ran. */
  activeWhileDisposing: boolean[];
} {
  let opens = 0;
  let disposals = 0;
  const activeWhileDisposing: boolean[] = [];
  const sub: Subscription = new Subscription(() => {
    opens += 1;
    return () => {
      disposals += 1;
      activeWhileDisposing.push(sub.active);
    };
  });
  return {
    sub,
    opens: () => opens,
    disposals: () => disposals,
    activeWhileDisposing,
  };
}

describe("Subscription", () => {
  it("subscribes once however often it is opened", () => {
    const { sub, opens } = rig();

    sub.open();
    sub.open();

    expect(opens()).toBe(1);
    expect(sub.active).toBe(true);
  });

  it("disposes once however often it is closed, and reads closed while it does", () => {
    const { sub, disposals, activeWhileDisposing } = rig();
    sub.open();

    sub.close();
    sub.close();

    expect(disposals()).toBe(1);
    expect(activeWhileDisposing).toEqual([false]);
    expect(sub.active).toBe(false);
  });

  it("subscribes afresh when opened again after a close", () => {
    const { sub, opens } = rig();

    sub.open();
    sub.close();
    sub.open();

    expect(opens()).toBe(2);
    expect(sub.active).toBe(true);
  });

  it("does nothing when closed before it was ever opened", () => {
    const { sub, disposals } = rig();

    sub.close();

    expect(disposals()).toBe(0);
  });
});

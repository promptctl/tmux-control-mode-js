// tests/unit/delivery-queue.test.ts
// DeliveryQueue's contract: consumer code runs once the outermost step has
// committed, in commit order; a missing step is loud; a throwing delivery is
// reported and costs nothing else.

import { describe, expect, it, vi } from "vitest";

import { DeliveryQueue } from "../../src/delivery-queue.js";

function collecting() {
  const reported: unknown[] = [];
  return { q: new DeliveryQueue((e) => reported.push(e)), reported };
}

describe("DeliveryQueue", () => {
  it("delivers a step's posts once the step has committed, before it returns", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.step(() => {
      q.post((s: string) => log.push(s), "heard");
      log.push("committed");
    });
    log.push("returned");
    expect(log).toEqual(["committed", "heard", "returned"]);
  });

  it("holds a nested step's posts until the outermost step ends", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.step(() => {
      q.step(() => q.post((s: string) => log.push(s), "inner"));
      log.push("outer committed");
    });
    expect(log).toEqual(["outer committed", "inner"]);
  });

  it("queues a step entered from a delivery behind the posts still waiting", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.step(() => {
      q.post(() => {
        log.push("first");
        q.step(() => {
          q.post((s: string) => log.push(s), "reentered");
          log.push("reentry committed");
        });
      }, undefined);
      q.post((s: string) => log.push(s), "second");
    });
    expect(log).toEqual(["first", "reentry committed", "second", "reentered"]);
  });

  it("refuses a post outside any step", () => {
    const { q } = collecting();
    expect(() => q.post(() => {}, undefined)).toThrow(/outside a step/);
  });

  it("reports a post from a delivery that entered no step", () => {
    const { q, reported } = collecting();
    q.step(() => q.post(() => q.post(() => {}, undefined), undefined));
    expect(reported).toHaveLength(1);
    expect(String(reported[0])).toMatch(/outside a step/);
  });

  it("reports a throwing delivery, delivers the rest, and returns the step's value", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    const boom = new Error("boom");
    const value = q.step(() => {
      q.post(() => {
        throw boom;
      }, undefined);
      q.post((s: string) => log.push(s), "still heard");
      return 42;
    });
    expect(value).toBe(42);
    expect(log).toEqual(["still heard"]);
    expect(reported).toEqual([boom]);
  });

  it("a reporter that throws is raised once the step's deliveries have all run", () => {
    const rethrow = new DeliveryQueue((e) => {
      throw e;
    });
    const log: string[] = [];
    const boom = new Error("boom");
    expect(() =>
      rethrow.step(() => {
        rethrow.post(() => {
          throw boom;
        }, undefined);
        rethrow.post((s: string) => log.push(s), "still heard");
      }),
    ).toThrow(boom);
    expect(log).toEqual(["still heard"]);
    rethrow.step(() => rethrow.post((s: string) => log.push(s), "next"));
    expect(log).toEqual(["still heard", "next"]);
  });

  it("delivers what a throwing transition committed, then propagates its error", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    const broke = new Error("transition broke");
    expect(() =>
      q.step(() => {
        q.post((s: string) => log.push(s), "committed part");
        throw broke;
      }),
    ).toThrow(broke);
    expect(log).toEqual(["committed part"]);
    expect(reported).toEqual([]);
  });

  it("settles a start that throws synchronously as a failed outcome, in a step", async () => {
    const { q } = collecting();
    const down = new Error("down");
    const log: string[] = [];
    const outcome = await q.settle(
      () => {
        throw down;
      },
      (o) => {
        q.post((s: string) => log.push(s), "heard");
        return o;
      },
    );
    expect(outcome).toEqual({ ok: false, error: down });
    expect(log).toEqual(["heard"]);
  });

  it("reports to the host on a microtask by default", () => {
    const queued: (() => void)[] = [];
    vi.stubGlobal("queueMicrotask", (fn: () => void) => queued.push(fn));
    try {
      const q = new DeliveryQueue();
      const boom = new Error("boom");
      q.step(() =>
        q.post(() => {
          throw boom;
        }, undefined),
      );
      expect(queued).toHaveLength(1);
      expect(() => queued[0]?.()).toThrow(boom);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("DeliveryQueue batches", () => {
  // A wrapper that logs where it opens and closes, as `name`.
  const logging =
    (log: string[], name: string) =>
    (run: () => void): void => {
      log.push(`${name} (`);
      run();
      log.push(`) ${name}`);
    };

  it("runs a batch inside every wrapper, the first registered outermost", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrap(logging(log, "a"));
    q.wrap(logging(log, "b"));
    q.batch(() => log.push("run"));
    expect(log).toEqual(["a (", "b (", "run", ") b", ") a"]);
  });

  it("hears every step of one batch inside one call of each wrapper", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrap(logging(log, "a"));
    q.batch(() => {
      q.step(() => q.post((s: string) => log.push(s), "first"));
      q.step(() => q.post((s: string) => log.push(s), "second"));
    });
    // Each step's drain is a batch entered inside the one open: it runs in it.
    expect(log).toEqual(["a (", "first", "second", ") a"]);
  });

  it("delivers a step entered outside any batch in a batch of its own, and wraps none for a step that posted nothing", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrap(logging(log, "a"));
    q.step(() => {});
    expect(log).toEqual([]);
    q.step(() => q.post((s: string) => log.push(s), "heard"));
    expect(log).toEqual(["a (", "heard", ") a"]);
  });

  it("wraps nothing once a wrapper is removed", () => {
    const { q } = collecting();
    const log: string[] = [];
    const unwrap = q.wrap(logging(log, "a"));
    unwrap();
    q.batch(() => log.push("run"));
    expect(log).toEqual(["run"]);
  });

  it("removes one registration of a wrapper registered twice", () => {
    const { q } = collecting();
    const log: string[] = [];
    const wrapper = logging(log, "a");
    q.wrap(wrapper);
    const unwrapSecond = q.wrap(wrapper);
    unwrapSecond();
    unwrapSecond();
    q.batch(() => log.push("run"));
    expect(log).toEqual(["a (", "run", ") a"]);
  });

  it("runs a batch once, without a wrapper that returns without running it, and reports the wrapper", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    q.wrap(() => {});
    q.wrap(logging(log, "b"));
    q.batch(() => log.push("run"));
    expect(log).toEqual(["run"]);
    expect(reported).toEqual([
      expect.objectContaining({
        message: "a batch wrapper returned without running its batch",
      }),
    ]);
  });

  it("runs a batch once, without a wrapper that throws before running it, and reports what it threw", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    const boom = new Error("boom");
    q.wrap(() => {
      throw boom;
    });
    q.batch(() => log.push("run"));
    expect(log).toEqual(["run"]);
    expect(reported).toEqual([boom]);
  });

  it("runs a batch once when its wrapper runs it again, or after returning, and reports each extra run", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    let later: (() => void) | undefined;
    q.wrap((run) => {
      run();
      run();
      later = run;
    });
    q.batch(() => log.push("run"));
    later?.();
    expect(log).toEqual(["run"]);
    expect(reported).toHaveLength(2);
  });

  it("raises what the batch itself throws to its caller, through its wrappers", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    const boom = new Error("boom");
    q.wrap(logging(log, "a"));
    expect(() =>
      q.batch(() => {
        throw boom;
      }),
    ).toThrow(boom);
    expect(log).toEqual(["a ("]);
    expect(reported).toEqual([]);
  });
});

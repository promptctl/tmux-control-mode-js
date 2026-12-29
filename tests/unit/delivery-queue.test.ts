// tests/unit/delivery-queue.test.ts
// DeliveryQueue's contract: consumer code runs once the outermost step has
// committed, in commit order; a missing step is loud; a throwing delivery is
// reported and costs nothing else.

import { describe, expect, it } from "vitest";

import { DeliveryQueue } from "../../src/delivery-queue.js";
import { captureHostErrors } from "./_helpers/host-errors.js";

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

  it("preserves transition results through independent wrapper, delivery and reporter faults", () => {
    const transitionFault = new Error("transition");
    const wrapperFault = new Error("wrapper");
    const deliveryFault = new Error("first delivery");
    const laterFault = new Error("later delivery");
    const reporting = new Map<unknown, Error>([
      [wrapperFault, new Error("reporting wrapper")],
      [deliveryFault, new Error("reporting first delivery")],
      [laterFault, new Error("reporting later delivery")],
    ]);
    const reported: unknown[] = [];
    const q = new DeliveryQueue((error) => {
      reported.push(error);
      throw reporting.get(error);
    });
    const log: string[] = [];
    const stopWrapper = q.wrapBatches(() => {
      throw wrapperFault;
    });

    const hostErrors = captureHostErrors(() => {
      let thrown: unknown;
      try {
        q.step(() => {
          q.post(() => {
            throw deliveryFault;
          }, undefined);
          q.post((value: string) => log.push(value), "first step");
          throw transitionFault;
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(transitionFault);
      stopWrapper();
      const answer = q.step(() => {
        q.post(() => {
          throw laterFault;
        }, undefined);
        q.post((value: string) => log.push(value), "second step");
        return 42;
      });
      expect(answer).toBe(42);
    });

    expect(log).toEqual(["first step", "second step"]);
    expect(reported).toHaveLength(3);
    expect(hostErrors).toHaveLength(3);
    [wrapperFault, deliveryFault, laterFault].forEach((fault, index) => {
      expect(reported[index]).toBe(fault);
      expect(hostErrors[index]).toBe(reporting.get(fault));
    });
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
    const q = new DeliveryQueue();
    const boom = new Error("boom");
    const errors = captureHostErrors(() => {
      q.step(() =>
        q.post(() => {
          throw boom;
        }, undefined),
      );
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(boom);
  });
});

describe("DeliveryQueue batches", () => {
  // A wrapper that logs entering and leaving its batch.
  const logging =
    (log: string[], name: string) =>
    (run: () => void): void => {
      log.push(`${name} in`);
      run();
      log.push(`${name} out`);
    };

  it("runs a batch inside every wrapper, the first registered outermost", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrapBatches(logging(log, "first"));
    q.wrapBatches(logging(log, "second"));
    q.batch(() => log.push("batch"));
    expect(log).toEqual([
      "first in",
      "second in",
      "batch",
      "second out",
      "first out",
    ]);
  });

  it("runs a batch entered inside one as part of it, and a step's drain there too", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrapBatches(logging(log, "wrap"));
    q.batch(() => {
      q.batch(() => log.push("inner"));
      q.step(() => q.post((s: string) => log.push(s), "delivered"));
    });
    expect(log).toEqual(["wrap in", "inner", "delivered", "wrap out"]);
  });

  it("drains a step entered outside a batch in a batch of its own, and an empty one in none", () => {
    const { q } = collecting();
    const log: string[] = [];
    q.wrapBatches(logging(log, "wrap"));
    q.step(() => {});
    expect(log).toEqual([]);
    q.step(() => q.post((s: string) => log.push(s), "delivered"));
    expect(log).toEqual(["wrap in", "delivered", "wrap out"]);
  });

  it("removes only its own registration, however often its removal is called", () => {
    const { q } = collecting();
    const log: string[] = [];
    const wrapper = logging(log, "same");
    const remove = q.wrapBatches(wrapper);
    q.wrapBatches(wrapper);
    remove();
    remove();
    q.batch(() => log.push("batch"));
    expect(log).toEqual(["same in", "batch", "same out"]);
  });

  it("reports a wrapper that throws, and still runs its batch once", () => {
    const { q, reported } = collecting();
    const down = new Error("down");
    const runs: string[] = [];
    q.wrapBatches(() => {
      throw down;
    });
    q.batch(() => runs.push("batch"));
    expect(runs).toEqual(["batch"]);
    expect(reported).toEqual([down]);
  });

  it("reports a wrapper that skips its batch, and runs it once the wrapper returns", () => {
    const { q, reported } = collecting();
    const log: string[] = [];
    q.wrapBatches(() => log.push("wrapper"));
    q.batch(() => log.push("batch"));
    expect(log).toEqual(["wrapper", "batch"]);
    expect(reported).toEqual([
      new Error("a batch wrapper did not run its batch"),
    ]);
  });

  it("does not replay a skipped batch when the wrapper calls back later", () => {
    const { q, reported } = collecting();
    const saved: (() => void)[] = [];
    const runs: string[] = [];
    q.wrapBatches((run) => saved.push(run));
    q.batch(() => runs.push("once"));
    saved[0]();
    expect(runs).toEqual(["once"]);
    expect(reported).toHaveLength(2);
  });

  it("reports a wrapper that runs its batch twice, and runs it once", () => {
    const { q, reported } = collecting();
    const runs: string[] = [];
    q.wrapBatches((run) => {
      run();
      run();
    });
    q.batch(() => runs.push("batch"));
    expect(runs).toEqual(["batch"]);
    expect(reported).toEqual([
      new Error("a batch wrapper ran its batch twice"),
    ]);
  });

  it("propagates what the batch throws once its wrappers have returned", () => {
    const { q } = collecting();
    const log: string[] = [];
    const down = new Error("down");
    q.wrapBatches(logging(log, "wrap"));
    expect(() =>
      q.batch(() => {
        throw down;
      }),
    ).toThrow(down);
    expect(log).toEqual(["wrap in", "wrap out"]);
    q.batch(() => log.push("next"));
    expect(log.slice(2)).toEqual(["wrap in", "next", "wrap out"]);
  });
});

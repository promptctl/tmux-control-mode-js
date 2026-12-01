// tests/unit/mobx/stream-order.test.ts
// The model's one apply path: what it hears is applied in the order heard,
// and a group of its lines' answers is applied together.

import { observable, reaction } from "mobx";
import { describe, expect, it } from "vitest";

import { StreamOrder } from "../../../src/mobx/stream-order.js";

describe("StreamOrder", () => {
  it("applies what it hears at once, in the order heard, and leaves what an apply hears until that apply is done", () => {
    const order = new StreamOrder();
    const log: string[] = [];
    order.hear(() => {
      log.push("a");
      order.hear(() => log.push("c"));
      log.push("b");
    });
    order.hear(() => log.push("d"));
    expect(log).toEqual(["a", "b", "c", "d"]);
  });

  it("holds what it hears from a group's first answer to its last, then applies it all in the order heard", () => {
    const order = new StreamOrder();
    const log: string[] = [];
    const answer = order.group(3);
    order.hear(() => log.push("before"));
    answer(() => log.push("answer 1"));
    order.hear(() => log.push("between 1"));
    answer(() => log.push("answer 2"));
    order.hear(() => log.push("between 2"));
    expect(log).toEqual(["before"]);

    answer(() => log.push("answer 3"));
    order.hear(() => log.push("after"));
    expect(log).toEqual([
      "before",
      "answer 1",
      "between 1",
      "answer 2",
      "between 2",
      "answer 3",
      "after",
    ]);
  });

  it("holds nothing for a group of one line", () => {
    const order = new StreamOrder();
    const log: string[] = [];
    order.group(1)(() => log.push("answer"));
    order.hear(() => log.push("after"));
    expect(log).toEqual(["answer", "after"]);
  });

  it("applies what a group holds in one action, so a reaction over the group runs once", () => {
    const order = new StreamOrder();
    const first = observable.box(0);
    const second = observable.box(0);
    const seen: (readonly [number, number])[] = [];
    const stop = reaction(
      () => [first.get(), second.get()] as const,
      (values) => seen.push(values),
    );
    const answer = order.group(2);
    answer(() => first.set(1));
    answer(() => second.set(1));
    order.hear(() => {
      first.set(2);
      second.set(2);
    });
    stop();
    expect(seen).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it("applies everything heard after one that throws, then raises what it threw", () => {
    const order = new StreamOrder();
    const log: string[] = [];
    const boom = new Error("boom");
    expect(() =>
      order.hear(() => {
        order.hear(() => log.push("after"));
        throw boom;
      }),
    ).toThrow(boom);
    expect(log).toEqual(["after"]);
  });

  it("raises every error of the applies one hearing ran, in order", () => {
    const order = new StreamOrder();
    const first = new Error("first");
    const second = new Error("second");
    const answer = order.group(2);
    answer(() => {
      throw first;
    });
    let raised: unknown;
    try {
      answer(() => {
        throw second;
      });
    } catch (error) {
      raised = error;
    }
    expect(raised).toBeInstanceOf(AggregateError);
    expect((raised as AggregateError).errors).toEqual([first, second]);
  });
});

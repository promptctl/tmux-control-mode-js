// tests/unit/client-size.test.ts
// ClientSizeClaims: tmux holds the latest live claim's size, and a claim
// released takes only its own sizes with it. The encoders are the oracle for
// each command, so these assert which sizes were sent, not their spelling.

import { describe, expect, it } from "vitest";
import { deferred } from "../helpers/deferred.js";

import { ClientSizeClaims } from "../../src/client-size.js";
import { TmuxInvalidCommandError } from "../../src/errors.js";
import {
  refreshClientClearFlags,
  refreshClientClearWindowSize,
  refreshClientSetFlags,
  refreshClientSize,
  refreshClientWindowSize,
} from "../../src/protocol/encoder.js";
import type { CommandResponse } from "../../src/protocol/types.js";

const ok: CommandResponse = {
  commandNumber: 0,
  timestamp: 0,
  output: [],
  success: true,
};

function setup({
  ignoreSize = false,
  answer = () => Promise.resolve(ok),
}: {
  ignoreSize?: boolean;
  answer?: (command: string) => Promise<CommandResponse>;
} = {}) {
  const sent: string[] = [];
  const claims = new ClientSizeClaims((command) => {
    sent.push(command);
    return answer(command);
  }, ignoreSize);
  return { claims, take: () => sent.splice(0) };
}

const INTO_SIZING = refreshClientClearFlags(["ignore-size"]);
const OUT_OF_SIZING = refreshClientSetFlags(["ignore-size"]);

describe("ClientSizeClaims", () => {
  it("the first declaration puts the client into window sizing", async () => {
    const { claims, take } = setup();
    await expect(claims.claim().setSize(100, 30)).resolves.toBe(ok);
    expect(take()).toEqual([INTO_SIZING, refreshClientSize(100, 30)]);
  });

  it("releasing the latest claim sends the next latest claim's sizes", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    const b = claims.claim();
    await b.setSize(120, 40);
    await b.setWindowSize(3, 120, 40);
    await a.setSize(100, 30);
    await a.setWindowSize(3, 100, 30);
    take();
    await a.release();
    expect(take()).toEqual([
      refreshClientSize(120, 40),
      refreshClientWindowSize(3, 120, 40),
    ]);
  });

  it("releasing an earlier claim sends nothing: tmux holds the latest", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setWindowSize(3, 100, 30);
    await claims.claim().setWindowSize(3, 120, 40);
    take();
    await expect(a.release()).resolves.toBeNull();
    await expect(a.release()).resolves.toBeNull();
    expect(take()).toEqual([]);
  });

  // tmux recomputes window sizes on a size command, never on a flag change.
  it("releasing the last claim takes the client out of sizing, then sends sizes so tmux applies it", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setSize(100, 30);
    await a.setWindowSize(3, 100, 30);
    await a.setWindowSize(5, 90, 20);
    take();
    await a.release();
    expect(take()).toEqual([
      OUT_OF_SIZING,
      refreshClientClearWindowSize(3),
      refreshClientClearWindowSize(5),
      refreshClientSize(100, 30),
    ]);
  });

  it("releasing a last claim that set only the overall size sends it again after the flag", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setSize(100, 30);
    take();
    await a.release();
    expect(take()).toEqual([OUT_OF_SIZING, refreshClientSize(100, 30)]);
  });

  it("a clear leaves the window at another claim's size", async () => {
    const { claims, take } = setup();
    await claims.claim().setWindowSize(3, 100, 30);
    const b = claims.claim();
    await b.setWindowSize(3, 120, 40);
    take();
    await b.clearWindowSize(3);
    expect(take()).toEqual([refreshClientWindowSize(3, 100, 30)]);
  });

  it("an overall size keeps the client in sizing after its windows clear", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setSize(100, 30);
    await a.setWindowSize(3, 100, 30);
    take();
    await a.clearWindowSize(3);
    expect(take()).toEqual([refreshClientClearWindowSize(3)]);
  });

  it("declaring what the claims already ask of tmux sends nothing", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setWindowSize(3, 100, 30);
    take();
    await expect(a.setWindowSize(3, 100, 30)).resolves.toBeNull();
    await expect(a.clearWindowSize(5)).resolves.toBeNull();
    expect(take()).toEqual([]);
  });

  it.each([
    [0, 30],
    [100, 0],
    [10001, 30],
    [100, 10001],
    [100.5, 30],
  ])(
    "a size tmux would refuse (%s x %s) rejects, sends nothing, and leaves the claim's earlier size",
    async (width, height) => {
      const { claims, take } = setup();
      const a = claims.claim();
      await a.setSize(100, 30);
      await a.setWindowSize(3, 100, 30);
      take();
      await expect(a.setSize(width, height)).rejects.toThrow(
        TmuxInvalidCommandError,
      );
      await expect(a.setWindowSize(3, width, height)).rejects.toThrow(
        TmuxInvalidCommandError,
      );
      expect(take()).toEqual([]);
      // The claim still holds 100x30, so a newer claim's release sends it.
      const b = claims.claim();
      await b.setWindowSize(3, 120, 40);
      take();
      await b.release();
      expect(take()).toEqual([refreshClientWindowSize(3, 100, 30)]);
    },
  );

  it.each([-1, 1.5, Number.NaN, 0x100000000])(
    "a window id tmux would refuse (%s) rejects and sends nothing",
    async (windowId) => {
      const { claims, take } = setup();
      const claim = claims.claim();
      await expect(claim.setWindowSize(windowId, 100, 30)).rejects.toThrow(
        TmuxInvalidCommandError,
      );
      await expect(claim.setTerminalSize(windowId, 100, 30)).rejects.toThrow(
        TmuxInvalidCommandError,
      );
      await expect(claim.clearWindowSize(windowId)).rejects.toThrow(
        TmuxInvalidCommandError,
      );
      expect(take()).toEqual([]);
    },
  );

  it("a released claim refuses to declare, and sends nothing", async () => {
    const { claims, take } = setup();
    const a = claims.claim();
    await a.setWindowSize(3, 100, 30);
    await a.release();
    take();
    await expect(a.setWindowSize(3, 100, 30)).rejects.toThrow(
      "the size claim was released",
    );
    await expect(a.setSize(100, 30)).rejects.toThrow(
      "the size claim was released",
    );
    expect(take()).toEqual([]);
  });

  it("a client spawned with ignore-size never leaves it", async () => {
    const { claims, take } = setup({ ignoreSize: true });
    const a = claims.claim();
    await a.setSize(100, 30);
    await a.setWindowSize(3, 100, 30);
    await a.release();
    await claims.claim().setSize(90, 20);
    expect(take()).toEqual([
      refreshClientSize(100, 30),
      refreshClientWindowSize(3, 100, 30),
      refreshClientClearWindowSize(3),
      refreshClientSize(90, 20),
    ]);
  });
});

describe("ClientSizeClaims refusals", () => {
  it("sends an identical declaration again after tmux refused it", async () => {
    const refusal = new Error("could not resize");
    const size = refreshClientSize(100, 30);
    let rejected = false;
    const { claims, take } = setup({
      answer: (command) => {
        if (command === size && !rejected) {
          rejected = true;
          return Promise.reject(refusal);
        }
        return Promise.resolve(ok);
      },
    });
    const claim = claims.claim();

    await expect(claim.setSize(100, 30)).rejects.toBe(refusal);
    expect(take()).toContain(size);

    await claim.setSize(100, 30);
    expect(take()).toContain(size);
    await claim.setSize(100, 30);
    expect(take()).toEqual([]);
  });

  it("a refused clear preserves a live declaration and can be retried", async () => {
    const refusal = new Error("could not clear");
    const clear = refreshClientClearWindowSize(3);
    let refused = true;
    const { claims, take } = setup({
      answer: (command) =>
        refused && command === clear
          ? Promise.reject(refusal)
          : Promise.resolve(ok),
    });
    const claim = claims.claim();
    await claim.setTerminalSize(3, 100, 30);
    take();

    await expect(claim.clearWindowSize(3)).rejects.toBe(refusal);
    expect(take()).toEqual([clear]);

    await claim.setWindowSize(3, 100, 30);
    expect(take()).toEqual([]);
    refused = false;
    await claim.clearWindowSize(3);
    expect(take()).toEqual([clear]);
  });

  it("restores the prior overall size after accepting only half of a new terminal declaration", async () => {
    const entered = deferred<undefined>();
    const verdict = deferred<CommandResponse>();
    const oldOverall = refreshClientSize(120, 40);
    const newOverall = refreshClientSize(80, 24);
    const newWindow = refreshClientWindowSize(3, 80, 24);
    const refusal = new Error("could not set the window size");
    const { claims, take } = setup({
      answer: (command) => {
        if (command !== newWindow) return Promise.resolve(ok);
        entered.resolve(undefined);
        return verdict.promise;
      },
    });
    await claims.claim().setTerminalSize(3, 120, 40);
    take();
    const newcomer = claims.claim();

    const declared = newcomer.setTerminalSize(3, 80, 24);
    await entered.promise;
    expect(take()).toEqual([newOverall, newWindow]);
    verdict.reject(refusal);
    await expect(declared).rejects.toBe(refusal);
    expect(take()).toEqual([oldOverall]);
    await newcomer.release();
    expect(take()).toEqual([]);
  });

  it("retries the outstanding recomputation after tmux accepted ignore-size", async () => {
    const refusal = new Error("could not recompute");
    const size = refreshClientSize(80, 24);
    let refused = false;
    const { claims, take } = setup({
      answer: (command) =>
        refused && command === size
          ? Promise.reject(refusal)
          : Promise.resolve(ok),
    });
    const claim = claims.claim();
    await claim.setTerminalSize(3, 80, 24);
    take();
    refused = true;

    await expect(claim.release()).rejects.toBe(refusal);
    expect(take()).toEqual([
      OUT_OF_SIZING,
      refreshClientClearWindowSize(3),
      size,
    ]);

    await expect(claim.setSize(80, 24)).rejects.toThrow("was released");
    refused = false;
    await claim.release();
    expect(take()).toEqual([size]);
  });

  it("withdraws a pending declaration and restores the surviving owner's size", async () => {
    const entered = deferred<undefined>();
    const verdict = deferred<CommandResponse>();
    const pendingOverall = refreshClientSize(90, 28);
    const retainedOverall = refreshClientSize(120, 40);
    const { claims, take } = setup({
      answer: (command) => {
        if (command !== pendingOverall) return Promise.resolve(ok);
        entered.resolve(undefined);
        return verdict.promise;
      },
    });
    await claims.claim().setTerminalSize(3, 120, 40);
    take();
    const departing = claims.claim();

    const declared = departing.setTerminalSize(3, 90, 28);
    const refused = expect(declared).rejects.toThrow("was released");
    await entered.promise;
    const released = departing.release();
    verdict.resolve(ok);

    await refused;
    await released;
    expect(take()).toEqual([pendingOverall, retainedOverall]);
  });
});

it("a refused departure cannot fail a different window's pending or later resize", async () => {
  const entered = deferred<undefined>();
  const verdict = deferred<CommandResponse>();
  const resize = refreshClientWindowSize(1, 90, 30);
  const clear = refreshClientClearWindowSize(2);
  const refusal = new Error("cannot clear @2");
  let allowClear = false;
  const { claims, take } = setup({
    answer: (command) => {
      if (command === resize) {
        entered.resolve(undefined);
        return verdict.promise;
      }
      if (!allowClear && command === clear) return Promise.reject(refusal);
      return Promise.resolve(ok);
    },
  });
  const surviving = claims.claim();
  const departing = claims.claim();
  await surviving.setWindowSize(1, 120, 30);
  await departing.setWindowSize(2, 120, 30);
  take();

  const resized = surviving.setWindowSize(1, 90, 30);
  await entered.promise;
  const refused = expect(departing.release()).rejects.toBe(refusal);
  verdict.resolve(ok);
  await expect(resized).resolves.toBe(ok);
  await refused;
  expect(take()).toEqual([resize, clear]);

  await surviving.setWindowSize(1, 80, 30);
  expect(take()).toEqual([refreshClientWindowSize(1, 80, 30)]);
  allowClear = true;
  await departing.release();
  expect(take()).toEqual([clear]);
});

it.each(["earlier", "latest"] as const)(
  "sets ignore-size before clearing a shared window when releasing the %s claim first",
  async (first) => {
    const { claims, take } = setup();
    const earlier = claims.claim();
    const latest = claims.claim();
    await earlier.setWindowSize(3, 120, 30);
    await latest.setWindowSize(3, 90, 30);
    take();

    const ordered = first === "earlier" ? [earlier, latest] : [latest, earlier];
    await Promise.all(ordered.map((claim) => claim.release()));

    expect(take()).toEqual([OUT_OF_SIZING, refreshClientClearWindowSize(3)]);
  },
);

it("omits all departing windows from client sizing before the first clear and lets each retry its own refusal", async () => {
  const clear = refreshClientClearWindowSize(3);
  const refusal = new Error("cannot clear @3");
  let allowed = false;
  const { claims, take } = setup({
    answer: (command) =>
      !allowed && command === clear
        ? Promise.reject(refusal)
        : Promise.resolve(ok),
  });
  const first = claims.claim();
  const second = claims.claim();
  await first.setWindowSize(3, 120, 30);
  await second.setWindowSize(4, 90, 30);
  take();

  const refused = expect(first.release()).rejects.toBe(refusal);
  await second.release();
  await refused;
  expect(take()).toEqual([
    OUT_OF_SIZING,
    clear,
    refreshClientClearWindowSize(4),
  ]);

  allowed = true;
  await first.release();
  expect(take()).toEqual([clear]);
});

// tests/unit/subscription-ledger.test.ts
// Isolation tests for SubscriptionLedger. The whole point of the GM4 split is
// that this ledger is a composable unit: it needs only a `{ execute }` runner,
// not a whole transport. These tests construct it standalone with a minimal
// fake and pin its ONE invariant — first-owner subscribes, last-owner
// unsubscribes — plus the inflight-promise race handling.

import { describe, it, expect } from "vitest";

import {
  SubscriptionLedger,
  type SubscriptionLedgerDeps,
} from "../../src/connectors/subscription-ledger.js";
import { BridgeError } from "../../src/connectors/errors.js";
import { TmuxCommandError } from "../../src/errors.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "../../src/protocol/encoder.js";

// ---------------------------------------------------------------------------
// Minimal fake: a command runner that records every command and lets a test
// control how each `execute` settles. This is the composability proof — the
// ledger asks for nothing more than `Pick<TmuxConnection, "execute">`.
// ---------------------------------------------------------------------------

interface FakeRunner {
  readonly deps: SubscriptionLedgerDeps;
  readonly sent: string[];
  /** Resolve/reject the NEXT execute with a controlled outcome. Defaults to OK. */
  nextResult: { kind: "ok" } | { kind: "error"; err: unknown };
}

function okResponse(): CommandResponse {
  return { commandNumber: 0, timestamp: 0, output: [], success: true };
}

function createFakeRunner(): FakeRunner {
  const sent: string[] = [];
  const runner: FakeRunner = {
    sent,
    nextResult: { kind: "ok" },
    deps: {
      client: {
        execute(command: string): Promise<CommandResponse> {
          sent.push(command);
          const result = runner.nextResult;
          runner.nextResult = { kind: "ok" };
          return result.kind === "ok"
            ? Promise.resolve(okResponse())
            : Promise.reject(result.err);
        },
      },
    },
  };
  return runner;
}

// [LAW:behavior-not-structure] Discriminate subscribe vs unsubscribe commands by
// the encoder's own output for the subscription every test uses, not by a
// wire-format regex. The encoder is the oracle: if its format changes, the
// expected command changes with it, so these assert the ledger's SEMANTIC
// behavior (it issued the canonical subscribe / unsubscribe for this name), not
// a literal byte shape.
const SUBSCRIBE_WIN = refreshClientSubscribe("win", "%*", "#{window_name}");
const UNSUBSCRIBE_WIN = refreshClientUnsubscribe("win");
const subscribes = (sent: readonly string[]): string[] =>
  sent.filter((c) => c === SUBSCRIBE_WIN);
const unsubscribes = (sent: readonly string[]): string[] =>
  sent.filter((c) => c === UNSUBSCRIBE_WIN);

describe("SubscriptionLedger (isolation)", () => {
  it("is constructible standalone with only a command runner", () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    expect(ledger).toBeInstanceOf(SubscriptionLedger);
  });

  it("first owner subscribes tmux; matching second owner only bumps refcount", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    const b = { id: 2 };
    ledger.register(a);
    ledger.register(b);

    await ledger.subscribe(a, "win", "%*", "#{window_name}");
    await ledger.subscribe(b, "win", "%*", "#{window_name}");

    // tmux saw exactly one subscribe — the second is a synthesized refcount bump.
    expect(subscribes(runner.sent)).toHaveLength(1);
  });

  it("last owner triggers unsubscribe; a non-last owner does not", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    const b = { id: 2 };
    ledger.register(a);
    ledger.register(b);
    await ledger.subscribe(a, "win", "%*", "#{window_name}");
    await ledger.subscribe(b, "win", "%*", "#{window_name}");

    await ledger.unsubscribe(a, "win"); // b still owns → no tmux unsubscribe
    expect(unsubscribes(runner.sent)).toHaveLength(0);

    await ledger.unsubscribe(b, "win"); // last owner → tmux unsubscribe
    expect(unsubscribes(runner.sent)).toHaveLength(1);
  });

  it("rejects a conflicting (what, format) for a held name", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    const b = { id: 2 };
    ledger.register(a);
    ledger.register(b);
    await ledger.subscribe(a, "win", "%*", "#{window_name}");

    await expect(
      ledger.subscribe(b, "win", "%*", "#{pane_title}"),
    ).rejects.toMatchObject({ code: "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT" });
  });

  it("rejects unsubscribe of a name the peer does not own", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    ledger.register(a);

    await expect(ledger.unsubscribe(a, "win")).rejects.toMatchObject({
      code: "BRIDGE_UNKNOWN_SUBSCRIPTION",
    });
  });

  it("rejects operations from an unregistered peer with BRIDGE_INTERNAL", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const ghost = { id: 99 };

    await expect(
      ledger.subscribe(ghost, "win", "%*", "#{window_name}"),
    ).rejects.toBeInstanceOf(BridgeError);
    await expect(
      ledger.subscribe(ghost, "win", "%*", "#{window_name}"),
    ).rejects.toMatchObject({ code: "BRIDGE_INTERNAL" });

    // The parallel early-exit guard in unsubscribe rejects the same way.
    await expect(ledger.unsubscribe(ghost, "win")).rejects.toMatchObject({
      code: "BRIDGE_INTERNAL",
    });
  });

  it("inflight-race: a tmux rejection strands no queued joiner with a phantom", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    const b = { id: 2 };
    ledger.register(a);
    ledger.register(b);

    // First subscribe's execute rejects; the joiner queued on the same inflight
    // promise must see the same rejection — never claim a phantom subscription.
    runner.nextResult = {
      kind: "error",
      err: new TmuxCommandError({
        commandNumber: 0,
        timestamp: 0,
        output: ["no such window"],
        success: false,
      }),
    };
    const first = ledger.subscribe(a, "win", "%*", "#{window_name}");
    const joiner = ledger.subscribe(b, "win", "%*", "#{window_name}");

    await expect(first).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(joiner).rejects.toBeInstanceOf(TmuxCommandError);

    // Record was rolled back: a fresh subscribe now re-issues to tmux.
    runner.nextResult = { kind: "ok" };
    await ledger.subscribe(a, "win", "%*", "#{window_name}");
    expect(subscribes(runner.sent)).toHaveLength(2); // the failed one + the retry
  });

  it("releasePeer decrements refcounts and fires last-owner unsubscribe", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    ledger.register(a);
    await ledger.subscribe(a, "win", "%*", "#{window_name}");

    ledger.releasePeer(a); // sole owner drops → tmux unsubscribe
    // releasePeer's unsubscribe is fire-and-forget; let its microtask settle.
    await Promise.resolve();
    expect(unsubscribes(runner.sent)).toHaveLength(1);
  });

  it("keeps only surviving owners while a shared subscribe is pending", async () => {
    for (const firstLeaves of [true, false]) {
      const runner = createFakeRunner();
      const ledger = new SubscriptionLedger(runner.deps);
      const a = { id: 1 },
        b = { id: 2 };
      ledger.register(a);
      ledger.register(b);
      const first = ledger.subscribe(a, "win", "%*", "#{window_name}");
      const joined = ledger.subscribe(b, "win", "%*", "#{window_name}");
      ledger.releasePeer(firstLeaves ? a : b);
      await Promise.all([first, joined]);
      expect(subscribes(runner.sent)).toHaveLength(1);
      expect(unsubscribes(runner.sent)).toHaveLength(0);
      await ledger.unsubscribe(firstLeaves ? b : a, "win");
      expect(unsubscribes(runner.sent)).toHaveLength(1);
    }
  });

  it("a retired failure cannot erase a replacement with the same name", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 },
      b = { id: 2 };
    ledger.register(a);
    ledger.register(b);
    runner.nextResult = { kind: "error", err: new Error("retired") };
    const old = ledger.subscribe(a, "win", "%*", "old");
    runner.nextResult = { kind: "ok" };
    ledger.releasePeer(a);
    const next = ledger.subscribe(b, "win", "%*", "new");
    await expect(old).rejects.toThrow("retired");
    await next;
    await ledger.unsubscribe(b, "win");
    expect(unsubscribes(runner.sent)).toHaveLength(2);
  });

  it("unsubscribe drains a still-in-flight subscribe before evaluating last-owner", async () => {
    const sent: string[] = [];
    const deferrals: (() => void)[] = [];
    const deps: SubscriptionLedgerDeps = {
      client: {
        execute(command: string): Promise<CommandResponse> {
          sent.push(command);
          return new Promise<CommandResponse>((resolve) => {
            deferrals.push(() => resolve(okResponse()));
          });
        },
      },
    };
    const ledger = new SubscriptionLedger(deps);
    const a = { id: 1 };
    ledger.register(a);

    const aSub = ledger.subscribe(a, "win", "%*", "#{window_name}"); // subscribe #1, inflight pending
    const aUnsub = ledger.unsubscribe(a, "win"); // parks on the inflight subscribe
    // Parked: no unsubscribe command until the subscribe settles.
    expect(unsubscribes(sent)).toHaveLength(0);

    deferrals[0](); // resolve subscribe #1
    await aSub;
    await Promise.resolve();
    await Promise.resolve();
    for (const settle of deferrals.slice(1)) settle(); // resolve last-owner unsubscribe #2
    await aUnsub;

    // Drain completed, then a genuine last-owner unsubscribe fired.
    expect(unsubscribes(sent)).toHaveLength(1);
  });

  it("register throws loudly on double-registration instead of silently overwriting", () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    ledger.register(a);
    expect(() => ledger.register(a)).toThrow(BridgeError);
    expect(() => ledger.register(a)).toThrow(/already registered/);
  });

  it("dispose releases every peer, firing a last-owner unsubscribe per name", async () => {
    const runner = createFakeRunner();
    const ledger = new SubscriptionLedger(runner.deps);
    const a = { id: 1 };
    const b = { id: 2 };
    ledger.register(a);
    ledger.register(b);
    await ledger.subscribe(a, "win", "%*", "#{window_name}");
    await ledger.subscribe(b, "win", "%*", "#{window_name}"); // shared; refcount 2

    ledger.dispose(); // releases both peers → last owner fires one tmux unsubscribe
    await Promise.resolve();
    expect(unsubscribes(runner.sent)).toHaveLength(1);
  });
});

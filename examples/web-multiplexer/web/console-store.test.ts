// examples/web-multiplexer/web/console-store.test.ts
//
// Foundation-slice coverage for the Console tab (tmux-showcase-bhx.25.1):
//   - the `"console"` AppMode and the persisted console slice survive a
//     UiStore reconstruction (the "round-trips across reloads" criterion);
//   - a malformed persisted blob falls back to defaults at the trust
//     boundary rather than propagating inward;
//   - ConsoleStore reads its persisted slice back through UiStore (single
//     source of truth) and dispose() is a safe no-op with no subscription.
//
// Node-safe: UiStore degrades to defaults when `sessionStorage` is absent,
// so we stub a Map-backed Storage to exercise the real persistence path.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { CommandResponse } from "@promptctl/tmux-control-mode-js/protocol";
import type { EmitterTmuxMessage } from "@promptctl/tmux-control-mode-js/protocol";
import { UiStore } from "./ui-store.ts";
import { ConsoleStore } from "./console-store.ts";
import {
  CONSOLE_HISTORY_CAP,
  DEFAULT_FORMAT,
  DEFAULT_MODE,
  REPL_RING_CAP,
} from "./console-types.ts";
import type { ConnectionState } from "@promptctl/tmux-control-mode-js/protocol";
import type { EventHandler, StateHandler } from "./bridge.ts";
import { BridgePaneStreamClient } from "./pane-stream-bridge.ts";
import { deferred, tick, type Deferred } from "./test-utils.ts";
import { fakeBridge } from "./fake-bridge.ts";

const STORAGE_KEY = "tmux-demo-ui-v1";

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? (map.get(k) as string) : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

interface Call {
  readonly command: string;
  readonly d: Deferred<CommandResponse>;
}

/** A bridge whose `execute` is controllable: each call records its command and
 *  returns a deferred the test settles by hand (resolve ok/error, or reject). */
function replBridge(): { bridge: BridgePaneStreamClient; calls: Call[] } {
  const calls: Call[] = [];
  return {
    bridge: new BridgePaneStreamClient(
      fakeBridge({
        execute: (command: string) => {
          const d = deferred<CommandResponse>();
          calls.push({ command, d });
          return d.promise;
        },
      }),
    ),
    calls,
  };
}

function ok(output: readonly string[]): CommandResponse {
  return { commandNumber: 0, timestamp: 0, output, success: true };
}

function errResp(output: readonly string[]): CommandResponse {
  return { commandNumber: 0, timestamp: 0, output, success: false };
}

function playgroundBridge(ready = true) {
  const execCalls: Call[] = [];
  const events = new Set<EventHandler>();
  const states = new Set<StateHandler>();
  const subscribeRaw = vi.fn(
    (_name: string, _what: string, _format: string) => {
      const d = deferred<CommandResponse>();
      registrations.push(d);
      return d.promise;
    },
  );
  const registrations: Deferred<CommandResponse>[] = [];
  const unsubscribe = vi.fn((_name: string) => Promise.resolve(ok([])));
  const bridge = new BridgePaneStreamClient(
    fakeBridge({
      execute(command) {
        const d = deferred<CommandResponse>();
        execCalls.push({ command, d });
        return d.promise;
      },
      subscribeRaw,
      unsubscribe,
      onEvent(h) {
        events.add(h);
        return () => events.delete(h);
      },
      onState(h) {
        states.add(h);
        return () => states.delete(h);
      },
    }),
  );
  const fireState = (state: ConnectionState) => states.forEach((h) => h(state));
  if (ready) fireState({ status: "ready" });
  return {
    bridge,
    execCalls,
    subscribeRaw,
    unsubscribe,
    registrations,
    fireState,
    emit: (ev: EmitterTmuxMessage) => events.forEach((h) => h(ev)),
    name: () => subscribeRaw.mock.calls.at(-1)![0],
  };
}

function subEvent(name: string, value: string): EmitterTmuxMessage {
  return {
    type: "subscription-changed",
    name,
    sessionId: 0,
    windowId: null,
    windowIndex: null,
    paneId: null,
    value: value + "\t",
  };
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", makeStorage());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("UiStore — console persistence", () => {
  // The auto-persist reaction runs on a debounce timer, which the test fires
  // itself before it reconstructs and reads back.
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("round-trips appMode = 'console' across a reload", () => {
    const a = new UiStore();
    a.setAppMode("console");
    vi.runOnlyPendingTimers();

    const b = new UiStore();
    expect(b.appMode).toBe("console");
  });

  it("round-trips the persisted console slice across a reload", () => {
    const a = new UiStore();
    a.console = {
      commandHistory: ["list-sessions", "display-message test"],
      lastFormat: "#{pane_pid}",
      lastTarget: { kind: "explicit", target: "%3" },
      lastMode: "subscribed",
    };
    vi.runOnlyPendingTimers();

    const b = new UiStore();
    expect(b.console.commandHistory).toEqual([
      "list-sessions",
      "display-message test",
    ]);
    expect(b.console.lastFormat).toBe("#{pane_pid}");
    expect(b.console.lastTarget).toEqual({ kind: "explicit", target: "%3" });
    expect(b.console.lastMode).toBe("subscribed");
  });

  it("falls back to console defaults when the persisted blob is malformed", () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        appMode: "console",
        console: { lastMode: "bogus", lastTarget: 42 },
      }),
    );

    const store = new UiStore();
    expect(store.console.lastMode).toBe(DEFAULT_MODE);
    expect(store.console.lastTarget).toEqual({ kind: "active" });
    expect(store.console.lastFormat).toBe(DEFAULT_FORMAT);
    expect(store.console.commandHistory).toEqual([]);
  });
});

describe("ConsoleStore — foundation", () => {
  it("reads its persisted slice back through UiStore", () => {
    const ui = new UiStore();
    ui.console = {
      commandHistory: ["kill-pane"],
      lastFormat: "#{window_name}",
      lastTarget: { kind: "explicit", target: "@2" },
      lastMode: "subscribed",
    };
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      ui,
    );

    expect(store.commandHistory).toEqual(["kill-pane"]);
    expect(store.playgroundFormat).toBe("#{window_name}");
    expect(store.playgroundTarget).toEqual({ kind: "explicit", target: "@2" });
    expect(store.playgroundMode).toBe("subscribed");
  });

  it("starts with an empty ring and an idle playground result", () => {
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      new UiStore(),
    );
    expect(store.replEntries).toEqual([]);
    expect(store.playgroundResult).toEqual({ status: "idle" });
  });

  it("dispose() is a safe no-op when no subscription is live", () => {
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      new UiStore(),
    );
    expect(() => {
      store.dispose();
      store.dispose();
    }).not.toThrow();
  });
});

describe("ConsoleStore — REPL submit", () => {
  it("transitions pending → ok and captures latency from the injected clock", async () => {
    const { bridge, calls } = replBridge();
    const clock = { t: 0 };
    const store = new ConsoleStore(bridge, new UiStore(), () => clock.t);

    const p = store.submit("display-message test");
    expect(store.replEntries).toHaveLength(1);
    expect(store.replEntries[0].status).toBe("pending");

    clock.t = 12;
    calls[0].d.resolve(ok(["test"]));
    await p;

    const entry = store.replEntries[0];
    expect(entry.status).toBe("ok");
    if (entry.status === "ok") {
      expect(entry.output).toEqual(["test"]);
      expect(entry.latencyMs).toBe(12);
    }
  });

  it("renders a tmux %error (success:false) as an error row carrying the diagnostic", async () => {
    const { bridge, calls } = replBridge();
    const clock = { t: 0 };
    const store = new ConsoleStore(bridge, new UiStore(), () => clock.t);

    const p = store.submit("bogus-command");
    clock.t = 6;
    calls[0].d.resolve(errResp(["unknown command: bogus-command"]));
    await p;

    const entry = store.replEntries[0];
    expect(entry.status).toBe("error");
    if (entry.status === "error") {
      expect(entry.message).toBe("unknown command: bogus-command");
      expect(entry.latencyMs).toBe(6);
    }
  });

  it("surfaces a transport rejection (bridge disconnect) in the row, not a swallowed log", async () => {
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    const p = store.submit("list-sessions");
    calls[0].d.reject(new Error("bridge disconnected"));
    await p;

    const entry = store.replEntries[0];
    expect(entry.status).toBe("error");
    if (entry.status === "error")
      expect(entry.message).toBe("bridge disconnected");
  });

  it("decodes latin1-container output to UTF-8 at the store boundary", async () => {
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    const p = store.submit("display-message");
    // "café" UTF-8 bytes (0xC3 0xA9 for é) arrive as a latin1-container string.
    calls[0].d.resolve(ok(["cafÃ©"]));
    await p;

    const entry = store.replEntries[0];
    if (entry.status === "ok") expect(entry.output).toEqual(["café"]);
    else throw new Error("expected ok");
  });

  it("short-circuits empty/whitespace submits — no row, no command, no history write", async () => {
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    await store.submit("   ");
    expect(store.replEntries).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(store.commandHistory).toEqual([]);
  });

  it("writes the submitted command back to persisted recall history", async () => {
    const ui = new UiStore();
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      ui,
    );

    await store.submit("list-sessions");
    expect(ui.console.commandHistory).toEqual(["list-sessions"]);
    expect(store.commandHistory).toEqual(["list-sessions"]);
  });

  it("resolves a row that was pending across a (simulated) tab switch", async () => {
    // The store has no view coupling, so a pending row resolving with no view
    // attached IS the 'store outlives the view' guarantee.
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    const p = store.submit("attach");
    expect(store.replEntries[0].status).toBe("pending");
    calls[0].d.resolve(ok(["done"]));
    await p;
    expect(store.replEntries[0].status).toBe("ok");
  });
});

describe("ConsoleStore — REPL ring", () => {
  it("bounds the ring at REPL_RING_CAP, evicting oldest resolved rows", async () => {
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      new UiStore(),
    );
    for (let i = 0; i < REPL_RING_CAP + 5; i++) await store.submit(`cmd${i}`);

    expect(store.replEntries).toHaveLength(REPL_RING_CAP);
    expect(store.replEntries[0].command).toBe("cmd5");
    expect(store.replEntries[REPL_RING_CAP - 1].command).toBe(
      `cmd${REPL_RING_CAP + 4}`,
    );
  });

  it("never evicts a pending row, even when it is the oldest entry", async () => {
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    // First command stays pending for the whole flood.
    const pendingP = store.submit("slow");
    for (let i = 1; i <= REPL_RING_CAP + 5; i++) {
      const p = store.submit(`cmd${i}`);
      calls[i].d.resolve(ok([]));
      await p;
    }

    const slow = store.replEntries.find((e) => e.command === "slow");
    expect(slow?.status).toBe("pending");

    calls[0].d.resolve(ok(["late but landed"]));
    await pendingP;
    expect(store.replEntries.find((e) => e.command === "slow")?.status).toBe(
      "ok",
    );
  });

  it("clear() empties the live ring but leaves persisted recall history intact", async () => {
    const ui = new UiStore();
    const store = new ConsoleStore(
      new BridgePaneStreamClient(fakeBridge()),
      ui,
    );

    await store.submit("keep");
    store.clear();

    expect(store.replEntries).toEqual([]);
    expect(ui.console.commandHistory).toContain("keep");
  });

  it("drops a resolution whose row was cleared mid-flight without throwing", async () => {
    const { bridge, calls } = replBridge();
    const store = new ConsoleStore(bridge, new UiStore());

    const p = store.submit("x");
    expect(store.replEntries).toHaveLength(1);
    store.clear();
    expect(store.replEntries).toHaveLength(0);

    calls[0].d.resolve(ok(["late"]));
    await p;
    expect(store.replEntries).toHaveLength(0);
  });
});

describe("ConsoleStore — recall", () => {
  function seeded(history: readonly string[]): ConsoleStore {
    const ui = new UiStore();
    for (const cmd of history) ui.pushConsoleCommand(cmd);
    return new ConsoleStore(new BridgePaneStreamClient(fakeBridge()), ui);
  }

  it("walks older with Up and newer with Down, no wraparound", () => {
    const store = seeded(["a", "b", "c"]); // most-recent-last: c is newest

    expect(store.recallPrevious()).toEqual({ kind: "command", text: "c" });
    expect(store.recallPrevious()).toEqual({ kind: "command", text: "b" });
    expect(store.recallPrevious()).toEqual({ kind: "command", text: "a" });
    expect(store.recallPrevious()).toEqual({ kind: "none" }); // oldest boundary

    expect(store.recallNext()).toEqual({ kind: "command", text: "b" });
    expect(store.recallNext()).toEqual({ kind: "command", text: "c" });
    expect(store.recallNext()).toEqual({ kind: "live" }); // past newest → live line
    expect(store.recallNext()).toEqual({ kind: "none" }); // already live
  });

  it("returns none on both directions when history is empty", () => {
    const store = seeded([]);
    expect(store.recallPrevious()).toEqual({ kind: "none" });
    expect(store.recallNext()).toEqual({ kind: "none" });
  });

  it("submit resets the recall cursor", async () => {
    const store = seeded(["a", "b"]);
    expect(store.recallPrevious()).toEqual({ kind: "command", text: "b" });

    await store.submit("c");
    // Cursor is back at the live line; Down has nowhere to go.
    expect(store.recallNext()).toEqual({ kind: "none" });
  });
});

describe("ConsoleStore — Playground one-shot", () => {
  function oneShotStore(): {
    store: ConsoleStore;
    rig: ReturnType<typeof playgroundBridge>;
  } {
    const rig = playgroundBridge();
    const store = new ConsoleStore(rig.bridge, new UiStore());
    return { store, rig };
  }

  it("shows a successful one-time format read", async () => {
    const { store, rig } = oneShotStore();
    store.setPlaygroundFormat("#{session_name}");

    expect(rig.execCalls).toHaveLength(1);
    rig.execCalls[0].d.resolve(ok(["%0\tdemo\t"]));
    await tick();
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "demo",
      updateCount: 1,
    });
  });

  it("uses the selected pane until the user returns to the active pane", () => {
    const { store, rig } = oneShotStore();

    store.setPlaygroundTarget({ kind: "explicit", target: "%3" });
    expect(rig.execCalls.at(-1)?.command).toContain("%3");
    store.setPlaygroundTarget({ kind: "active" });
    expect(rig.execCalls.at(-1)?.command).not.toContain("%3");
  });

  it("routes a tmux %error (success:false) → error variant carrying the diagnostic", async () => {
    const { store, rig } = oneShotStore();
    store.setPlaygroundFormat("#{bogus");

    rig.execCalls[0].d.resolve(errResp(["cafÃ©", "invalid format"]));
    await tick();
    expect(store.playgroundResult).toEqual({
      status: "error",
      message: "café\ninvalid format",
    });
  });

  it("surfaces a transport rejection in the error variant, not a swallowed log", async () => {
    const { store, rig } = oneShotStore();
    store.setPlaygroundFormat("#{pane_pid}");

    rig.execCalls[0].d.reject(new Error("bridge disconnected"));
    await tick();
    expect(store.playgroundResult).toEqual({
      status: "error",
      message: "bridge disconnected",
    });
  });

  it("decodes a latin1-container value to UTF-8 at the store boundary", async () => {
    const { store, rig } = oneShotStore();
    store.setPlaygroundFormat("#{pane_title}");

    rig.execCalls[0].d.resolve(ok(["%0\tcafÃ©\t"]));
    await tick();
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "café",
      updateCount: 1,
    });
  });

  it("drops a stale one-shot resolution superseded by a newer evaluation", async () => {
    const { store, rig } = oneShotStore();
    store.setPlaygroundFormat("first");
    store.setPlaygroundFormat("second");

    // Resolve the SECOND (newest) first, then the stale first.
    rig.execCalls[1].d.resolve(ok(["%0\tsecond-value\t"]));
    await tick();
    rig.execCalls[0].d.resolve(ok(["%0\tfirst-value\t"]));
    await tick();

    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "second-value",
      updateCount: 1,
    });
  });
});

describe("ConsoleStore — Playground subscription lifecycle", () => {
  function subscribedStore(): {
    store: ConsoleStore;
    rig: ReturnType<typeof playgroundBridge>;
  } {
    const rig = playgroundBridge();
    const store = new ConsoleStore(rig.bridge, new UiStore());
    store.setPlaygroundMode("subscribed"); // installs the first subscription
    return { store, rig };
  }

  it("keeps one registration across refresh, releases each replaced target and format", () => {
    const { store, rig } = subscribedStore();
    store.refresh();
    expect(rig.subscribeRaw.mock.calls).toEqual([
      [rig.name(), "", expect.stringContaining(DEFAULT_FORMAT)],
    ]);
    const active = rig.name();
    store.setPlaygroundTarget({ kind: "explicit", target: "%5" });
    const explicit = rig.name();
    expect(rig.subscribeRaw).toHaveBeenLastCalledWith(
      explicit,
      "%5",
      expect.stringContaining(DEFAULT_FORMAT),
    );
    store.setPlaygroundFormat("#{pane_pid}");
    expect(rig.subscribeRaw).toHaveBeenLastCalledWith(
      rig.name(),
      "%5",
      expect.stringContaining("#{pane_pid}"),
    );
    expect(rig.unsubscribe.mock.calls).toEqual([[active], [explicit]]);
  });

  it("releases the watch before a one-shot read", () => {
    const { store, rig } = subscribedStore();
    store.setPlaygroundMode("one-shot");
    expect(rig.unsubscribe).toHaveBeenCalledWith(rig.name());
    expect(rig.execCalls[0].command).toContain("list-panes");
    rig.emit(subEvent(rig.name(), "late"));
    expect(store.playgroundResult.status).not.toBe("value");
  });

  it("retires a missing target value and keeps watching for its return", async () => {
    const { store, rig } = subscribedStore();
    store.setPlaygroundTarget({ kind: "explicit", target: "%5" });
    rig.emit(subEvent(rig.name(), "old"));
    expect(store.playgroundResult).toMatchObject({
      status: "value",
      value: "old",
    });
    rig.emit({ type: "session-changed", sessionId: 2, name: "elsewhere" });
    await tick();
    rig.registrations.at(-1)!.resolve(ok([]));
    await tick();
    rig.execCalls.at(-1)!.d.resolve(ok([]));
    await tick();
    expect(store.playgroundResult).toEqual({ status: "unavailable" });
    rig.emit({ type: "session-changed", sessionId: 1, name: "back" });
    await tick();
    rig.emit(subEvent(rig.name(), "new"));
    expect(store.playgroundResult).toMatchObject({
      status: "value",
      value: "new",
    });
    store.dispose();
  });

  it("applies subscription values, counting updates and ignoring other subscriptions", () => {
    const { store, rig } = subscribedStore();
    expect(store.playgroundResult).toEqual({ status: "idle" }); // before the first fire

    rig.emit(subEvent("sessions", "not-mine")); // demo's own subscription — ignored
    expect(store.playgroundResult).toEqual({ status: "idle" });

    rig.emit(subEvent(rig.name(), "vim"));
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "vim",
      updateCount: 1,
    });

    rig.emit(subEvent(rig.name(), "nvim"));
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "nvim",
      updateCount: 2,
    });
  });

  it("decodes latin1-container subscription values", () => {
    const { store, rig } = subscribedStore();
    rig.emit(subEvent(rig.name(), "cafÃ©"));
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "café",
      updateCount: 1,
    });
  });

  it("re-subscribing resets the update counter and result to idle", () => {
    const { store, rig } = subscribedStore();
    rig.emit(subEvent(rig.name(), "a"));
    expect(store.playgroundResult).toEqual({
      status: "value",
      value: "a",
      updateCount: 1,
    });

    store.setPlaygroundFormat("#{pane_pid}");
    expect(store.playgroundResult).toEqual({ status: "idle" });
  });

  it("dispose() removes the live subscription and stops listening", () => {
    const { store, rig } = subscribedStore();
    store.dispose();

    expect(rig.unsubscribe).toHaveBeenCalledWith(rig.name());
    rig.emit(subEvent(rig.name(), "late"));
    expect(store.playgroundResult).toEqual({ status: "idle" });
  });

  it("shows a failed registration and retries on refresh", async () => {
    const { store, rig } = subscribedStore();
    rig.registrations[0].reject(new Error("bridge closed"));
    await tick();
    expect(store.playgroundResult).toEqual({
      status: "error",
      message: "bridge closed",
    });
    store.refresh();
    expect(rig.subscribeRaw).toHaveBeenCalledTimes(2);
  });

  it("installs the saved selection on ready and reattaches on reconnect", () => {
    const rig = playgroundBridge(false);
    const ui = new UiStore();
    ui.setConsoleMode("subscribed");
    const store = new ConsoleStore(rig.bridge, ui);
    expect(rig.subscribeRaw).not.toHaveBeenCalled();
    rig.fireState({ status: "ready" });
    rig.fireState({ status: "reconnecting", attempt: 1 });
    rig.fireState({ status: "ready" });
    expect(rig.subscribeRaw).toHaveBeenCalledTimes(2);
    rig.emit(subEvent(rig.name(), "current"));
    expect(store.playgroundResult).toMatchObject({
      value: "current",
      updateCount: 1,
    });
  });
});

describe("UiStore — pushConsoleCommand", () => {
  it("caps the persisted recall list at CONSOLE_HISTORY_CAP, dropping oldest", () => {
    const ui = new UiStore();
    for (let i = 0; i < CONSOLE_HISTORY_CAP + 5; i++)
      ui.pushConsoleCommand(`c${i}`);

    expect(ui.console.commandHistory).toHaveLength(CONSOLE_HISTORY_CAP);
    expect(ui.console.commandHistory[0]).toBe("c5");
    expect(ui.console.commandHistory[CONSOLE_HISTORY_CAP - 1]).toBe(
      `c${CONSOLE_HISTORY_CAP + 4}`,
    );
  });
});

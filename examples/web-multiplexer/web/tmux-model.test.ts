// examples/web-multiplexer/web/tmux-model.test.ts
//
// Isolation tests for TmuxModel's optimistic-select token protocol — the
// identity guard that keeps a stale rejection from clobbering a newer switch,
// and the teardown boundary that invalidates in-flight selects on a socket
// swap. No client, no async: the protocol is exercised directly. [LAW:behavior-not-structure]

import { describe, it, expect } from "vitest";
import { TmuxModel } from "./tmux-model.ts";
describe("TmuxModel select-token protocol", () => {
  it("a revert with the current token nulls the optimistic pointer", () => {
    const m = new TmuxModel();
    const token = m.beginSelect(5);
    expect(m.clientSessionId).toBe(5);
    m.revertSelectIfCurrent(token);
    expect(m.clientSessionId).toBeNull();
  });

  it("a revert with a superseded token is a no-op (newer select wins)", () => {
    const m = new TmuxModel();
    const stale = m.beginSelect(5);
    const fresh = m.beginSelect(7);
    m.revertSelectIfCurrent(stale);
    expect(m.clientSessionId).toBe(7);
    expect(m.isCurrentSelect(fresh)).toBe(true);
    expect(m.isCurrentSelect(stale)).toBe(false);
  });

  it("clearTopology invalidates an in-flight select so a stale revert can't clobber a later authoritative pointer", () => {
    const m = new TmuxModel();
    // Old connection begins an optimistic switch.
    const oldToken = m.beginSelect(5);
    // Socket swap tears the model down.
    m.clearTopology();
    expect(m.clientSessionId).toBeNull();
    // New connection bootstraps its authoritative attached session.
    m.setClientSession(9);
    // The old connection's in-flight switch now rejects — its revert must be a
    // no-op, leaving the new connection's pointer intact.
    m.revertSelectIfCurrent(oldToken);
    expect(m.clientSessionId).toBe(9);
  });
});

describe("TmuxModel.activeSessionId priority chain", () => {
  it("prefers a clientSession that exists in the tree", () => {
    const m = new TmuxModel();
    m.sessions = [
      { id: 1, name: "a", attached: false, windows: [] },
      { id: 2, name: "b", attached: true, windows: [] },
    ];
    m.setClientSession(1);
    expect(m.activeSessionId).toBe(1);
  });

  it("keeps the reported attachment when its session row is still loading", () => {
    const m = new TmuxModel();
    m.sessions = [
      { id: 1, name: "a", attached: false, windows: [] },
      { id: 2, name: "b", attached: true, windows: [] },
    ];
    m.setClientSession(99);
    expect(m.activeSessionId).toBe(99);
    expect(m.currentSession).toBeNull();
    expect(m.activeWindowId).toBeNull();
    m.sessions.push({ id: 99, name: "new", attached: true, windows: [] });
    expect(m.currentSession?.name).toBe("new");
  });

  it("falls back to the first session when none is attached and no client is set", () => {
    const m = new TmuxModel();
    m.sessions = [
      { id: 5, name: "a", attached: false, windows: [] },
      { id: 6, name: "b", attached: false, windows: [] },
    ];
    expect(m.activeSessionId).toBe(5);
  });

  it("is null when there are no sessions", () => {
    const m = new TmuxModel();
    expect(m.activeSessionId).toBeNull();
  });
});

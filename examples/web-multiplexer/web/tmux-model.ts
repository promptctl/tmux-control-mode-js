import { makeAutoObservable } from "mobx";
import type {
  PaneInfo,
  SessionInfo,
  WindowInfo,
} from "@promptctl/tmux-control-mode-js/browser";

// Selection and labels belong to the UI. The library supplies the whole tree.
export class TmuxModel {
  sessions: SessionInfo[] = [];
  private clientSession: number | null = null;

  // Monotonic id identifying which switch-client intent (selectSession /
  // jumpToPane) currently owns the optimistic `clientSession` write — an
  // identity guard, not a value guard, so a stale rejection can't clobber a
  // newer switch's value even when both target the same session id.
  // [LAW:no-ambient-temporal-coupling]
  private sessionSelectToken = 0;

  constructor() {
    makeAutoObservable(this);
  }

  get clientSessionId(): number | null {
    return this.clientSession;
  }

  // A snapshot may confirm a jump before switch-client resolves. Keep
  // its token live so the window and pane commands can still follow.
  setClientSession(id: number | null): void {
    this.clientSession = id;
  }

  /**
   * Begin an optimistic session switch: adopt `sessionId` immediately and
   * claim a fresh token. The caller carries the returned token through its
   * async switch-client so a later rejection can be matched back to THIS
   * intent (see `isCurrentSelect` / `revertSelectIfCurrent`).
   */
  beginSelect(sessionId: number): number {
    this.clientSession = sessionId;
    return ++this.sessionSelectToken;
  }

  /** True while `token` still owns the optimistic pointer — i.e. no newer
   *  select/jump has superseded it. */
  isCurrentSelect(token: number): boolean {
    return token === this.sessionSelectToken;
  }

  /**
   * Revert the optimistic pointer to null, but only if `token` still owns
   * it. [LAW:no-silent-failure] A switch that never landed must not leave
   * `activeSessionId` pointing at a session tmux never activated; a stale
   * rejection must not clobber a newer switch's value.
   */
  revertSelectIfCurrent(token: number): void {
    if (token === this.sessionSelectToken) this.clientSession = null;
  }

  clearTopology(): void {
    this.sessions = [];
    this.clientSession = null;
    // [LAW:no-ambient-temporal-coupling] A socket swap is a hard teardown:
    // advance the token so any optimistic select still in flight on the OLD
    // connection can't land its revert on the NEW connection's bootstrap. Its
    // stale `revertSelectIfCurrent(oldToken)` becomes a no-op.
    this.sessionSelectToken++;
  }

  // -------------------------------------------------------------------------
  // Derived state
  // -------------------------------------------------------------------------

  // Priority order:
  //   1. `clientSessionId` — set when %client-session-changed fires for
  //      our -CC control client. This is the only per-client state tmux
  //      doesn't deliver via subscriptions.
  //   2. First session with `attached === true`.
  //   3. First session (visibility fallback immediately after connect).
  get activeSessionId(): number | null {
    if (this.clientSession !== null) {
      const exists = this.sessions.some((s) => s.id === this.clientSession);
      if (exists) return this.clientSession;
    }
    const attached = this.sessions.find((s) => s.attached);
    if (attached !== undefined) return attached.id;
    return this.sessions[0]?.id ?? null;
  }

  get currentSession(): SessionInfo | null {
    const id = this.activeSessionId;
    if (id === null) return null;
    return this.sessions.find((s) => s.id === id) ?? null;
  }

  get activeWindowId(): number | null {
    const s = this.currentSession;
    if (s === null) return null;
    const active = s.windows.find((w) => w.active);
    if (active !== undefined) return active.id;
    return s.windows[0]?.id ?? null;
  }

  get currentWindow(): WindowInfo | null {
    const s = this.currentSession;
    const id = this.activeWindowId;
    if (s === null || id === null) return null;
    return s.windows.find((w) => w.id === id) ?? null;
  }

  /**
   * Map of pane id → human-readable label like "cc-dump:1.0". Computed from
   * the current model; used by the debug panel to render pane events.
   */
  get paneLabels(): Map<number, string> {
    const m = new Map<number, string>();
    for (const s of this.sessions) {
      for (const w of s.windows) {
        for (const p of w.panes) {
          m.set(p.id, `${s.name}:${w.index}.${p.index}`);
        }
      }
    }
    return m;
  }
}

export type { PaneInfo, SessionInfo, WindowInfo };

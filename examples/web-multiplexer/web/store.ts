// examples/web-multiplexer/web/store.ts
//
// DemoStore — reactive tmux model driven entirely by tmux subscriptions
// (SPEC §14: refresh-client -B). No polling. No explicit refresh calls.
//
// Design:
//   - On bridge ready, we install three format subscriptions:
//       "sessions" → one record per session
//       "windows"  → one record per (session × window)
//       "panes"    → one record per (session × window × pane)
//     Each uses tmux's nested loop syntax (`#{S:...}`, `#{W:...}`, `#{P:...}`)
//     so a single subscription emits the full collection of that entity.
//
//   - tmux pushes %subscription-changed events whenever the data changes,
//     rate-limited to once per second per subscription. RefreshPolicy handles
//     each event by re-parsing the delivered value and replacing the
//     corresponding observable collection. MobX observers re-render.
//
//   - Pane output is unrelated to subscriptions; it reaches each pane's
//     terminal through a pane-scoped sink on `paneStreamClient`.
//
// This is the canonical reactive pattern for a tmux control-mode consumer:
// zero polling, zero explicit queries after startup, the UI is a pure
// function of tmux's pushed state.
//
// DemoStore itself is a thin composition root: it wires the bridge to its
// collaborators exactly once and exposes their state through delegating
// getters so the public API (and every component that reads it) is unchanged.
// The real work lives in the parts it composes:
//   - snapshot-codec       — pure wire↔tree translation
//   - TmuxModel            — the reactive tree + derived active pointers
//   - LogStore             — error ring buffer
//   - ConnectionController — connection state + subscription install
//   - RefreshPolicy        — event routing + fast-path refreshes
//   - SelectionController  — optimistic session/window/pane selection
//   - KeymapController     — keymap engine + destructive-action confirmation

import { makeAutoObservable, runInAction } from "mobx";
import type { ConnectionState } from "@promptctl/tmux-control-mode-js/browser";
import type { TmuxBridge } from "./bridge.ts";
import type { KeyEvent } from "@promptctl/tmux-control-mode-js/keymap";
import { BridgePaneStreamClient } from "./pane-stream-bridge.ts";
import type { PaneInfo, SessionInfo, WindowInfo } from "./snapshot-codec.ts";
import { TmuxModel } from "./tmux-model.ts";
import { LogStore } from "./log-store.ts";
import { ConnectionController } from "./connection-controller.ts";
import { RefreshPolicy } from "./refresh-policy.ts";
import { SelectionController } from "./selection-controller.ts";
import {
  KeymapController,
  type KeymapHooks,
  type PendingConfirm,
} from "./keymap-controller.ts";

// Re-exported so the many components importing these from "./store.ts" keep
// working while the definitions live with the parts that own them.
// [LAW:one-source-of-truth]
export type { PaneInfo, SessionInfo, WindowInfo } from "./snapshot-codec.ts";
export type { PendingConfirm } from "./keymap-controller.ts";
export type { KeymapHooks as DemoStoreHooks } from "./keymap-controller.ts";

export class DemoStore {
  readonly client: TmuxBridge;
  /** Shared `TmuxConnection` adapter — one per bridge, used by all `PaneStream` instances. */
  readonly paneStreamClient: BridgePaneStreamClient;

  private readonly model: TmuxModel;
  private readonly log: LogStore;
  private readonly connection: ConnectionController;
  private readonly refresh: RefreshPolicy;
  private readonly selection: SelectionController;
  private readonly keymap: KeymapController;

  constructor(client: TmuxBridge, hooks: KeymapHooks = {}) {
    this.client = client;
    this.paneStreamClient = new BridgePaneStreamClient(client);

    // Build the collaborators in dependency order: pure/leaf parts first, the
    // effectful controllers (which drive them) last. [LAW:one-way-deps]
    this.model = new TmuxModel();
    this.log = new LogStore();
    this.connection = new ConnectionController(client, this.model, this.log);
    this.refresh = new RefreshPolicy(client, this.model);
    this.selection = new SelectionController(client, this.model, this.refresh);
    this.keymap = new KeymapController(client, this.model, this.refresh, hooks);

    makeAutoObservable<
      this,
      "model" | "log" | "connection" | "refresh" | "selection" | "keymap"
    >(this, {
      client: false,
      paneStreamClient: false,
      model: false,
      log: false,
      connection: false,
      refresh: false,
      selection: false,
      keymap: false,
    });

    // [LAW:single-enforcer] Wire TmuxBridge subscribers EXACTLY ONCE, here:
    // the store is built once per page load at module scope
    // (./page-root.ts), never in a render. Wiring them in connect() would
    // register a fresh handler each time a remount runs the connect-effect,
    // so every event would be processed N times.
    this.client.onState((s) =>
      runInAction(() => this.connection.onStateChange(s)),
    );
    this.client.onError((m) => runInAction(() => this.log.pushError(m)));
    // [LAW:no-silent-failure] A topology query the router could not complete
    //   leaves a session- or window-scoped sink without bytes; the log says why.
    this.paneStreamClient.on("topology-error", ({ error }) =>
      runInAction(() => this.log.pushError(`topology: ${error.message}`)),
    );
    this.client.onEvent((ev) =>
      runInAction(() => this.refresh.handleEvent(ev)),
    );
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle (→ ConnectionController)
  // -------------------------------------------------------------------------

  connect(): void {
    this.connection.connect();
  }

  disconnect(): void {
    this.connection.disconnect();
  }

  get connectionState(): ConnectionState {
    return this.connection.connectionState;
  }

  get statusColor(): string {
    return this.connection.statusColor;
  }

  /** Whether tmux answers commands now. [LAW:one-source-of-truth] The one
   *  reading of the connection state every view gates its commands on. */
  get ready(): boolean {
    return this.connection.connectionState.status === "ready";
  }

  // -------------------------------------------------------------------------
  // Model (→ TmuxModel)
  // -------------------------------------------------------------------------

  get sessions(): SessionInfo[] {
    return this.model.sessions;
  }

  /**
   * TEST ONLY — stage a session tree directly, bypassing the snapshot pipeline.
   * Production model state flows exclusively through TmuxModel.applySnapshot /
   * mergeSession off tmux subscriptions; nothing in the app writes the tree.
   * Named (not a `set sessions` setter) so an accidental production write is a
   * visibly-wrong call at review, not a legitimate-looking assignment.
   * [LAW:one-source-of-truth]
   */
  setSessionsForTest(value: SessionInfo[]): void {
    this.model.sessions = value;
  }

  get activeSessionId(): number | null {
    return this.model.activeSessionId;
  }

  get currentSession(): SessionInfo | null {
    return this.model.currentSession;
  }

  get activeWindowId(): number | null {
    return this.model.activeWindowId;
  }

  get currentWindow(): WindowInfo | null {
    return this.model.currentWindow;
  }

  get paneLabels(): Map<number, string> {
    return this.model.paneLabels;
  }

  clearTopology(): void {
    this.model.clearTopology();
  }

  // -------------------------------------------------------------------------
  // Error log (→ LogStore). Events live in InspectorStore — see its header.
  // -------------------------------------------------------------------------

  get errors(): string[] {
    return this.log.errors;
  }

  clearErrors(): void {
    this.log.clearErrors();
  }

  /** Log a failure the page met outside the bridge, such as an IPC call. */
  reportError(message: string): void {
    this.log.pushError(message);
  }

  // -------------------------------------------------------------------------
  // Selection commands (→ SelectionController)
  // -------------------------------------------------------------------------

  selectSession(id: number): void {
    this.selection.selectSession(id);
  }

  selectWindow(id: number): void {
    this.selection.selectWindow(id);
  }

  selectPane(pane: PaneInfo): void {
    this.selection.selectPane(pane);
  }

  jumpToPane(sessionId: number, windowId: number, paneId: number): void {
    this.selection.jumpToPane(sessionId, windowId, paneId);
  }

  // -------------------------------------------------------------------------
  // Keymap + confirm modal (→ KeymapController)
  // -------------------------------------------------------------------------

  handleKeyEvent(ev: KeyEvent): boolean {
    return this.keymap.handleKeyEvent(ev);
  }

  get prefixActive(): boolean {
    return this.keymap.prefixActive;
  }

  get pendingConfirm(): PendingConfirm | null {
    return this.keymap.pendingConfirm;
  }

  confirmPendingAction(): void {
    this.keymap.confirmPendingAction();
  }

  cancelPendingAction(): void {
    this.keymap.cancelPendingAction();
  }
}

// One server watch per page. The UI owns selection, labels, and error display.
import { makeAutoObservable, runInAction } from "mobx";
import { watchServer } from "@promptctl/tmux-control-mode-js/browser";
import { type ConnectionState } from "@promptctl/tmux-control-mode-js/protocol";
import type { TmuxBridge } from "./bridge.ts";
import type { KeyEvent } from "@promptctl/tmux-control-mode-js/keymap";
import { BridgePaneStreamClient } from "./pane-stream-bridge.ts";
import type { PaneInfo, SessionInfo, WindowInfo } from "./tmux-model.ts";
import { TmuxModel } from "./tmux-model.ts";
import { LogStore } from "./log-store.ts";
import { ConnectionController } from "./connection-controller.ts";
import { SelectionController } from "./selection-controller.ts";
import {
  KeymapController,
  type KeymapHooks,
  type PendingConfirm,
} from "./keymap-controller.ts";

// Re-exported so the many components importing these from "./store.ts" keep
// working while the definitions live with the parts that own them.
// [LAW:one-source-of-truth]
export type { PaneInfo, SessionInfo, WindowInfo } from "./tmux-model.ts";
export type { PendingConfirm } from "./keymap-controller.ts";
export type { KeymapHooks as DemoStoreHooks } from "./keymap-controller.ts";

export class DemoStore {
  readonly client: TmuxBridge;
  /** Shared `TmuxConnection` adapter — one per bridge, used by all `PaneStream` instances. */
  readonly paneStreamClient: BridgePaneStreamClient;

  private readonly model: TmuxModel;
  private readonly log: LogStore;
  private readonly connection: ConnectionController;
  private readonly selection: SelectionController;
  private readonly keymap: KeymapController;

  constructor(client: TmuxBridge, hooks: KeymapHooks = {}) {
    this.client = client;
    this.paneStreamClient = new BridgePaneStreamClient(client);

    // Build the collaborators in dependency order: pure/leaf parts first, the
    // effectful controllers (which drive them) last. [LAW:one-way-deps]
    this.model = new TmuxModel();
    this.log = new LogStore();
    this.connection = new ConnectionController(client);
    this.selection = new SelectionController(client, this.model);
    this.keymap = new KeymapController(client, this.log, hooks);

    makeAutoObservable<
      this,
      "model" | "log" | "connection" | "selection" | "keymap"
    >(this, {
      client: false,
      paneStreamClient: false,
      model: false,
      log: false,
      connection: false,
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
    let listingFailure: Error | undefined;
    watchServer(this.paneStreamClient, (state) =>
      runInAction(() => {
        const error = "error" in state ? state.error : undefined;
        if (error && error !== listingFailure)
          this.log.pushError(error.message);
        listingFailure = error;
        if (state.status === "current" || state.status === "refreshing") {
          this.model.sessions = state.sessions;
          this.model.setClientSession(state.sessionId);
        } else if (state.status === "waiting") {
          this.model.clearTopology();
        }
      }),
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

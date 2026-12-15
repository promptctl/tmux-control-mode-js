import {
  focusPane,
  selectPane,
  selectSession,
  selectWindow,
} from "@promptctl/tmux-control-mode-js/browser";
import type { TmuxBridge } from "./bridge.ts";
import type { PaneInfo, TmuxModel } from "./tmux-model.ts";

export class SelectionController {
  constructor(
    private readonly client: TmuxBridge,
    private readonly model: TmuxModel,
  ) {}

  selectSession(id: number): void {
    this.select(id, () => selectSession(this.client, id));
  }

  selectWindow(id: number): void {
    const session = this.model.currentSession;
    if (session?.windows.some((w) => w.id === id)) {
      void selectWindow(this.client, id, session.id).catch((err: unknown) =>
        console.warn("[selection] selectWindow failed", err),
      );
    }
  }

  selectPane(pane: PaneInfo): void {
    void selectPane(this.client, pane.id).catch((err: unknown) =>
      console.warn("[selection] selectPane failed", err),
    );
  }

  jumpToPane(sessionId: number, windowId: number, paneId: number): void {
    this.select(sessionId, () =>
      focusPane(this.client, { sessionId, windowId, paneId }),
    );
  }

  // [LAW:locality-or-seam] Optimistic feedback belongs to the view.
  // A late rejection must not undo a newer click.
  private select(sessionId: number, navigate: () => Promise<unknown>): void {
    const token = this.model.beginSelect(sessionId);
    void navigate().catch((err: unknown) => {
      console.warn("[selection] switch failed", err);
      this.model.revertSelectIfCurrent(token);
    });
  }
}

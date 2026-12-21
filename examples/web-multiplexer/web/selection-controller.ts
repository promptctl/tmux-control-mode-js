import { exec } from "@promptctl/tmux-control-mode-js/browser";
import type { TmuxBridge } from "./bridge.ts";
import type { PaneInfo, TmuxModel } from "./tmux-model.ts";

export class SelectionController {
  constructor(
    private readonly client: TmuxBridge,
    private readonly model: TmuxModel,
  ) {}

  selectSession(id: number): void {
    this.select(id, () =>
      exec(this.client, ["switch-client", "-E", "-t", `$${id}`]),
    );
  }

  selectWindow(id: number): void {
    const session = this.model.currentSession;
    if (session?.windows.some((w) => w.id === id)) {
      void exec(this.client, [
        "select-window",
        "-t",
        `$${session.id}:@${id}`,
      ]).catch((err: unknown) =>
        console.warn("[selection] selectWindow failed", err),
      );
    }
  }

  selectPane(pane: PaneInfo): void {
    void exec(this.client, ["select-pane", "-t", `%${pane.id}`]).catch(
      (err: unknown) => console.warn("[selection] selectPane failed", err),
    );
  }

  jumpToPane(sessionId: number, windowId: number, paneId: number): void {
    this.select(sessionId, () =>
      exec(this.client, [
        "switch-client",
        "-E",
        "-t",
        `$${sessionId}:@${windowId}.%${paneId}`,
      ]),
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

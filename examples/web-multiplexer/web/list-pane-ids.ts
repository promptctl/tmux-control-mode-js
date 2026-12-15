import {
  listPanes,
  type TmuxConnection,
} from "@promptctl/tmux-control-mode-js/browser";

// Capture each pane once even when a linked window appears in two sessions.
export async function listPaneIds(
  client: Pick<TmuxConnection, "execute">,
): Promise<number[]> {
  const panes = await listPanes(client);
  return [...new Set(panes.map((p) => p.paneId))];
}

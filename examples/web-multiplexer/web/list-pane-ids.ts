import type { PaneId } from "@promptctl/tmux-control-mode-js";
import { exec } from "@promptctl/tmux-control-mode-js/browser";
import {
  paneNumber,
  type Executor,
} from "@promptctl/tmux-control-mode-js/protocol";

// One seed per pane, keeping tmux's ID for the capture.
export async function listPaneIds(client: Executor): Promise<PaneId[]> {
  const ids = await exec(client, "list-panes -a -F '#{pane_id}'");
  return [...new Set(ids)].map<PaneId>((id) => `%${paneNumber(id)}`);
}

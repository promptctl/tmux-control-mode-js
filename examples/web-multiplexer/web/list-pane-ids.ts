import { exec } from "@promptctl/tmux-control-mode-js/browser";
import {
  paneNumber,
  type Executor,
} from "@promptctl/tmux-control-mode-js/protocol";

// One seed per pane, keyed by the same number as the terminal byte stream.
export async function listPaneIds(client: Executor): Promise<number[]> {
  const ids = await exec(client, "list-panes -a -F '#{pane_id}'");
  return [...new Set(ids)].map(paneNumber);
}

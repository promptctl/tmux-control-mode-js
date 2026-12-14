import type { TmuxConnection } from "@promptctl/tmux-control-mode-js/browser";

// [LAW:parse-dont-validate] Recording and search need one capture per
// physical pane, including when tmux lists a window under several sessions.
export async function listPaneIds(
  client: Pick<TmuxConnection, "execute">,
): Promise<number[]> {
  const { output } = await client.execute("list-panes -a -F '#{pane_id}'");
  return [
    ...new Set(
      output.map((line) => {
        const match = /^%(\d+)\r*$/.exec(line);
        if (!match || !Number.isSafeInteger(Number(match[1])))
          throw new Error(`tmux listed a pane as ${JSON.stringify(line)}`);
        return Number(match[1]);
      }),
    ),
  ];
}

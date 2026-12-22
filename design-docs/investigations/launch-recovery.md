# Did my command run? Recovering a launch after a disconnect

**Deferred.** We're keeping the current launch API to avoid adding complexity for a recovery workflow we don't need yet.

**The same error and IDs can describe a command that never ran or one that already finished.** Retrying on that error alone can run the command twice.

I tested the [library at 1e03a67](https://github.com/promptctl/tmux-control-mode-js/commit/1e03a67f3ef8f6c7014761992e9d9512b63d33b1) on private tmux 3.6 and 3.8a servers. I tested five interruption points on both versions and one additional cleanup step specific to the split path on 3.6.

## What a disconnected editor sees

I launched the same command twice in the same checkout. Both invocations printed `TEST-RESULT` and exited 23 when allowed to run. A proxy could stop the second launch before delivering a command to tmux, or deliver it and suppress the reply. Each invocation independently recorded its pane ID on disk. I reconnected to the original server, compared its PID and inspected the retained panes through the packed public API.

| Where I cut the connection | What came back | What I found on reconnect |
| --- | --- | --- |
| tmux created the window, but the first reply never arrived | `TransportClosedError` without IDs | A temporary or empty pane. The library had yet to send the requested program. |
| Just before delivering the start command | `PaneLaunchError.created` named window `@2` | Only the setup pane. The program never ran. |
| After the program exited, with the start reply withheld | The same error and IDs as the previous case on each version | Exit 23 and the expected output. Retrying would run the command twice. |
| After the successful command reply, before the client's end marker | `PaneLaunchError` with the actual pane ID and completed reply blocks in its cause | The job was already there. On 3.6 the temporary pane was also still present. |
| After the split succeeded, before cleanup on 3.6 | `PaneLaunchError` with the actual pane ID | The job had exited with status 23. The temporary pane remained and window retention was still on. |
| After setup, before the final pane listing | `PaneLaunchError` with the actual pane ID | A fresh listing recovered the job and its diagnostics. |

On **3.6** the receipt for the unconfirmed start named `%3`, running `/bin/cat -u`. The job was in `%4`. Window retention was still on. On **3.8a** the same pane `%2` served both stages. The [launch sequence](https://github.com/promptctl/tmux-control-mode-js/blob/1e03a67f3ef8f6c7014761992e9d9512b63d33b1/src/commands/index.ts#L346-L385) also uses the split path on 3.7. I didn't test that version.

## What already works

With a confirmed window and a fresh connection to the original server, inspect the whole window. A replacement server can reuse every ID. A PID mismatch rules it out, while PID equality alone can't prove continuity indefinitely.

```ts
const { session_id, window_id } = error.created;
const candidates = await panes(fresh, ["-t", `${session_id}:${window_id}`]);
```

I also tested a cooperative program that wrote a unique, caller-chosen value to its own pane option `@editor_run` using `$TMUX_PANE`. On both versions this recovered the correct result after the launch reply was lost.

```ts
// runId is a UUID the editor saved before launching.
const matches = await panes(fresh, ["-a", "-f", `#{==:#{@editor_run},${runId}}`]);
```

The extra `new-window -e` environment variable I tried reached the child but was empty in the corresponding pane listing. A pane option is visible, but a program can fail before tagging itself, and a replacement process can inherit a tag. Linked windows may also give several locations for one pane. **A missing match never establishes that retrying is safe.**

## What the evidence distinguishes

The library can track three outcomes during a launch. The public error currently leaves some of them indistinguishable.

1. **The library hadn't sent the start command.** Retrying the program cannot duplicate this run, though a setup window may need inspection.
2. **The library sent the command without receiving confirmation.** The program may have run. Inspect the original window before considering a retry.
3. **tmux confirmed the start.** Directory setup or the executable can still fail. A fresh connection can recover a retained result with `panes`, `waitForPaneExit()` and `readText({ history: "all" })`.

The distinction worth preserving is between a known setup window and a confirmed job pane. Finding a run after the editor itself restarts is a separate problem because the editor may have lost both IDs.

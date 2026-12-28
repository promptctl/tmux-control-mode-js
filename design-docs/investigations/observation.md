# What can a passive tmux observer promise?

**Publish every distinct fact tmux reports as it arrives.** A picker can
report a session it has just discovered. An overlay can follow the visible
cell through a zoom and back. Neither can reconstruct changes that happened
between identical reports.

These are the limits I found for `tmux-observation-0j6.xfd` on tmux 3.6 and
3.8a at [e1f8f2c](https://github.com/promptctl/tmux-control-mode-js/tree/e1f8f2cf55868391f9301e9c499a8c161638d514).
This investigation changes no API.

| Caller needs | First reliable evidence | Recommendation |
| --- | --- | --- |
| Discover available sessions | A listing with the session ID and name | Use `server.sessions`. Treat the first list as the baseline and later additions as discoveries. |
| Identify each creation | A successful creation receipt for the initiator, or an identified creation notification from an instrumented server | A passive watcher cannot promise this. Keep identified creation separate from discovery. |
| Position an overlay | A covering client's `%layout-change` with the visible layout and zoom flag | Use `pane.visibleBounds` and `window.zoomedPane` immediately. Preserve a reversal even within one transport read. |
| Size a terminal | A report containing the usable width and height for that pane | Use `pane.geometry` as a sample. An exact history would require a source at the point tmux changes usable size. |

## How the evidence was collected

Two control clients attached to `base` on a fresh private socket. One just
recorded tmux output. The other was the library watcher, with a tap before
its parser, [model tracing](../../src/mobx/trace.ts) and public MobX reactions.
An independent CLI client printed creation receipts, session lists and
`pane_width`, `pane_height`, offsets and `window_zoomed_flag` after each action.
For compound commands the print ran **between** the two changes in the same
command list. Both control clients agreed on the direct notices below.

The transport accepted and held outgoing commands, including a probe and
any follow-up queries, while continuing to deliver unsolicited input. Thus
no answer to a new query could reach the model until release. Existing
format subscriptions could still fire. The numbers below compare content
and ordering within each stream. Trace callbacks are deferred, so their
console position relative to a reaction does not measure latency.

## A session can open and close unseen

In both runs `$0 base` and `$1 other` existed before attachment. The initial
listing delivered both. `%session-changed $0 base` identified the watcher's
attachment. Treating either as creation would invent history.

| Initiating client | Direct evidence on both versions | Model and picker |
| --- | --- | --- |
| Create `$2 flash`, list it, remove it, list again | Two `%sessions-changed` notices. The window notices named `@2`. | No listing containing `$2` arrived. No addition or removal. |
| Create and remove `$3 fast` in one command list | The receipt identified `$3`. Both notices were anonymous again. | No `$3` in a model write or reaction. |
| Keep `$4 work` open | An anonymous notice, then a subscription report identifying `$4` | One new session in the picker when that listing arrived. |
| Rename `$4` to `away`, then back to `work` | Two `%session-renamed` notices, each with ID and name | Two direct listing writes and two reactions for the same ID before release. |

The compound case on the bare connection produced these relevant lines.

```text
%unlinked-window-add @3
%sessions-changed
%sessions-changed
%unlinked-window-close @3
```

A window ID can be linked into several sessions. Its number matching a
session ID in this fixture is incidental. The two anonymous notices carry
neither a session ID nor the direction of change. In tmux 3.6,
`control-notify.c` writes the same literal for creation and closure.
[Protocol §§6–7](../../SPEC.md#6-notifications) describe the scope.
[The model](../../src/mobx/notifications.ts) applies a named rename directly.
A faster listing on every hint might discover a surviving session sooner.
Even a listing issued immediately after this compound command would find
neither the short-lived session nor its name.

## Layout and terminal size answer different questions

The initial left cell and terminal were both 50 × 30 in a 100 × 30 window.
In the table, widths are the values **after** each command. Each entry
in the wire columns is one `%layout-change` and one direct model layout
write. The last columns are the actual changes to the observed cell width
before releasing queries. A dash means no change.

| Action and independent result | 3.6 wire | 3.8a wire | 3.6 reaction | 3.8a reaction |
| --- | --- | --- | --- | --- |
| Separate resize, 31 → 50 | 31, 50 | 31, 31, 50, 50 | 31 → 50 | 31 → 50 |
| Compound resize, 31 → 50 | 50, 50 | 31, 31, 50, 50 | — | 31 → 50 |
| Separate zoom and restore, 100 → 50 | 100, 50 | 100, 50 | 100 → 50 | 100 → 50 |
| Compound zoom and restore, 100 → 50 | 50, 50 | 100, 50 | — | 100 → 50 |
| Resize `@1` outside `base`, 31 → 50 | — | — | — | — |
| Same window linked at `base:4`, 31 → 37 | 31, 37 | 31, 31, 37, 37 | 31 → 37 | 31 → 37 |

The independent compound zoom output was identical on both versions.

```text
@0 %0 0,0 100x30 z1
@0 %0 0,0 50x30 z0
```

On 3.6 both compound notifications already described the restored split
with no zoom flag. The 3.6 notification callback in `notify.c` runs later
and `control-notify.c` expands the window's layout at delivery. On 3.8a
the visible tree and flag identified `%0`, then the split. The observer
saw the zoomed pane and its restoration wherever the wire reported both.
The four resize notices on 3.8a were two pairs of identical values.
All four reached the layout feed. Reacting twice kept both real changes.
**No distinct reported layout transition disappeared in MobX in these runs.**

### Why a layout cannot supply usable dimensions

| Action on `%0` | Visible cell | Usable terminal reported by the initiator | Passive evidence |
| --- | --- | --- | --- |
| Set `pane-border-status top` | 50 × 30 | 50 × 29 at (0, 1) | No layout notice. The geometry subscription delivered 50 × 29. |
| Also set `pane-scrollbars on` | 50 × 30 | 49 × 29 at (0, 1) | No layout notice. The geometry subscription delivered 49 × 29. |
| Resize and restore with both enabled | 31 → 50 columns | 30 → 49 columns, 29 rows | Both cell changes arrived immediately. The geometry read after release found 49 × 29. |

The temporary usable width never reached the model in that last case.
[Reconciliation](../../src/mobx/reconcile.ts) publishes the cell first
and requests the missing geometry. [The geometry feed](../../src/mobx/feeds.ts)
uses the four pane fields. Deducing a fixed adjustment from an earlier
sample would be wrong when an option changes silently. See also the
[border-status test](../../tests/integration/window-terminal.test.ts)
and tmux 3.6 `layout.c` and `options.c`.

The primary watcher received no layout for unlinked `@1`, even though
the initiating client proved the reversal. Leaving it at 37 columns
allowed both geometry and layout subscriptions to discover 37. Linking
the same window into `base` made the next reversal directly observable.
An existing [session helper](../../src/mobx/sources.ts) can extend direct
coverage. Opening one for every session adds clients, changes attachment
counts and can affect hooks and session lifetime. It cannot fill a hole
in the reports an attached client receives.

[Format subscriptions](../../SPEC.md#14-subscriptions) check for changes
on a one-second timer. A lasting change may wait for that check plus
delivery. A short reversal may fit entirely between checks. A new read
costs a round trip and reports what is true when it runs. In this fixture
the model held three shared subscriptions (listing, layout and geometry)
and no pane screens. The separate bare recorder was experimental. The
attachment count of `base` went from zero to two and back to zero.

## What another source can add

A **separate** experiment on each version installed indexed hooks on a
private server. Each ran one `display-message -c` targeting the control
client. No shell job was involved. The compound create and close produced
these fields on both versions.

```text
%message H session-created captured=$1/flash/ current=$0/base ...
%message H session-closed captured=$1/flash/ current=$0/base ...
```

In 3.6 `notify.c` copies `hook_session` and `hook_session_name` when
queuing the notification. The ordinary session formats were resolved
later against a surviving session. The captured fields are useful for
an opt-in observer on a server the application controls. Hook selection
depends on the effective options, hooks can be suppressed during another
hook, and the observer can disconnect. Installing one also changes shared
configuration. It needs an owned array slot, one command per delivery
and cleanup of just that slot. A crash can leave it installed. Keep the
default watcher passive. Where the caller creates a session, the direct
`new-session -P -F '#{session_id} #{session_name}'` reply already names it.

`after-resize-pane` observed 31 and 50 in the compound case on **both**
versions. It also fired for a request that left the width at 50. The
`window-layout-changed` hook expanded only the final 50 each time. Neither
hook reported the border or scrollbar changes. Command hooks can explain
a command an application controls. They cannot cover every affected pane
or every cause of a size change.

An exact stream would need an identified record from tmux for each
usable-size change before later changes overwrite it. A process in the
pane can observe the size its PTY receives, which is another useful
contract. In 3.6 `window.c` queues logical size changes and
`server-client.c` can combine them before the PTY update. Polling faster,
adding helper clients or changing MobX transactions cannot recover those
missing intermediate values.

## Reproduce

Run from the repository root after installing project dependencies.
Use the same tmux binary for the commands and both watchers by putting
its directory first on `PATH`. Run once per version. The second invocation
uses a fresh socket for the hook experiment. Both fixtures use empty
configuration, private directories and short-lived commands.

```sh
pnpm run build
probe=$(sed -n '/^```js$/,/^```$/p' design-docs/investigations/observation.md | sed '1d;$d')
printf '%s\n' "$probe" | env -u HOOKS node --input-type=module
printf '%s\n' "$probe" | HOOKS=1 node --input-type=module
```

Duplicate counts and the placement of timer reports can vary. Check
the actual wire and the independent print for each action. The short
waits separate the observations and do not define a latency guarantee.

<details>
<summary>Private fixture and trace recorder</summary>

```js
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { reaction, when } from "mobx";
import { spawnTmux } from "./dist/transport/spawn.js";
import { watchServerArgs, watchServerOptions } from "./dist/watch-server.js";
import { TmuxClient } from "./dist/client.js";
import { ServerModel } from "./dist/mobx/server.js";

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const dir = mkdtempSync("/tmp/obs-proof-");
const opts = { socketPath: dir + "/s", env: process.env };
const tm = (...args) => execFileSync("tmux", ["-S", opts.socketPath, "-f", "/dev/null", ...args],
  { encoding: "utf8", timeout: 5000 }).trim();
const start = name => ["new-session", "-dP", "-F", "#{session_id} #{session_name}",
  "-s", name, "-x", "100", "-y", "30", "exec sleep 120"];
const sessions = () => tm("list-sessions", "-F", "#{session_id} #{session_name} #{session_attached}");
const show = id => ["display-message", "-pt", "%" + id,
  "#{window_id} #{pane_id} #{pane_left},#{pane_top} #{pane_width}x#{pane_height} z#{window_zoomed_flag}"];
const width = (x, id = 0) => ["resize-pane", "-t", "%" + id, "-x", String(x)];
const zoom = ["resize-pane", "-Z", "-t", "%0"];
const open = () => spawnTmux(watchServerArgs("base"), opts);
const log = console.log;
function tap(tag) {
  let partial = "";
  return chunk => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const line of lines)
      if (/^%(layout-change|session|unlinked|window-|subscription|exit|message)/.test(line))
        log(tag, line);
  };
}
async function hooks() {
  await delay(200);
  const dest = tm("list-clients", "-F", "#{client_name}");
  if (!/^client-\d+$/.test(dest)) throw Error("Expected one control client");
  const names = ["session-created", "session-closed", "after-resize-pane", "window-layout-changed"];
  try {
    for (const name of names) {
      tm("set-hook", "-g", name + "[994]", "display-message -c " + dest +
        " 'H #{hook} captured=#{hook_session}/#{hook_session_name}/#{hook_window}" +
        " current=#{session_id}/#{session_name} #{pane_id} #{pane_width}x#{pane_height} z#{window_zoomed_flag}'");
    }
    for (const args of [
      [...start("flash"), ";", "kill-session", "-t", "=flash"],
      [...width(31), ";", ...show(0), ";", ...width(50), ";", ...show(0)],
      [...width(50), ";", ...show(0)],
      [...zoom, ";", ...show(0), ";", ...zoom, ";", ...show(0)],
      ["set-option", "-w", "-t", "@0", "pane-border-status", "top", ";", ...show(0)],
      ["set-option", "-w", "-t", "@0", "pane-scrollbars", "on", ";", ...show(0)],
    ]) {
      log("truth", tm(...args));
      await delay(150);
    }
  } finally {
    for (const name of names) tm("set-hook", "-gu", name + "[994]");
  }
}

const stop = [];
let bare, model, queue;
async function probe() {
  log("fixture", opts.socketPath, tm("-V"));
  for (const name of process.env.HOOKS ? ["base"] : ["base", "other"]) {
    log(tm(...start(name)));
    tm("split-window", "-dh", "-l", "49", "-t", name, "exec sleep 120");
  }
  bare = open();
  bare.onData(tap("bare"));
  if (process.env.HOOKS) return hooks();
  log(sessions(), tm(...show(0)), tm(...show(2)));
  const wire = open(), record = tap("model wire");
  const client = new TmuxClient({
    send(line) {
      if (!queue) return wire.send(line);
      queue.push(line);
      return { ok: true };
    },
    onData: cb => wire.onData(chunk => { record(chunk); cb(chunk); }),
    onClose: cb => wire.onClose(cb),
    close: () => wire.close(),
  }, watchServerOptions);
  model = new ServerModel(client, opts);
  stop.push(model.onTrace(e => {
    if (["notification", "report"].includes(e.event)) log(e.event, e.feed, e.id, e.outcome);
    if (e.event === "reply" && e.read) log("read", e.request.feed, e.read);
    if (e.event === "line") log("ask", e.requests.map(r => r.operation + "/" + r.feed));
  }));
  const track = (k, get) => stop.push(reaction(get, v => log("reaction", k, v), { fireImmediately: true }));
  track("sessions", () => model.sessions?.map(s => s.id + "=" + s.name).join(","));
  for (const i of [0, 2]) {
    track("cell" + i, () => model.pane(i)?.visibleBounds);
    track("size" + i, () => model.pane(i)?.geometry);
    track("zoom" + i, () => model.pane(i)?.window?.zoomedPane?.id);
  }
  const until = predicate => when(predicate, { timeout: 6000 });
  await until(() => [0, 2].every(i => model.pane(i)?.geometry && model.pane(i)?.visibleBounds));
  await delay(1150);
  log("connected", sessions());

  async function gate(label, run) {
    log("\n--", label);
    queue = [];
    run();
    const barrier = client.execute("display-message -p '#{version}'");
    await delay(120);
    log("release", queue.length);
    const pending = queue;
    queue = undefined;
    for (const line of pending) wire.send(line);
    await barrier;
    await delay(85);
  }
  const pair = (label, a, b, id = 0, compound = false) => gate(label, () => {
    if (compound) log("truth", tm(...a, ";", ...show(id), ";", ...b, ";", ...show(id)));
    else for (const action of [a, b]) {
      tm(...action);
      log("truth", tm(...show(id)));
    }
  });
  await gate("short", () => {
    log("created", tm(...start("flash")), sessions());
    tm("kill-session", "-t", "=flash");
    log(sessions());
  });
  await gate("compound session", () => log("created", tm(...start("fast"), ";", "kill-session", "-t", "=fast")));
  log("persistent", tm(...start("work")));
  await until(() => model.session(4)?.name === "work");
  await gate("renames", () => {
    for (const name of ["away", "work"]) tm("rename-session", "-t", "$4", name);
  });
  await pair("resize", width(31), width(50));
  await pair("compound resize", width(31), width(50), 0, true);
  await pair("zoom", zoom, zoom);
  await pair("compound zoom", zoom, zoom, 0, true);

  const opt = (k, v) => ["set-option", "-w", "-t", "@0", k, v];
  for (const [k, v] of [["pane-border-status", "top"], ["pane-scrollbars", "on"]]) {
    await gate(k, () => { tm(...opt(k, v)); log("truth", tm(...show(0))); });
    await delay(1150);
  }
  await pair("decorated", width(31), width(50));
  await pair("unlinked", width(31, 2), width(50, 2), 2);
  log("-- sustained unlinked");
  tm(...width(37, 2));
  log("truth", tm(...show(2)));
  await until(() => model.pane(2)?.geometry?.width === 37 && model.pane(2)?.visibleBounds?.cols === 37);
  log("-- link");
  tm("link-window", "-d", "-s", "@1", "-t", "base:4");
  await until(() => model.session(0)?.windows?.some(l => l.window.id === 1));
  await pair("linked", width(31, 2), width(37, 2), 2);
  log("done", sessions(), model.held, [...model.failures]);
}

try {
  await probe();
} finally {
  for (const release of stop) release();
  model?.dispose();
  bare?.close();
  await delay(200);
  log("detached", sessions());
  for (const id of sessions().split("\n").map(line => line.split(" ")[0]))
    tm("kill-session", "-t", id);
  rmSync(opts.socketPath, { force: true });
  rmdirSync(dir);
}
```

</details>

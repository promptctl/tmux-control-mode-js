# tmux-control-mode-js

Find the work running in tmux, launch programs and follow their output
from TypeScript or JavaScript. The library uses tmux's sessions, windows
and panes. A selected pane stays tied to the server where you found it,
even if the user switches focus.

Node.js 20+, tmux 3.2+, ESM. The core has no runtime dependencies.
[Launching a pane with a retained exit](#opening-a-window-in-a-session)
requires tmux 3.6+.

```sh
npm install @promptctl/tmux-control-mode-js
# For the MobX examples
npm install mobx@7 @xterm/headless@6
```

Upgrading from 0.7? [The package root and observable values changed in
0.8](#migrating-from-07).

For a live application, observe the property that drives the UI. This
example follows the visible cell of the active pane on the attached
session. A zoom and an immediate restore both reach the observer.

```js
import { watchServer, watchValue } from "@promptctl/tmux-control-mode-js/mobx";

const server = watchServer();
const stop = watchValue(
  () => server.ownSession?.currentWindow?.activePane?.visibleBounds,
  bounds => console.log(bounds),
  () => console.log("No visible cell"),
);
process.once("SIGINT", () => {
  stop();
  server.dispose();
});
```

For a script that takes a single inventory and exits, use the package root.
With a tmux session already running, try this in a `.mjs` file.

```js
import { connect } from "@promptctl/tmux-control-mode-js";

const tmux = await connect();
try {
  console.table(await tmux.panes(), [
    "session_id", "window_index", "window_id", "pane_id", "pane_current_command",
  ]);
} finally {
  tmux.close();
}
```

The table shows one row per pane location. If two sessions share a window,
you'll see the same pane ID in both. Keep the [pane the user selected](#keep-a-selected-pane)
to read its text or act on that location later.

[Observe tmux with MobX](#observe-tmux-with-mobx) · [Launch a program](#opening-a-window-in-a-session) ·
[Follow a pane](#follow-a-pane-in-another-session) ·
[Structured listings](#structured-listings) · [Notifications](#notifications-and-output) ·
[Run a command](#run-a-command) · [Migrating from 0.7](#migrating-from-07)

## Connecting

`connect()` resolves after tmux accepts the attach. With no options, tmux
chooses the server and session as it would for `tmux attach-session` in the
same environment. You can specify either or both.

```ts
const tmux = await connect({ socketName: "default", session: "=work" });
```

- `session` is a native `attach-session -t` target. Use `"=work"` for an
  exact name or `"$1"` for a session ID.
- Use `socketName` for `tmux -L` or `socketPath` for `tmux -S`.
  For example, `socketName: "cell.sock"` selects a named server in the
  tmux socket directory. `socketPath: "cell.sock"` selects a file in the
  working directory. **When upgrading from 0.15, change named sockets
  to `socketName` before connecting.** Paths containing `/` keep their meaning.
- `tmuxPath` chooses the executable. `env` supplies the child environment
  in place of the default `process.env`.
- If tmux does not answer within 10 seconds, the client releases the pending
  attachment and `connect()` rejects with `TmuxStartupTimeoutError`.
- `signal` cancels a pending attach. For example, use
  `connect({ signal: AbortSignal.timeout(5_000) })` to wait up to five seconds.
  Cancellation rejects with the signal's reason and closes the pending client.
  If already canceled, nothing starts. After connection, use `close()` to detach.
- The client attaches to an existing session. A missing server or failed
  attach rejects with the diagnostic. The client uses `-N` to avoid starting
  a server, `-E` to leave the session environment alone and `ignore-size` to
  stay out of window sizing.
- tmux still counts this client in `list-clients` and `session_attached`.
  Attaching can run hooks, clear current-window alerts and change which
  session a later `tmux attach` chooses.

The caller owns the connection. Use `close()` in `finally` to release its
subscriptions and detach. It leaves sessions, windows and processes to tmux.
After tmux announces `%exit`, the client refuses new commands. With
`wait-exit`, an earlier command can still finish. Calling `close()` releases
the control process and rejects any commands still awaiting their answers.
Examples that use `tmux` below assume a connected client inside that lifetime.

## Observe tmux with MobX

`watchServer()` owns a watcher and needs `mobx` 7 and `@xterm/headless` 6.
It accepts the same server and `session` options as `connect`.
Use `watchServer({ session: "=work" })` for an exact name. The watcher
requests pane output on demand and asks tmux to switch sessions when its
attached session ends. Dispose it to release its attachments.

For a session picker, read the current sessions inside a MobX reaction.
This example returns a function to call when the picker closes.

```js
import { watchServer, watchValue } from "@promptctl/tmux-control-mode-js/mobx";

export function watchSessionPicker(render) {
  const server = watchServer();
  const stop = watchValue(
    () => server.sessions?.map(s => ({ id: s.id, name: s.name })),
    render,
  );
  return () => {
    stop();
    server.dispose();
  };
}
```

The picker reacts to a change in membership, order or names. A named
session can appear before the initial list completes. Observe
`server.observation("sessions")` if you need to distinguish a partial
list from a complete one. A pane
switch leaves it alone. A rename and reversal still deliver both names.
A session notification can identify a session before its window links
arrive. Likewise, a window-add notice supplies an ID before the window's
links and active pane are known. Closing a link can leave the same window
open in other sessions. A bare `%sessions-changed` gives no identity.
The model requests the missing listing and cannot identify sessions that
vanish between samples.

`watchValue` is a MobX reaction that calls your function with the first
available value and each change. It passes through `false`, `0`, empty text
and empty lists. An optional third callback runs when the value is
unavailable, including at startup. You can also use MobX reactions or
computed values directly on the same properties.

When a client changes sessions, the observed session changes immediately.
Its previous offset no longer applies, so placement on that terminal can
follow in a separate update. A pane-mode notice identifies the pane
without naming its new mode. The watcher reads the mode if observed.

### Follow a pane through zoom and resize

Attach a reaction to the pane's visible layout cell. In this example,
`server` is the watcher above and `pane` is a pane selected from its model.

```js
import { watchValue } from "@promptctl/tmux-control-mode-js/mobx";

const stop = watchValue(
  () => pane.visibleBounds,
  bounds => overlay.move(bounds.x, bounds.y, bounds.cols, bounds.rows),
  () => overlay.hide(),
);
// Call stop() when the overlay closes.
```

`visibleBounds` is relative to the window. Observe `window.zoomedPane` for
the pane filling it or `window.zoomed` for the flag. For the usable
terminal inside borders and scrollbars, use `pane.geometry`. An old
measurement expires on a new layout. The new measurement can arrive later.

A valid layout notice updates zoom and visible cells together, before any
follow-up read. Separate notifications reach reactions in delivery order
even when they share a transport read. A zoom followed by a restore can
produce two changes before the next paint. The application decides when
to draw. Low-level `wrapBatches` wrappers also run per delivery step.

The primary watcher receives layout notices for windows linked to its
session. A helper already watching another session's content can deliver
its layouts too. Observing bounds alone opens no extra attachment. Other
windows rely on format samples, which can miss short-lived changes.
A sample can identify a pane and supply its bounds before the next
listing supplies its position in the pane list. If the pane moves, its
old window stops reporting it as zoomed while awaiting a new layout.
Each connection has its own order. The model cannot reconstruct changes
tmux never reported. See [notification coverage](#notifications-and-output)
and the [design rationale](DIRECTION.md#observe-tmux-with-mobx).

### Why is a value unavailable?

Optional MobX properties use `undefined` for a missing value. This includes
a hidden pane's bounds, a split window's zoomed pane, and an exit while a
process is running. Code that previously checked for `null` on these
properties should use `undefined`. To distinguish a known absence from an
unanswered read, observe coverage separately.

```js
const stopHealth = watchValue(
  () => pane.observation("visibleBounds"),
  state => {
    if (state.status === "interrupted") showError(state.error);
    else showStatus(state.status);
  },
);
```

| Status | What it means for this pane |
| --- | --- |
| `waiting` | The watcher still needs information. |
| `live` | A visible cell is available. |
| `absent` | Zoom hides the pane or the pane has no tiled cell. |
| `gone` | The listing confirmed that the pane disappeared. |
| `interrupted` | The connection or a required source failed. The error is on this state. |

Observing health alone requests the relevant data. For example, use
`server.observation("sessions")` for the picker, `pane.observation("exit")`
for a retained result or `client.observation("tty")` for a terminal path.
Keep the pane reference to see `gone` after removal. A new lookup by ID
then returns `undefined`. For the screen, `pane.preview` already combines
coverage with the current rows.

The model retains previously reported facts through a failed membership
read. An overlay can still use the last reported bounds. Observe health
as well if the UI needs to mark that coverage as interrupted.

For a custom tmux option, observe `pane.variable("@project")` directly.
For every notice on the primary attachment, including a change with no
new value, use `const stop = server.on("sessions-changed", refreshBadge)`.
Call `stop()` to unsubscribe. Notifications have the same decoded payloads
as [script notifications](#notifications-and-output). Observing a property
deduplicates identical values.

### What does observation cost?

The picker and overlay share the server listing. To discover links across
sessions, tmux walks sessions, windows and panes. An overlay adds a layout
subscription for the observed windows. tmux visits window links across
sessions and expands the requested layouts for matching IDs. Only a zoomed
window needs a second layout to identify its visible pane.

In the two-pane example, a picker and two observers of the same bounds
use two subscriptions and two initial reads in total. They request no
screen capture or pane output. Removing the first observer changes
nothing upstream. Removing the second releases the layout subscription.
Closing the picker then releases the listing. Use `server.onTrace` to follow
requests and replies.

### Act on a background pane

A window can be linked into two sessions. While rendering a picker, keep
the link from `session.windows` with each pane from `link.window.panes`.
Capture the choice before waiting for confirmation.

```js
async function removeFromSession(link, pane, confirm) {
  const saved = link.location(pane);
  if (!saved) throw new Error("The selection is no longer available");
  if (await confirm(await saved.readText())) await saved.unlinkWindow();
}
```

`location` checks the current model without opening another client or
issuing a command. It returns a `PaneTarget` bound to the original watcher,
session, window index, window and pane. Changing focus leaves it intact.
A read can follow the same window after renumbering. Unlinking checks the
original slot and refuses an ambiguous or replaced link. Keep the watcher
open through the action. A saved target needs no cleanup of its own.

For a shortcut, read `server.focus` and save `focus.location` when
`focus.kind === "client"`.
This `PaneTarget` is available only when the model can identify the
exact link. A pane switch within that window updates the target even
while the terminal's new scroll offset is unknown. If a link changes,
the watcher waits for confirmation of that window's slots before
issuing another target for it. A saved target supports the same actions,
launch and preview as a listed pane, without the listing's process fields.
Save it before opening a prompt so that
`await saved.sendOnly(answer, { enter: true })`
still addresses the chosen pane after focus moves.

### Run a test and share the result

Here `work` and `review` are sessions chosen from `server.sessions`.
The editor supplies the checkout, the overlay and the decision about
when to remove the review link. The library uses the original watcher
throughout. This example uses tmux 3.6 or later.

```js
const job = await work.launch({
  directory: checkout,
  command: ["node", "--test"],
});
const stop = watchValue(
  () => server.pane(job)?.visibleBounds,
  bounds => overlay.move(bounds),
  () => overlay.hide(),
);
try {
  const shared = await review.linkWindow(job);
  try {
    const result = await job.waitForPaneExit();
    await showResult(result, await job.readText({ history: "all" }));
  } finally {
    await shared.unlinkWindow();
  }
} finally {
  stop();
}
```

`server.pane(job)` follows the live pane by identity as soon as it is
listed. The saved `job` and `shared` remain bound to their respective
locations. A different watcher cannot resolve either selection, even if
its IDs match. Linking shares the whole window. The checked operation
requires a destination with no existing link to the window and no other
group members. The library picks the first free index from the destination’s
`base-index`. tmux refuses the link if another window takes that slot first.
The current window stays selected. If tmux confirms the link and the
connection then closes before the call completes, `WindowLinkError.created`
identifies the destination slot. Check it before retrying.

### Tell a quiet pane from an interrupted preview

Keep the MobX `pane` you selected. If it disappears, a new lookup by ID
returns `undefined`. The saved pane can still tell you what happened.

```js
import { reaction } from "mobx";

function showPreview(pane, view) {
  return reaction(
    () => pane.preview,
    preview => {
      switch (preview.status) {
        case "waiting": return view.showMessage("Waiting for a picture");
        case "live": return view.draw(preview.rows);
        case "gone": return view.showMessage("Pane closed");
        case "interrupted": return view.showMessage(preview.error.message);
      }
    },
    { fireImmediately: true },
  );
}

const stop = showPreview(pane, view);
// When the preview closes
stop();
```

A quiet screen stays live. Only `live` supplies rows. A pause withdraws
the picture immediately. After output resumes, a fresh capture restores
it. Screen rows are a sample, so changes during the gap can be lost.

Observers share a screen with `pane.content.screen`. Watching another
session can open a shared helper client. If attachment fails or the
helper disconnects, the preview reports the reason even while
`server.connection` stays ready. To retry, release the last observer of
that helper and observe again. If the primary connection ends, open a
new watcher. Call `server.dispose()` when finished with the watcher.

## Run a command

Use `exec(line)` for one trusted line of tmux syntax, without the leading
executable. Use `exec(words)` for one command with separate arguments.

```ts
import type { Client } from "@promptctl/tmux-control-mode-js";

async function paste(tmux: Client, target: string, text: string) {
  return tmux.exec(["send-keys", "-t", target, "-l", "--", text]);
}

const names = await tmux.exec("list-sessions -F '#{session_name}'");
```

Both forms return UTF-8 text lines, including blank rows and surrounding
spaces. A successful command with no output returns `[]`. Arguments can
contain spaces, quotes and newlines. A NUL cannot travel in a tmux command.

Word boundaries are preserved through tmux's command parser. The command
still decides what each argument means. For example, `send-keys -l` sends
literal text and honors `synchronize-panes`, `rename-window` expands `#S`,
and a shell command still runs through a shell.

Use targets like `%2`, `@3` and `$1` directly. An ID belongs to a server,
and tmux resolves it on the connection that runs the command.
`select-pane -t %2` selects a pane in its window. To move a particular
terminal to a destination, choose that client and use
`switch-client -E -c client-name -t destination`. The `-E` applies to this
switch separately from the initial attach.

### What happened when a command failed?

| Outcome | What you know |
| --- | --- |
| `TmuxInvalidCommandError` | The client refused an empty line, a line containing a newline or NUL, or invalid subscription arguments before sending. |
| `TransportSendError` | The transport refused the command before sending it. |
| `TmuxCommandError` | tmux reported an error. `error.output` holds the decoded diagnostic lines. `error.response` contains the protocol reply. |
| `TransportClosedError` | The connection ended. A command already handed to the transport may have run. `error.reason` carries the reason when available. |
| `TmuxProtocolError` | A damaged or ambiguous reply boundary left the outcome uncertain. |
| `TmuxReplyFormatError` | A successful reply could not be read in the expected format. |

A line such as `set-option -g @result ready ; has-session -t =missing` can
change the option and then fail. Successful compound lines return the combined
output in order. On failure you get the failing command's diagnostic. The
client never replays the line. Inspect the original server before retrying a
mutation whose reply was lost.

tmux queues commands on this connection. A slow command can delay later
ones even while output keeps arriving. A timeout can bound how long you
wait, but it cannot cancel a command already sent to tmux.

Only lines inside command reply blocks belong to `exec`. For example, output
from `run-shell` can arrive separately as an `unguarded-line` event on the
protocol client. tmux gives raw lines no escaping. A line equal to the
reply terminator can end a block early. Prefer `rows` for free-form fields.

## Structured listings

A project picker can ask tmux to filter by a user option and choose its own
field names. Here `@project` is a tag from the user's tmux configuration.

```ts
const projects = await tmux.rows(
  ["list-panes", "-a", "-f", "#{@project}"],
  {
    project: "#{@project}",
    directory: "#{pane_current_path}",
    session: "#{session_id}",
    index: "#{window_index}",
    pane: "#{pane_id}",
    state: "#{?pane_dead,exited,running}",
    status: "#{pane_dead_status}",
  },
);
console.table(projects);
```

A client inspector can use the same API without knowing anything about panes.

```ts
const clients = await tmux.rows(["list-clients"], {
  name: "#{client_name}",
  pid: "#{client_pid}",
  session: "#{session_name}",
  flags: "#{client_flags}",
});
console.table(clients);
```

Supply one listing that accepts a final `-F`. `rows` adds that format, handles
tabs, newlines and backslashes inside fields, and rejects a malformed result
as a whole. TypeScript infers the keys. All values are strings, so a status
of `"0"` is distinct from `""`. If nothing matches, you get `[]`. If you
already have the `-F` you want, keep it and use `exec` for text lines.

## Notifications and output

`on` uses tmux notification names without the leading percent sign. Each
registration returns its own unsubscribe function. Notifications describe
what tmux sends this client. In particular, listing panes across the server
doesn't subscribe you to output from other sessions.

```ts
import type { Notifications } from "@promptctl/tmux-control-mode-js";

function receive({ pane_id, data }: Notifications["output"]) {
  console.log(pane_id, data.byteLength, "bytes");
}

const stop = [
  tmux.on("output", receive),
  tmux.on("extended-output", receive),
  tmux.on("gap", ({ pane_id }) => console.warn("Output interrupted", pane_id ?? "all panes")),
  tmux.on("window-renamed", ({ window_id, window_name }) => console.log(window_id, window_name)),
  tmux.on("exit", ({ reason }) => console.warn("Disconnected", reason)),
];

try {
  // Watch the attached session for ten seconds.
  await new Promise(resolve => setTimeout(resolve, 10_000));
} finally {
  for (const unsubscribe of stop) unsubscribe();
}
```

- `output` delivers a `Uint8Array`. With `pause-after`, tmux sends
  `extended-output` instead, with an additional `age` in milliseconds.
  Register for both if the flag can change. Each listener owns its bytes.
- A chunk can end halfway through a UTF-8 character or terminal escape.
  Keep decoder state per pane. On `gap` discard unfinished data for
  `pane_id`, or for every pane when the ID is absent.
- `gap` marks known interruptions, including a tmux pause, a successful
  direct `refresh-client -A` or `-f` that disables output, and a change of
  attached session. Send flow controls separately when tracking gaps.
  Mixed lists, hooks, aliases and indirect commands can interrupt
  output without a report. A fresh capture can restore a screen. Missing
  log bytes are lost.
- `exit` reports a disconnect. tmux sometimes gives no reason. Calling
  `close()` yourself releases listeners first. Use `pane.waitForPaneExit()`
  for the process inside a pane.

### Watch a format on this connection

```ts
const watch = tmux.watchFormat({ target: "%0", format: "#{@state}" }, state => {
  if (state.status === "value") console.log(state.value);
  else if (state.status === "error") console.error(state.error);
  else console.log(state.status);
});
// When the panel closes
await watch.dispose();
```

Use a pane ID or window ID to watch one resource. Omit `target` for the
active context. tmux samples [format subscriptions](SPEC.md#14-subscriptions)
about once a second. The watch delivers each report as it arrives. A change
that reverses between samples can go unreported.

Use `%*` for all panes or `@*` for all windows in the attached session.
Each group uses one native subscription. This example identifies the pane
even when several panes have the same title.

```ts
const titles = tmux.watchFormat({ target: "%*", format: "#{pane_title}" }, state => {
  if (state.status === "value") console.log(state.report.paneId, state.value);
});
// When the panel closes
await titles.dispose();
```

For window reports, use `state.report.windowId` and `state.report.windowIndex`.
The same targets work with `watchFormat(connection, query, listener)` from
`/browser`. A one-time `readFormat` accepts only a single ID or the active
context.

The watch borrows your client. It never switches sessions or opens a
second client. `loading` means registration is in progress. `ready` means
tmux accepted the subscription and a value may follow. An empty string is
a value. An individual target outside the attached session is `unavailable`.
A lost connection reports `waiting` with its connection state.

## Keep a selected pane

Use `tmux.panes()` when someone picks a location and acts on it later. Here
the application supplies a `choose` dialog and the library reads the
diagnostics of the retained failure the user selected.

```ts
import type { Client, PaneSnapshot } from "@promptctl/tmux-control-mode-js";

async function reviewFailure(
  tmux: Client,
  choose: (matches: readonly PaneSnapshot[]) => Promise<PaneSnapshot | undefined>,
) {
  const failures = (await tmux.panes()).filter(({ exit }) =>
    exit?.kind === "signal" || (exit?.kind === "status" && exit.status !== 0)
  );
  const selected = await choose(failures);
  if (selected) return selected.readText({ history: "all" });
}
```

Each `PaneSnapshot` describes the state of one location. It holds `session_id`,
`window_id`, `pane_id`, numeric `window_index`, `pane_current_path`,
`pane_current_command`, `process` and `exit`. The process state is `running`
(with a PID), `empty` or `dead`. A terminal can close before tmux reports
the exit. A missing path or exit is `undefined`. The command
keeps the text tmux reports, including an empty string. Linked windows give you one result per
link, including multiple slots in one session.

To label the choices yourself, pass the arguments to `list-panes` and
a map of extra formats. Your `choose` function can return the selected
object directly, even after another project takes focus.

```ts
const choices = await tmux.panes(["-a", "-f", "#{@project}"], {
  project: "#{@project}",
  label: "#S:#I.#P #{pane_current_command}",
});
const selected = await choose(choices, p => p.fields.project + " " + p.fields.label);
if (selected) {
  const text = await selected.readText({ history: "all" });
  if (await confirmRemoval(text)) await selected.unlinkWindow();
}
```

Omitting the arguments lists all panes (`-a`). Passing `[]` lists the
current window. Supply targets and filters just as in tmux and leave
`-F` to the library. Extra fields are strings from the **same reply**
as the location. They describe that moment. Actions do not recheck
your filter or tags. Use `rows` for plain records.

Keep the original object and call its methods on it. They use the issuing
connection and check the location when they act. A copy or JSON round trip
loses the binding. After disconnecting, discover the panes again on the new
connection. A different server can reuse every ID.

- `await pane.readText()` reads the visible pane, joining soft wraps.
  Pass `{ joinWrapped: false }` to keep physical row boundaries.
  Use `{ history: 100 }` to include up to 100 preceding physical rows, or
  `{ history: "all" }` for all available scrollback. This read can follow a
  window across renumbering. It rejects if the pane moved to another window
  or the window left the selected session.
- `await pane.sendOnly("yes", { enter: true })` sends literal UTF-8 and a
  carriage return. It refuses synchronized panes, copy mode and panes that
  cannot accept input. Empty text without Enter skips the target check.
  Success means tmux accepted the input. Read the response to see what
  the application did. Like reading text, input and exit checks follow
  the pane through window renumbering in its session. A pane can host a
  new process or prompt between inspection and input.
- `await pane.unlinkWindow()` removes the selected **window link**. It
  refuses a stale slot, multiple links to that window in the session,
  a change to another group member or removal of the last link. Removing
  a session's only window can end the session. The window survives
  through its other links. If someone removes a link and recreates
  the same window at the same index, tmux gives both links the same
  identity. A saved selection cannot prove who owns that link.

Use `PaneActionError.reason` to handle `input-refused`, `link-refused` or `unlink-refused`.
Each guard checks the target and acts in one tmux command. Its refusal
does not identify which condition failed. A later query could describe
a different situation. An exit wait can also report `unresolved` when
the inspected location doesn't match, or `exit-unavailable` when tmux
has no retained outcome. Command errors retain tmux's own diagnostic.

For a checked review link, use [`review.linkWindow(job)`](#run-a-test-and-share-the-result)
on the observed session. The native tmux command has broader semantics.
It can link the **whole window** into the destination and any sessions
in its group. For example, this script already knows its destination ID
on this connection.

```ts
await tmux.exec(["link-window", "-d", "-s", pane.window_id, "-t", "$1:"]);
```

Pick the new link from `await tmux.panes()` to remove it later.
`kill-window` removes the window everywhere.

## Opening a window in a session

When a program must run in a particular checkout and you need its exit even
if it finishes immediately, use `tmux.launch`. It opens a background window
and returns the same kind of `PaneSnapshot` as discovery.

```ts
import { PaneLaunchError } from "@promptctl/tmux-control-mode-js";

try {
  const pane = await tmux.launch({
    session: "=work",
    directory: "/home/me/project",
    command: ["node", "--test", "tests/cost $5.test.js"],
  });
  const exit = await pane.waitForPaneExit({ signal: AbortSignal.timeout(120_000) });
  console.log(exit, await pane.readText({ history: "all" }));
} catch (error) {
  if (error instanceof PaneLaunchError) {
    console.error("Check the created window on this server", error.created, error.cause);
  }
  throw error;
}
```

If the user already chose a pane, launch on its original server in
its session, even after switching projects. Supply the checkout yourself.

```ts
const job = await selected.launch({
  directory: "/home/me/project",
  command: ["node", "--test"],
});
```

This form needs the original connection and session. It creates a new
window independently of the selected pane's process and window link.

**Launch and exit are separate outcomes.** Pass an absolute directory
and a nonempty array containing a program and its literal arguments.
The program uses the selected session's environment. A relative directory
rejects before creation. If the directory is missing, the requested program
never starts. The retained pane has a nonzero exit and the directory
diagnostic. Native `new-window -c` can silently fall back to another directory.

`waitForPaneExit` checks for a retained exit and waits while the process
runs. It returns `{ kind: "status", status: 0 }` for success, a nonzero
status for failure or `{ kind: "signal", signal }` for a signal. Losing the
location, unavailable exit evidence or a disconnect can reject the wait.
Aborting stops only that wait. The snapshot's `exit` stays as it was at
discovery. Respawning a pane can replace the process and its exit evidence.
Scrollback is bounded by tmux's `history-limit`.

**The caller owns the retained window**, including after a successful run,
a canceled wait or closing the client. This example leaves it for inspection.
If setup fails after confirmed creation, `PaneLaunchError.created` carries
`session_id`, `window_id` and `pane_id` on the original server. The window
may already be gone or the process may be running. Check before cleanup.
If tmux reports success but its reply identifies no unique window and
pane pair, inspect the session before retrying. A retry could launch the
program twice.
A lost creation reply can leave a window behind without a receipt.

## Follow a pane in another session

Discovery and one-time reads use your existing connection. A live text
preview opens its own client in the chosen session and verifies that it
reached the original server. Use the result of `tmux.panes()`, a launch, or a saved MobX location.

```ts
import { followPane } from "@promptctl/tmux-control-mode-js/pane-text";
import type { PaneTarget } from "@promptctl/tmux-control-mode-js";

async function preview(pane: PaneTarget, dismissed: Promise<void>) {
  const view = await followPane(pane, state => {
    if (state.status === "live") console.log(state.rows.join("\n"));
    else if (state.status === "error") console.error(state.phase, state.cause);
    else console.log(state.status);
  });
  try {
    await dismissed;
  } finally {
    view.dispose();
  }
}
```

Keep the original client open through setup. The check compares live server
PIDs, so the launcher must stay on the same host and in the same PID
namespace. The extra client counts as an attach and stays out of sizing.
The preview releases it on setup failure or disposal. Disposing leaves
the original connection and the pane running.

A setup failure rejects with `PanePreviewError` from `/pane-text`.
Its `state.status` tells you whether the location is `gone`, the watcher
is `disconnected` (with `state.connection`), or an `error` occurred (with
`state.phase` and `state.cause`). Invalid arguments still throw ordinary
type or range errors.

Wait for `live` before using the sampled physical rows. Intermediate
pictures can be skipped. While `acquiring`, earlier rows are stale.
Losing the selected slot ends the view with `gone` even if the same
window survives at another index. Connection loss ends it with
`disconnected`.

For a build monitor, give that same attachment both handlers.

```ts
const view = await followPane(pane, {
  onText: render,
  onLine: ({ line }) => console.log(line),
  onGap: () => console.warn("Output interrupted"),
});
// When the monitor closes
view.dispose();
```

A preview samples the screen. Lines come from new output only. If you
attach mid-line, `onLine` receives the part you observed. A gap discards
the interrupted fragment, calls `onGap` and starts the next line with the
first new bytes. A session switch breaks continuity even if the same pane
is still visible. Disposing the view delivers any remaining partial line.

Two text viewers of the same pane on one borrowed connection share the
screen capture and pane subscription. Each viewer still verifies its own
location and receives only its own line history. If output has changed,
a new viewer waits for the updated picture. For a pane outside the
attached session, `watchPaneText` reports `snapshot-only`. A later viewer
requests a fresh picture because this connection receives no output
from that pane.

## Compatibility

The [tmux version requirements](src/tmux-compat.ts) apply to the running
server. `tmux.launch` rejects with `UnsupportedTmuxVersionError` for an
older server or `UnrecognizedTmuxVersionError` for an unfamiliar version
string before creating a window. `exec` sends your native command without
a version check.

- **3.2** introduced format subscriptions, pane flow control and
  `%client-detached`. On 3.2, `refresh-client -l` can disconnect the client.
- **3.3+** supports per-window client sizes. On 3.2 use
  `{ window: "tmux", font: 14, fit: "both" }` for the window terminal.
- **3.4+** supports the MobX server model, paste buffer notifications,
  `%message` and `%config-error`. `refresh-client -r` needs **3.5+**.
- **3.6+** supports `tmux.launch`. On **3.6 and 3.7**, tmux needs room for
  a temporary vertical split. Retention is set on the window before the
  program starts. The library then enables retention just for that pane
  and removes the temporary pane.
  The program can see a smaller initial height. A hook that already set
  window-local `remain-on-exit` can prevent setup. A pane created by a hook
  during setup can also be retained if it exits during that interval.
- **3.7+** supports framed pane captures. On 3.2 through 3.6, tmux writes
  pane text directly into its reply. The library preserves unrelated
  guard-shaped rows. Text that reproduces the exact reply boundary can
  be indistinguishable from the boundary itself. See
  [raw replies](#raw-protocol-and-transport). Before 3.7 an early
  `pane_current_path` read can show the server's directory while the child
  is still starting.
- **3.8+** lets `tmux.launch` create an empty window, enable retention and
  start the process there. Avoid raw `respawn-pane` on older servers.
  It can crash tmux while a control client is attached. An empty pane can
  also cause a new attach from inside tmux to fail with a nesting warning.
  To connect during that interval, pass a `socketName` or `socketPath` and an
  `env` without `TMUX`.

The tmux host needs `/usr/bin/env -C` for `tmux.launch`. The program name
cannot be `-` or contain `=` because `env` interprets assignments.
Arguments may contain either. Host restrictions on `env` apply, including
macOS filtering of `DYLD_*` variables.

## Migrating from 0.7

Use `watchServer({ session: "$0" })` from `/mobx` for a live model.
Use `server.on` for decoded notifications, `server.onTrace` for request
diagnostics and `resource.variable(name)` for an option or format variable.
For a borrowed browser connection, import `watchTree` from `/browser`.
The WebSocket client, bridge, frame codecs and raw transport live in
`/websocket/client`, `/websocket/server`, `/websocket/protocol` and
`/websocket/transport` respectively.

Optional MobX properties now use `undefined` for an unavailable value.
Replace strict `null` checks on those properties. Use
[`observation`](#why-is-a-value-unavailable) when you need the reason.
A saved `focus.location` has `session_id`, `window_index`, `window_id`
and `pane_id`. Keep the object itself to act on it.

Browser consumers can draw from `refreshing` snapshots while membership
is being checked. Use `current` for verified membership. Pane dimensions
can be `undefined` until measured. Use `visibleBounds` to track the tiled
layout immediately.

For a Node script, replace `connectWatcher` or
`connect({ targetSession: "work" })` with `await connect({ session: "=work" })`.
This client receives available pane output and leaves sizing to other
clients. tmux's detach policy determines what happens when its session ends.

| 0.7 call | Current code |
| --- | --- |
| `listSessions(client)` | `tmux.rows(["list-sessions"], { id: "#{session_id}", name: "#{session_name}" })` |
| `client.execute(line)` and decoding `response.output` | `await tmux.exec(line)` |
| `selectPane(client, id)` | `await tmux.exec(["select-pane", "-t", pane.pane_id])` |
| `sendKeys(client, id, text)` | `await tmux.exec(["send-keys", "-t", pane.pane_id, "-l", "--", text])` |
| `readServer` and `paneLocations` for a picker | `await tmux.panes()` |
| `startCommand` with optional `cwd` and `job.wait()` | `tmux.launch` with a required absolute `directory` and `pane.waitForPaneExit()` |
| `followPane(hit, { onText: render })` | `await followPane(pane, render)` from `/pane-text` |

The `send-keys` command above honors tmux's `synchronize-panes` setting.
For input intended only for the selected pane, 0.8 adds
`await pane.sendOnly(text)`. It refuses when synchronization is enabled.

Use `tmux.watchFormat(query, listener)` for a subscription on this client.
Keep the target prefixes that tmux returns. Event payloads use fields such
as `pane_id` and `window_name`. Replace `client.off(event, listener)` with
the function returned by `tmux.on(event, listener)`. If your code needs
the protocol client or launches a custom transport, update the imports below.

## Raw protocol and transport

For custom transports, byte-preserving replies or individual response
blocks, import `TmuxClient` from `/protocol`. The Node-only `/transport`
entry point supplies `spawnTmux` and socket discovery.

Use the same options for probing and connecting. For example,
`isTmuxServerAlive({ socketName: "work", env })` checks the named
server in the environment you would pass to `connect`.
`listTmuxSocketNames({ env })` lists directory entries, including
stale sockets. The probe runs synchronously with a one-second timeout.
It returns `false` when tmux reports a missing or refused socket.
A timeout or other failure throws. Keep the socket intact when its
status is unknown.

```ts
import { TmuxClient, latin1ToBytes } from "@promptctl/tmux-control-mode-js/protocol";
import { spawnTmux } from "@promptctl/tmux-control-mode-js/transport";

const transport = spawnTmux(["-N", "attach-session", "-E", "-f", "ignore-size"]);
const client = new TmuxClient(transport, { ignoreSize: true });
try {
  await client.waitForStartup();
  const reply = await client.execute("list-sessions -F '#{session_name}'");
  for (const line of reply.output) console.log(latin1ToBytes(line));
} finally {
  client.close();
}
```

When implementing a transport, accept a command and its correlation
marker in one write. A direct `transport.send` accepts a single command
with an optional trailing LF. A bare LF detaches. A successful send
means the transport accepted the write. Only a reply confirms what tmux
did. Once shutdown starts, new sends fail while earlier replies can
still arrive.

The first `onData` subscriber also gets any buffered startup bytes.
`onClose` receives a `TransportClose` object. Use `end.kind` to distinguish
a process exit (`code`), a signal (`signal`), a WebSocket close (`code`
and `reason` when supplied), an error (`operation` and `cause`), or a
clean close without additional detail (`closed`). A WebSocket close
with code 1000 can carry a message and still be clean.

For process diagnostics, subscribe to
`@promptctl/tmux-control-mode-js/transport` through Node's
`diagnostics_channel`. It reports launches, launch and write failures,
exits and discarded stderr counts. Events omit command and output text.

A raw command can print the exact control-mode guards tmux uses to delimit
its output. If a command and the following block repeat the same boundary,
`execute()` rejects with `TmuxProtocolError`. The next command can still
receive its own reply. No parser can recover every possible split from
unescaped text. Prefer `pane.readText()` for a saved pane. On tmux 3.7+
the library asks tmux to label the captured rows.

`execute` returns a `CommandResponse` whose output strings carry one byte
per code unit. `request` accepts groups of protocol commands and reports
individual replies through each request's `settle` callback. See the
[control mode specification](SPEC.md) for wire details.

For a physical screen, pass the pane ID including its `%` to
`capturePaneScreen` from `/browser`. The same ID works with tmux itself.

```ts
import { capturePaneScreen } from "@promptctl/tmux-control-mode-js/browser";

const picture = await capturePaneScreen(client, "%3", { format: "plain" });
for (const row of picture.lines) console.log(new TextDecoder().decode(row));
```

The dimensions in `picture.geometry` describe the captured rows. A later
resize leaves that snapshot intact. The helper measures the pane, then
asks tmux to capture it only if the dimensions and requested row count
still match. For example, if you ask for nine history rows and a tenth
arrives, you get the newest nine. With `history: "all"`, a change in
history depth changes the requested count. A mismatch rejects with
`TmuxReplyFormatError`. The helper makes no automatic retry because a
capture can run the user's tmux hooks.

The raw `subscription-changed` event uses `null` wherever tmux reports
`-`. Check `event.paneId !== null` to include pane zero. Unrecognized
`%` lines outside reply blocks arrive through `unguarded-line`.

### Sharing a stream

On `TmuxClient`, named listeners run before wildcard listeners. Both
groups are chosen when delivery starts. A listener added by another
listener starts with the next event. Removing a listener before its turn
skips it, even if the same function is registered again. A late transport
close subscriber still receives the original close reason immediately.

If a listener or output reader throws, the other consumers still receive
the update. A line reader also gets the remaining lines in the chunk.
The library reports each synchronous exception to the host on a microtask.
Handle expected failures inside your callback. An uncaught exception can
end a Node process, and a `try` around the command won't catch it.

For adapters using `DeliveryQueue`, a custom reporter receives callback
errors. If the reporter itself throws, the host receives that exception
and the operation keeps its own return value or error.

Use `attachLineSink` from `/protocol` for UTF-8 lines tagged with their
`paneId`. Each reader starts with the bytes it receives. If a pane prints
`abc`, a second reader attaches, and the pane prints `def\n`, the first
reader sees `abcdef` and the second sees `def`. A gap discards the
interrupted fragment and calls `onGap`. The reader delivers a final
partial line when tmux confirms the pane is gone, the connection ends,
or you detach. Other panes and readers keep their own buffers.

For text chunks, attach a fresh `createTextStreamSink(handler)` per reader.
It keeps split UTF-8 characters separate across panes, even at server scope.

### Following output while panes move

Use `windowScope(id)` or `sessionScope(id)` to follow membership as it
changes. The client can deliver bytes to pane and server readers immediately.
For window and session readers it may need to ask tmux where a pane belongs.
It holds up to 4 MiB per connection while it waits. If membership remains
unknown, the router reports how many bytes it could not place. Output
already assigned to a session keeps that destination while earlier bytes
are pending, even if the pane moves again.

Use the reader's `gap` or `onGap` to reset a partial record. When the
client cannot identify any recipient, there may be no reader to notify.
Listen for `topology-error` on the client to account for loss even if the
connection closes before the first listing arrives.

```ts
client.on("topology-error", ({ error }) => {
  if (error.kind === "output-loss") {
    console.warn(error.reason, error.bytes);
  } else {
    console.error(error.kind, error.cause);
  }
});
```

An `output-loss` reports bytes once across affected scopes. Its reason is
`overflow`, `unresolved`, `disconnect` or `close`. A failed listing reports
`bootstrap`, `window-refresh` (with `windowId`) or `pane-lookup` (with
`paneId`). For automatic pause or continue failures, narrow to
`error.kind === "flow"` before reading `error.paneId` and `error.action`.

### Raw subscriptions

For `client.subscribeRaw(name, what, format)`, use a nonempty name without
whitespace or colons. Choose a native scope for `what`.

| Scope | Reports changes for |
| --- | --- |
| `""` | The attached session |
| `"%3"` | Pane %3 |
| `"@2"` | Window @2 |
| `"%*"` | All panes in the attached session |
| `"@*"` | All windows in the attached session |

tmux splits the subscription at the first two colons, so `format` can
contain colons. None of the fields can contain a NUL. The direct,
WebSocket and Electron clients reject invalid arguments with
`TmuxInvalidCommandError` before sending.

### When no command is necessary

A low-level operation that can complete locally returns a
`CommandResult` (`CommandResponse | null`). For example, sending zero bytes,
releasing an unused size claim, or joining an already installed shared
subscription returns `null`. This tells you nothing about the existence
of a target. Callers waiting on one in-flight command share its outcome.
`execute()` always requires an actual reply.

### Sharing one tmux client

Each window terminal manages its own size. For a custom renderer, take a
claim from the direct client or its Electron or WebSocket proxy. Use the
numeric window ID from the protocol. This example fits `@3` to a grid.

```ts
const size = client.claimSize();
try {
  await size.setTerminalSize(3, 110, 35);
  // Render the window. Update the same claim when the grid changes.
} finally {
  await size.release();
}
```

tmux uses an overall client size and per-window overrides. The helper sets
both. The most recent live claim for each wins. Releasing it restores the
previous live size for that target, even when two renderers share one
proxy. tmux has no command to unset the overall grid. When the last
size is released, the library uses tmux's `ignore-size` flag so the
client stops influencing window sizes. If tmux refuses a declaration,
retry the same grid. If release fails, retry `release()` on that claim.
Per-window sizes require tmux 3.3 or later.

A claim belongs to one connection. After WebSocket reconnection, take
a new claim and declare the grid again. The window terminal handles
this for you. If you supply a custom connection to `mountWindowTerminal`,
forward `claimSize()` to the underlying client.

A window terminal reports a refused size change through `onError`. On
disposal it retries cleanup once. If the bridge still refuses, the final
error carries a `retry()` function. After the refusal clears, await
`error.retry()` to release the original claim. This also works from the
React component's `onError` callback after unmount.

Electron renderers and WebSocket connections borrowing the same
`TmuxClient` share matching named subscriptions. A different format
under the same name conflicts. Closing one peer leaves the others
subscribed. You can reinstall a bridge on that client while earlier
requests are still settling. A delayed cleanup waits its turn on the
same subscription or pane.

With `idlePaneSuppression: true`, a control client pauses panes without
readers. A slow bridge can also pause a pane. Automatic delivery resumes
when a reader wants output and the bridge has drained. Listen for
`topology-error` on the client to catch a refused idle action.

When joining an existing connection, Electron and WebSocket viewers
inherit any output pauses or disabled output. A live preview waits for
coverage to resume and a fresh capture. A byte sink receives `chunk.age`
in milliseconds when tmux supplies it, including zero. Upgrade both
ends for these features. Older WebSocket peers still exchange ordinary
output frames without age.

Upgrade both sides of the bridge together for scoped sizes. Hosts that
authorize RPCs individually should account for `sizeClaim`. To observe
cleanup and flow-control failures, use `onResourceError`, `onResumeFailure`
and `onCoverageReleaseFailure` on Electron. The WebSocket server reports
`resource-error`, `pane-resume-failed` and `cross-session-layout-release-failed`
through `onEvent`. A failure shared by several sockets has no single
socket identity.

### WebSocket connections

The bridge pauses pane output when a viewer falls behind. While data
remains queued, it checks the socket even on a quiet connection. Once
all viewers have caught up, the bridge releases the pause. Setting
`heartbeatIntervalMs: 0` disables pings. Output recovery and the
five-second deadline for closing the connection still work.

The server expects a socket with a numeric `bufferedAmount`. Custom
socket adapters must also pass the ping payload back to the server's
pong listener. The Node `ws` package handles both.

The five-second startup deadline covers the first hello, authentication
and client creation. If the connection ends while `createClient` is
pending, the bridge releases a client that arrives later. A host that
omits the upgrade request passes `undefined` to `authenticate`.

Each request occupies one slot in `maxInflight` and uses one
`requestTimeoutMs` deadline from admission through authorization and
execution. A full connection returns `BRIDGE_INFLIGHT_LIMIT`. Exceeding
`rateLimit` returns `BRIDGE_RATE_LIMITED`. Neither closes the socket.
After a timeout a command that already reached tmux can still take
effect. Check the outcome before repeating a command.

Upgrade the WebSocket client with the server. Older clients don't
recognize the new limit code. Protocol errors (1002) and invalid UTF-8
(1007) end the connection without an automatic retry.

## Optional integrations

- **Browser and Electron.** Use `WebSocketTmuxClient` from `/websocket/client`
  with `createWebSocketBridge` from `/websocket/server`, or use
  `/electron/main` and `/electron/renderer`. On a borrowed bridge connection,
  `exec(connection, words)` and `rows(connection, listing, fields)` from
  `/browser` give you decoded results. `watchFormat` follows one format.
  `watchTree` supplies a display snapshot. Calls on one connection share
  a subscription. Each listener receives its own tree and, on a direct
  change, the tmux notification as a second argument. Both `current` and
  `refreshing` carry rows for display. During `refreshing`, membership
  awaits confirmation and `state.error` carries any refresh failure.
  A `current` snapshot confirms membership. Display rows carry no actions. Use `pane.visibleBounds` for
  the tiled cell, with `pane.tiled` distinguishing a hidden tile from
  a floating pane. Measured `width` and `height` are `undefined` during a
  resize or if measurement failed (`pane.sizeError`). Other clients'
  attachment counts are sampled. Await the watch's `dispose()` to release
  its subscriptions. The bridge owner closes the connection.
  With WebSockets, `await client.connect()` waits for the welcome,
  including through retries. Closing or failing permanently rejects
  a pending call. Automatic connection remains the default.
- **Terminal rendering.** `/window-terminal` provides `mountPaneTerminal`
  and `mountWindowTerminal` for a protocol or bridge connection. Install
  `@xterm/xterm` 6 and import `@xterm/xterm/css/xterm.css`. The pane mount
  fits the existing grid and forwards input only with `input: "forward"`.
  The window mount sends input and declares a size by default.
  Both `watchPane` and `watchPaneText` can start while the borrowed
  connection is opening. They acquire a picture when it becomes ready.
  Both mounts refuse input through `onError` until the connection is
  ready and the live view has a current picture. Keystrokes during
  reconnect are discarded. Type again once the view is live. Select
  `sizing: { window: "tmux", font: 14, fit: "both" }` to fit tmux's grid.
  Dispose the mount when its element goes away. `/window-terminal/react`
  adds a React 18 or 19 component. For a custom renderer, `/pane-stream`
  supplies `watchPane` with size, snapshot and subsequent byte updates.
  Its sink receives borrowed bytes. Copy them before queuing asynchronous
  work and apply a new snapshot after a gap.
- [Key bindings](KEYMAP.md) live under `/keymap`. `/streams/node` and
  `/streams/web` adapt protocol clients to streams. Use `/mock`, `/chaos`
  and `/conformance` to exercise a transport.

## Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm test                  # unit tests without tmux
pnpm run test:integration  # integration tests on disposable tmux sockets
```

Use `pnpm run test:all` to run both suites together. The integration
scripts set `TMUX_INTEGRATION=1`. See the tests for
[native commands](tests/integration/native-client.test.ts),
[structured listings](tests/integration/native-rows.test.ts) and
[checked panes](tests/integration/checked-panes.test.ts).
The [conformance table](tests/integration/client.test.ts) tracks the server
messages in section 23 of [SPEC.md](SPEC.md). Across supported versions,
26 of the 28 events are observed live. The two exemptions are
`%config-error`, which older servers may omit, and `%extended-output`,
which travels through the protocol client's pane output path.

Run `pnpm run demo` and open [localhost:44173](http://localhost:44173)
to try the [web multiplexer](examples/web-multiplexer/). This local example
has no authentication and connects to your **existing tmux server**.
Commands and keystrokes affect your real sessions. Follow a command from
the [console](examples/web-multiplexer/web/console-store.ts) through the
[WebSocket client](examples/web-multiplexer/web/ws-bridge.ts) and
[Node bridge](examples/web-multiplexer/server/bridge.ts).

[Project direction](DIRECTION.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

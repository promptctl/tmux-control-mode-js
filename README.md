# tmux-control-mode-js

Node.js client for the tmux control mode protocol. Provides streaming access to tmux pane output and state change notifications. One connection can watch a whole server without disturbing it — see [Watching a whole server](#watching-a-whole-server).

[Project direction](DIRECTION.md) follows an editor integration through a changing tmux workspace and explains how we choose what to improve.

## Install

```bash
npm install @promptctl/tmux-control-mode-js
```

## Requirements

- Node.js >= 20
- tmux >= 3.2

## Compatibility

> Canonical source for the version constants below: [`src/tmux-compat.ts`](https://github.com/promptctl/tmux-control-mode-js/blob/HEAD/src/tmux-compat.ts).
> This section is the human-readable rationale; the constants there are the
> machine-readable single source of truth (tests import from them).

Supports **tmux 3.2 and later**. The 3.2 floor is load-bearing: the library
depends on features introduced in that release and cannot function on older
tmux:

- Format subscriptions — `refresh-client -B name:what:format` and the
  corresponding `%subscription-changed` notification (tmux 3.2: *"Add a way for
  control mode clients to subscribe to a format and be notified of changes
  rather than having to poll."*)
- Pane flow control — `refresh-client -A <pane>:<action>`, the `pause-after`
  client flag, and the `%pause` / `%continue` / `%extended-output` notifications
  (tmux 3.2: *"Add support for pausing a pane when the output buffered for a
  control mode client gets too far behind."*)
- `%client-detached` notification (tmux 3.2)

The pane capture helpers and live pane snapshots use row framing starting with
the **tmux 3.7 release**, so text such as `%end` and `%error` survives a capture.
Tmux **3.6** is fully supported. On tmux **3.2 through 3.6**, captures
use the server's unframed output, where such rows can still collide with
control-mode reply guards.

Some features are also exposed by the API but require a newer tmux when
actually called:

- `queryClipboard(client)` — needs tmux **3.3+** (`refresh-client -l`; on tmux 3.2 the control client exits, dropping the connection). On older tmux it rejects with `UnsupportedTmuxVersionError` before sending anything.
- `requestReport(client, ...)` — needs tmux **3.5+** (`refresh-client -r`; tmux 3.4 rejects the flag as unknown). On older tmux it probes the running version first and rejects with a typed `UnsupportedTmuxVersionError` naming the requirement, instead of leaking tmux's raw flag error.
- `newWindow(client, { sessionId, cwd })` with a directory that does not exist starts the pane in `$HOME` rather than rejecting, except on tmux **3.3**, where a spawn bug leaves it in the tmux server's own cwd (while `$PWD` still says `$HOME`).
- `paneCwd(client, paneId)` — needs tmux **3.7+**. It reads the directory the pane's foreground process is in, so straight after `newWindow()` it returns the requested cwd with symlinks resolved (on macOS, `/tmp/x` reads back as `/private/tmp/x`), or tmux's fallback (`$HOME`, or `/` when that is missing too) when that directory is missing. A shell whose startup files `cd` elsewhere can move it before the read. When tmux cannot read the cwd (a dead pane, or a child that has not taken its pty yet) it rejects with `PaneCwdUnavailableError`. Before 3.7, tmux forks the pane before the child changes directory, so an early read can return the server's own cwd; on those versions `paneCwd` rejects with `UnsupportedTmuxVersionError` instead of guessing.
- `setWindowSize` / `clearWindowSize`, and so the window terminal's default `{ window: "box" }` sizing, need tmux **3.3+**. tmux 3.2 reads `refresh-client -C` only as the client's overall size and answers `bad size argument`. A window terminal in box sizing sends the overall size alongside, which tmux 3.2 does apply, so every box size resizes the session's windows and reports `declare-size` on `onError` once; pass `{ window: "tmux", font: 14, fit: "both" }` there.
- `newWindow` with exit retention needs tmux **3.6+**. Ordinary launches keep their existing minimum.
- `newEmptyWindow(client, { sessionId })` — needs tmux **3.8+** (`new-window -E`; tmux 3.7 rejects the flag as unknown). On older tmux it rejects with `UnsupportedTmuxVersionError` and opens no window.
- `respawnPane(client, paneId, ...)` — needs tmux **3.8+**. Before 3.8, respawning a pane while a control client is attached (which every connection of this library is) can crash the tmux server, ending every session on it; tmux 3.8 fixed it (issue 5498 in its CHANGES). On older tmux it rejects with `UnsupportedTmuxVersionError` and leaves the pane as it was. A raw `respawn-pane` sent through `execute()` is not gated.
- Each of the calls above that needs a newer tmux rejects with `UnrecognizedTmuxVersionError` (carrying the raw reply) when the running tmux reports a version that is not a tmux version shape — e.g. OpenBSD base's `openbsd-7.4` — rather than guessing whether the feature is there.
- `watchServer()` (`./mobx`) — needs tmux **3.4+**, which added the `#{L:}` loop it reads clients through. On older tmux its `connection` closes with `reason: "tmux-version"`, naming both versions, and it sends nothing more. It attaches as `connectWatcher` does (next item), and a pane's screen counts cells as [a window in the browser](#a-window-in-the-browser) does, so as tmux 3.8 does.
- `connectWatcher` — its `no-detach-on-destroy` client flag needs tmux **3.6+**. Older tmux silently ignores it, so the watcher exits when its attached session ends instead of moving to another one; `(await getOwnClient(client)).flags` shows whether the flag took effect.

Some notifications are parsed on every tmux but only emitted by a newer one;
on older tmux the listener simply never fires:

- `%paste-buffer-changed` / `%paste-buffer-deleted` — tmux **3.4+**
- `%message` — tmux **3.4+**
- `%config-error` — tmux **3.4+**

No known breaking changes through tmux 3.7 (the version `SPEC.md` is derived
from).

## Connecting

```ts
import { connect, listSessions } from "@promptctl/tmux-control-mode-js";

const client = await connect();
try {
  console.log(await listSessions(client));
} finally {
  client.close();
}
```

Use `connect()` for interaction or `connectWatcher()` to stay out of window sizing and receive pane output on demand. Both attach to an existing server, leave the session environment alone and resolve after tmux accepts the attach. A failed startup rejects with the diagnostic and closes the client. Close a successful client when finished.

Both accept one optional object. Set `targetSession` to an exact name or numeric session ID, or omit it for tmux's choice. Use a numeric ID for names like `$0` that tmux also reads as selectors. A `socketPath` can be a socket name or path. Use `tmuxPath` or `env` to choose the executable or child environment. For a custom transport, construct `TmuxClient` directly.

## Opening a window in a session

`newWindow` opens a window in the session whose id it is given, and starts a
command there:

```ts
import { listSessions, newWindow } from "@promptctl/tmux-control-mode-js";

const session = (await listSessions(client)).find(
  (s) => s.sessionName === "work",
);
if (session === undefined) throw new Error("no session named work");
const { windowId, paneId } = await newWindow(client, {
  sessionId: session.sessionId,
  command: "npm run dev",
  environment: { PORT: "8080" },
  select: true, // omitted: the window opens in the background
  cwd: "/home/me/project", // omitted: where tmux starts a new window there
});
```

The session is named by id because an id is the one session target tmux
resolves to that session or to nothing; a name can also match as a prefix, a
pattern, another session's id or a client. `environment` is for the window's
process alone: the session's environment is not changed.

A successful launch confirms creation. The shell can still fail. By default
tmux decides whether to keep the window. On tmux 3.6+, pass
`keepOnExit: "failed"` to keep failures or `keepOnExit: "always"` to inspect
even an immediate success. Each retained window stays on the server until
removed. The legacy `keepOnFailure: true` means `"failed"`. Use only one
spelling. Read the pane's state with `listPanes`. Older tmux versions
reject the request before creation. If setup fails after creation,
`WindowSetupError` carries `cause` and `created`. Use
`closeWindow(client, error.created.windowId)` to remove that window on the
original server. If the connection drops during setup, verify ownership
before cleanup. A replacement server can reuse the same IDs.

On tmux 3.6 and 3.7, the process starts in a vertical split that replaces a
temporary pane. The window needs room to split, and the process may see a
smaller height at startup. Retention applies to the new window during setup,
then only to the returned pane. A pane created by a hook in that window can
also be retained if it exits during setup. If a hook already set a window-local
`remain-on-exit`, setup fails before starting the command.

Use inspectPane for a point-in-time process report. The status identifies running, empty or dead. A null exit means no exit information is available. A vanished pane rejects the read. When inspecting a retained failure, include history because tmux's exit banner can push the diagnostic off the visible screen. Remove the window only if you own it.

~~~ts
const report = await inspectPane(client, created.paneId);
if (report.status.state === "dead") {
  try {
    console.log(report.exit, await readPaneText(client, created.paneId, { history: "all" }));
  } finally {
    await closeWindow(client, created.windowId);
  }
}
~~~

Pass a string for a shell command or a nonempty array for a literal program
and arguments. This works for `newWindow`, `splitPane` and `respawnPane`.
An empty argument stays empty. For a program with no arguments, use
`[program]`. This form uses `/usr/bin/env --` to avoid shell evaluation,
so the lone program cannot be `-` or contain `=`. If you read the optional
`command` field from TypeScript, narrow with `typeof command === "string"`
before using string methods.

To run a command and inspect its result, `startCommand` creates a fresh
window and retains even an immediate exit (tmux 3.6+). Use a ready connection.
Custom adapters must return the same `connectionState` object while ready
and a new one on reconnect, as the built-in clients do.

~~~ts
const { sessionId } = await readServer(client);
const job = await startCommand(client, {
  sessionId,
  requireCwd: "/home/me/project",
  command: ["npm", "test", "--", "specs/cost $5.test.js"],
});
const exit = await job.wait({
  signal: AbortSignal.timeout(120_000),
});
if (exit.kind === "status" && exit.status === 0) {
  await job.closeWindow(); // removes this window from every session
} else {
  console.log(exit, await job.readText()); // leave the failure for inspection
}
~~~

Use `requireCwd` for an absolute directory the command must start in.
If the directory is missing, `wait()` reports a nonzero exit and
`readText()` shows the diagnostic. The requested program never starts.
This option uses `/usr/bin/env -C` on the tmux host. Shell strings also
require `env -S` to invoke the pane's default shell. Because `env` reads
assignments, neither the executable nor the shell path can contain `=`.
A literal program name cannot be `-`. Arguments may contain either.
Host restrictions on `env` apply, including macOS filtering of `DYLD_*`
variables. Use `cwd` when tmux's usual directory fallback is acceptable.

You own the retained window, including after canceling a wait. Close it
only when everyone using it is finished. A setup failure after creation
still gives you `WindowSetupError.created`. A run exposes `sessionId`,
`windowId` and `paneId`. Its methods reject after a disconnect, even if the
client reconnects. Each `readText()` transfers and decodes the whole visible
pane and all available scrollback. tmux's `history-limit` bounds the rows
it keeps in memory. Older output may already have scrolled out.

A job started on a watcher is itself a selection. Pass it directly to
`followPane` from `@promptctl/tmux-control-mode-js/pane-text` to watch live
output. Disposing the preview leaves the job and the watcher running.

~~~ts
const job = await startCommand(watcher, { sessionId, command: "npm test" });
const preview = await followPane(job, { onText: render });
try {
  console.log(await job.wait());
} finally {
  preview.dispose();
}
~~~

Keep the original job object. Spreading a job copies its methods, including
`closeWindow`, but loses the preview binding. For plain coordinates, extract
`const { sessionId, windowId, paneId } = job`. A copy or a job started on a
plain connection needs an explicit preview source. The preview follows the launch link.
Removing it ends that view even if the window survives elsewhere.

To share the same process for review, choose a destination session ID on
the job's server. Neither session changes its selected window.

~~~ts
const shared = await job.linkWindow(reviewSessionId);
try {
  await reviewFinished();
} finally {
  await unlinkWindow(shared);
}
~~~

The original job remains yours. Sharing links the entire window. It rejects
a missing source link or pane, a missing destination, a repeat link or a
destination that would also share with other group members. A watcher
returns a selection. Other connections return IDs for explicit operations.
If the connection ends after tmux confirms sharing, `WindowLinkSetupError.linked`
reports the link on the original server. Reconnect to that server and
confirm the link before removing it. If the reply itself was lost, check
the server before retrying.

`job.wait()` uses `waitForPaneExit`, also available for an existing pane.
It inspects immediately, then every 250 ms on the same ready connection
while the process runs or tmux is still collecting its exit after the
terminal closes. It returns a status or signal. A missing
pane, empty pane, unavailable exit, canceled wait or disconnect rejects.
Canceling stops observation only. The caller still owns the window and
connection. A snapshot can report an empty or dead pane before tmux
collects its exit. Use a cancellation signal to bound the wait.

A job identifies a pane, not a particular lifetime of its process. If
someone respawns the pane, its replacement can receive your input and
provide the next exit status. Retained history can include earlier runs.
Use a fresh window per job and discard the old result on respawn,
including a failed respawn, which can leave a wait pending.

For explicit setup, `newEmptyWindow` and `respawnPane` are also available.

While the pane has no process, tmux refuses an attach from a client that has
no terminal and has `TMUX` in its environment, with `sessions should be nested
with care, unset $TMUX to force`. That is every connection `spawnTmux` opens
from a process started inside tmux, whichever server `TMUX` names. Connections
already attached carry on, and the refusal ends when the pane is respawned or
the window removed, so an empty window left behind keeps such a process from
connecting again. A process that may connect in that interval passes
`spawnTmux` an `env` without `TMUX` and names its socket (`socketPath`): with
no `TMUX` and no socket, tmux looks for the default server.

## Working with panes and windows

```ts
const split = await splitPane(client, {
  paneId, orientation: "horizontal", command: "npm run dev",
});
await resizeWindow(client, split.windowId, { cols: 120, rows: 36 });
await resizePane(client, split.paneId, { cols: 50 });
await renameWindow(client, split.windowId, "Development");
await closePane(client, split.paneId);
```

Horizontal splits go side by side and vertical splits stack. The original pane
stays active unless you set `select: true`. The new pane ID comes from the
split itself. Resize requests use cells and respect tmux layout constraints.
Resizing a window sets manual sizing. Use `renameSession(client, sessionId, name)`
for a session. Closing a window with `closeWindow(client, windowId)` removes it
from **all** linked sessions. Closing its last pane also closes the window.

To remove a shared window from just one session, keep the selection
through confirmation. It uses its original watcher even if you switch
projects. Closing the watcher retires the selection.

~~~ts
const watcher = await connectWatcher();
try {
  const link = await choose(paneLocations(await readServer(watcher), paneId));
  if (link) await unlinkWindow(link);
} finally {
  watcher.close();
}
~~~

For plain IDs or a copy, use `unlinkWindow(client, { sessionId, windowId })`.
The supplied connection determines which server owns those IDs. After
a reconnect, select again.

`unlinkWindow` rejects a missing or final link, multiple links to that
window in the selected session, or a removal that would also change
another member of a session group. Removing a session's only window
ends that session. The window and its processes survive elsewhere.

## Watching a whole server

One connection can follow every session on a server as an extra client that
creates, resizes and reconfigures nothing:

```ts
import { connectWatcher, getOwnClient } from "@promptctl/tmux-control-mode-js";

const client = await connectWatcher({ targetSession: "work" });
const self = await getOwnClient(client);
```

`connectWatcher()` with no session name attaches to the session a bare
`tmux attach-session` from the same process would land in, for a consumer that
has no name yet, such as one about to call `listSessions`.

- **Attaches, never creates.** `connectWatcher` attaches to an existing session,
  so the watcher adds no session the user can see. It cannot watch a server that
  has no sessions.
- **Never starts a server.** With none running, tmux exits instead of starting
  one (`-N`), so the user's `tmux.conf`, its hooks and its plugins do not run
  because something tried to watch.
- **Leaves the session's environment alone.** `-E` keeps tmux from copying the
  watcher process's `SSH_AUTH_SOCK`, `DISPLAY` and the rest of
  `update-environment` into the session it attaches to. That covers the attach
  only: a `switch-client` the watcher sends later copies them into the session
  it switches to unless it carries `-E` too.
- **Never resizes.** `ignore-size` keeps the watcher out of window sizing, even if
  it sets a size of its own. The watcher keeps that flag even when declaring a size.
- **Outlives sessions, not the server.** `no-detach-on-destroy` moves the watcher
  to another session when its own one ends (`session-changed`). When the last
  session ends, tmux exits as usual and the watcher gets `exit`.
- **Is still a client.** No flag hides the attach itself, and tmux treats it
  like the user's own. While the watcher is attached to a session, a bare
  `tmux attach` passes over that session for one with no client. The attach
  makes the session the most recently used one, which is where a bare
  `tmux attach` lands once the watcher has gone. Alerts on the session's
  current window clear, and the user's `client-attached` and
  `client-session-changed` hooks run.
- **Knows itself.** tmux counts the watcher like any client (`session_attached`,
  `list-clients`, `%client-detached`). Filter it out by `self.name`. tmux silently
  ignores client flags it doesn't know, so `self.flags` shows which ones took
  effect.
- **Every end is reported.** `exit` fires when the last session ends (or, on
  tmux older than 3.6, when the attached one does), when the server dies, or
  when another client detaches the watcher. tmux sends the same bare
  `%exit` for all of these, so the cause isn't reported.
- **A failed attach says why.** When the watcher never attaches, `exit` carries
  tmux's own text as its `reason` (`no server running on …`,
  `can't find session: main`), and every command already sent rejects with a
  `TransportClosedError` whose `reason` is that same text.

Events in other sessions that tmux does not send to a control client are relayed
separately (`cross-session-layout-change`).

## Resource IDs

To answer one prompt after inspecting it, keep the watcher selection.

~~~ts
await sendToPaneOnly(hit, "yes", { enter: true });
~~~

This sends literal UTF-8 including any control characters. `enter` appends
a carriage return. Empty text without Enter sends nothing and skips
the target check. tmux checks the link and pane together before sending.
The operation rejects if the pane moved, is synchronized, is in a mode
such as copy mode, or cannot accept input. It leaves synchronization
untouched. Success means tmux accepted the input. Observe the response
to know whether the application acted.

For ordinary tmux behavior including synchronized input, use sendKeys for literal text, sendKeyBytes for bytes and pressKey for Enter, Escape, Tab, Backspace, Delete, arrow names (Up, Down, Left, Right), Home, End, PageUp, PageDown, Ctrl+C, Ctrl+D or Ctrl+Z.

~~~ts
const stop = attachLineSink(client, ({ line }) => console.log(line), { scope: paneScope(paneId) });
await sendKeys(client, paneId, "Enter"); // five letters
await pressKey(client, paneId, "Enter"); // submit to the chosen prompt
// Call stop() when finished observing.
~~~

Use the numeric IDs from listings, creation results or the server tree directly. For example, `sendKeys(client, pane.id, text)`, `capturePaneScreen(client, pane.id)` and `paneScope(pane.id)` use the same identity, including zero. Both terminal mounts and window terminal focus accept IDs too. An index is a position and can change. Keep IDs within the server that issued them.

Where both panes and windows are valid, `paneScope(3)` and `windowScope(3)` distinguish them. Explicit tmux strings such as `"%3"` still work for input and mounts, and `what` still accepts raw watch selectors.

## Navigation

Use the root or browser exports. A pane listing row carries the entire destination.

```ts
const panes = await listPanes(client);
const hit = panes.find(p => p.paneId === wantedPane && p.sessionId === wantedSession);
if (hit) await focusPane(client, hit);
```

One command resolves the whole location before switching. A stale or mismatched location rejects without a follow-up selection. A lost connection can leave the outcome unknown. For individual changes use `selectSession(client, sessionId)`, `selectWindow(client, windowId, sessionId)` (the session disambiguates a link) or `selectPane(client, paneId)`. Switching leaves the destination environment alone. Other clients on the same session see the window selection, and active pane selection belongs to the window across its links.

## Watching a format

Pass your existing connection to either the root or browser export. This example follows the title of pane %3.

~~~ts
import { paneScope, readFormat, readFormats, watchFormat } from "@promptctl/tmux-control-mode-js/browser";

const target = paneScope(3);
const query = { target, format: "#{pane_title}" };
console.log(await readFormat(client, query));
const details = await readFormats(client, {
  target,
  fields: { command: "#{pane_current_command}", directory: "#{pane_current_path}" },
});
const title = watchFormat(client, query, (state) => {
  if (state.status === "value") console.log(state.value);
  if (state.status === "unavailable") console.log("Target absent from this session");
  if (state.status === "error") console.error(state.error);
});

// When the view closes
await title.dispose();
~~~

Omit `target` for the current context. A one-time read returns UTF-8 text, including empty strings. Named fields come from one reply. Reads and watches use the attached session, including when another session shares the window. A read rejects if its explicit target is missing there.

An explicit pane or window watch rechecks membership on session and layout changes. Loading retires the old value. Unavailable means the target is absent from the attached session. An empty string is a value. Returning to the same target delivers its current value even when unchanged. Raw selectors and untargeted watches do not perform a membership lookup.

Each watch owns a fresh name on each ready connection. A waiting state carries the connection state, including closure. Registration starts in loading and produces ready or an error. A report that arrives before acknowledgement goes straight to value. The value is UTF-8 text. The report carries tmux IDs and the byte-preserving value with wire escaping removed, including any embedded newlines. A live watch registers again on reconnect. Disposal stops delivery immediately and rejects if remote cleanup fails. The connection stays open.

For explicit wire names, subscribeRaw and unsubscribe work as methods or free functions. On a shared bridge the name belongs to each requesting peer once. Matching requests share a registration until the last peer releases it or leaves. A different selector or format conflicts. A custom shared adapter exposes both operations via its subscriptionOwner property. Without that property free helpers send raw commands directly. Use the managed watcher for independently disposable consumers on the same connection.

## A server tree on an existing connection

Use the root or browser export for a complete snapshot over a connection you already own. No MobX or process launcher is required.

~~~ts
import { readServer, watchServer } from "@promptctl/tmux-control-mode-js/browser";

// One complete reply, no subscription. A failed or incomplete read rejects.
const snapshot = await readServer(client);
const quiet = snapshot.sessions.filter(s => s.otherClientCount === 0);
console.log("No other clients", quiet.map(s => s.name));

// For continuous observation, the current state has the same shape.

const server = watchServer(client, (state) => {
  if (state.status === "error") console.error(state.error);
  if (state.status !== "current") return;
  for (const session of state.sessions) {
    console.log(session.name, session.otherClientCount, "other clients");
    for (const window of session.windows) {
      console.log(session.name, window.index, window.name, window.panes);
    }
  }
});

await server.dispose();
~~~

Each `ObservedSession` gives the full `clientCount`. As before, `attached`
means at least one client, including this one. `otherClientCount` excludes
only the tmux client that supplied this tree, in the session identified by
`state.sessionId`. Several consumers sharing that client count once. A
separate watcher counts as another client, even if your application opened
it. Subtract your own additional attachments in their respective sessions
if you track them. Other clients can be automation or human terminals.

A picker can remember its own selection and offer every link to one search hit. Selecting a window or pane can change the selection other clients see in the same session or window.

~~~ts
import { currentLocation, uniquePanes, paneLocations, focusPane } from "@promptctl/tmux-control-mode-js";

const saved = currentLocation(snapshot);
const hit = uniquePanes(snapshot).find(pane => pane.title.includes(query));
if (hit && saved) {
  const destination = await choose(paneLocations(snapshot, hit.id));
  if (destination) {
    await focusPane(client, destination);
    try {
      await inspect(hit);
    } finally {
      await focusPane(client, saved);
    }
  }
}
~~~

A current tree includes the connection's own session ID and an attached flag for each session with any clients. A linked window appears under each session with that session's index and active flag. Its window and pane IDs identify the same resources across links. The watcher reads immediately on registration, follows tmux notifications and receives format changes on tmux's subscription timer. Loading and waiting states have no current tree. A disconnect retires the old view. On reconnect the watcher registers and reads again. Disposal releases the watch and leaves the connection open.

## A server as MobX observables

`./mobx` models a tmux server as [MobX](https://mobx.js.org) observables, over
one watcher connection. It needs the optional peers `mobx` (7) and
`@xterm/headless` (6).

```ts
import { autorun } from "mobx";
import { watchServer } from "@promptctl/tmux-control-mode-js/mobx";

const server = watchServer({ targetSession: "main" });

autorun(() => {
  const focus = server.focus;
  if (focus?.kind !== "client") return;
  // Where the focused pane shows a sentinel: rows and columns of the pane.
  const found = focus.pane?.content?.screen.find("<<bar>>");
  console.log(focus.client.name, focus.paneId, focus.cell, found);
});
```

- **Read while observed.** tmux is asked for a value only while something
  observes it: through format subscriptions, which tmux checks once a second,
  and the notifications it sends every control client. When nothing observes
  it, the model closes what it opened. `server.held` lists what it holds open.
- **Undefined until reported.** Every value is `undefined` until tmux first
  reports it, and again once nothing observes it. `null` is a value tmux
  reports as none, such as a running pane's `exit`.
- **Read ordering.** MobX applies replies and notifications in the order tmux
  sends them. Reactions see one update for consecutive replies to a group of
  reads, even across separate transport reads. If tmux sends a notification
  in between, it takes effect between those replies. Format reports that
  arrive in the same chunk update together.
- **Switches at once.** A pane, window or session switch moves `focus` as tmux
  sends it; a size, a flag, a title or a path changes within about a second.
- **The watcher is a client.** `watchServer` attaches as `connectWatcher`
  does ([Watching a whole server](#watching-a-whole-server)). `ownSession` is
  the session it is attached to, and `clients` leaves it out.
- **Focus.** `focus` is the client on a terminal that tmux flags as focused,
  the one with the latest input when tmux flags several (`ambiguous` for a
  tie), or `none`. tmux follows a terminal's focus with `focus-events` on.
  `focus.cell` is the cell of the client's terminal where the focused pane's
  top left is; `panesOnScreen` are the panes the clients on terminals show.
  `focus.location` freezes the reported terminal's session, window and pane
  for a preview. It is absent until the terminal view and listing agree on
  a unique link, or while a switch awaits a new report. A terminal with
  independent pane selection (`active-pane`) has no location in a split
  window. The client and pane objects themselves stay live.
- **Screens and output.** `pane.content` is a pane's screen as text (`rows`,
  `find`) and its output. A screen starts from one capture of what tmux
  shows, follows the pane's output, and counts cells as tmux does. The same
  expression works across sessions, including sessions created later.
  Observing content outside the primary session opens a shared control client
  for that session. Linked panes have one source. Releasing the last observer
  and output sink closes the extra client.
- **Attachment effects.** These clients stay out of `server.clients` and focus.
  tmux still counts each attachment, runs existing attach hooks and may choose
  the new client for commands that omit `-c`. Name the intended client when
  switching one. The watchers leave window sizing to other clients.
- **Losing a source.** A raw sink receives `end()` when its source changes.
  A screen starts from a fresh capture on its next source. If an extra
  client is detached or switched away, its content becomes `undefined` and
  `server.failures` identifies the session (for example, `session $2`).
  Release observation of that session's content and observe again to retry.
- **Any format variable.** `pane.variable(parseVariableName("@my-option"))`
  reads `#{@my-option}` for a pane, and a window, session or client has the
  same. The value is the variable's text: an option holding `#()` runs no job.
- **Failures.** `server.failures` holds each source's latest failure until it
  next succeeds.
- **The core client.** `server.client` is the watcher's `TmuxClient`: any
  command can be sent on it.
- **Closing.** `server.connection` is `connecting`, `ready`, or `closed` with
  its reason: the core client's, a tmux older than 3.4 (`tmux-version`), or a
  startup read that failed (`startup`). A closed model reads every value as
  `undefined`. `server.dispose()` closes it.

### Preview the pane focused when a shortcut fired

Keep focus observed while the shortcut is available. Save the location
before asking for confirmation. If the selected link disappears or the
watcher loses its server, let the caller handle the failed preview.

~~~ts
import { autorun } from "mobx";
import { watchServer } from "@promptctl/tmux-control-mode-js/mobx";
import { followPane } from "@promptctl/tmux-control-mode-js/pane-text";

const server = watchServer();
const stop = autorun(() => {
  const focus = server.focus;
  setShortcutEnabled(focus?.kind === "client" && !!focus.location);
});
try {
  await waitForShortcut();
  const focus = server.focus;
  const saved = focus?.kind === "client" ? focus.location : undefined;
  if (saved && await confirmPreview()) {
    const preview = await followPane(saved, { onText: render });
    try {
      await waitForDismissal();
    } finally {
      preview.dispose();
    }
  }
} finally {
  stop();
  server.dispose();
}
~~~

### Diagnose a late observable

Subscribe before observing the value. Each line lists its feed requests in
order. Match a reply by `trace_id` and its zero-based `index`.

```ts
const stopTrace = server.onTrace((event) => {
  if (event.event === "reply" && event.read === "dropped") {
    console.log(event.request.feed, event.trace_id, event.outcome);
  }
});
const stopFocus = autorun(() => console.log(server.focus));

function stopInvestigation() {
  stopFocus();
  stopTrace();
}
```

A `not-run` read followed by a new line for that feed shows a retry.
A report with `answeredWant` satisfied a pending refresh. A `want` with
outcome `not-held` names IDs outside the current subscription. Compare
`change.before` and `change.after` for subscription generations and failures.

A `closed` event ends all feed generations and their failures. Replies still in
transit carry `afterClose: true` and leave the model closed. Delivery runs in
microtasks in model order. A listener that throws or rejects stops and appears in `server.failures` until you dispose it. Traces include feed and
entity IDs, with local labels for custom variables. Values and pane output
stay private. Your application chooses what to record.

## Events over a bridge

The Electron bridge (`TmuxClientProxy`) and the WebSocket bridge
(`WebSocketTmuxClient`) deliver what the shared `TmuxClient` hears from tmux to
every connected peer: tmux's notifications, `unsolicited-response` (tmux's
reply to a command no caller sent: the command line it was started with, a
hook, an `if-shell -b`), `unguarded-line` (a line tmux writes outside any
reply once the connection is up, such as `run-shell`'s failure) and
`protocol-error` (a line from tmux the parser could not read). A peer sees only those that arrive while it is connected, so the
startup command's reply usually comes before any peer. An Electron renderer's
peer lasts one page: a reload, a navigation or a renderer crash ends it as a
closed socket ends a WebSocket peer, taking the page's sizes and subscriptions
with it.

On the host, `connectionState` reaches `ready` when tmux answers, even if
the startup command failed. Use `await client.waitForStartup()` to require
success, even if the reply already arrived. A rejected or malformed reply
or an ended connection rejects the wait with its diagnostic. An optional
signal, as in `client.waitForStartup(AbortSignal.timeout(10_000))`, cancels
only that wait. The owner still closes the client.

If handing the client to a peer after another async step, check
`client.startupState` again. Its status is `pending` until the reply, `ready` on success,
`failed` with a reason for a rejected or malformed reply, or `ended` as soon
as tmux exits, even before the transport closes.

- `cross-session-layout-*` events reach a peer once it calls
  `enableCrossSessionLayoutChange`.
- `connection-state` and `reconnected` describe each client's own connection.
  An Electron renderer mirrors the main process's; a `WebSocketTmuxClient`
  reports its own socket.
- `topology-error` is each client's own: it reports that client's pane table.

## Follow visible pane text

Follow a prompt, progress indicator or full-screen program with a ready
connection and a numeric pane ID. No terminal emulator, DOM or MobX model
is needed.

```ts
import { watchPaneText } from "@promptctl/tmux-control-mode-js/pane-text";

const view = watchPaneText(client, paneId, (state) => {
  if (state.status === "live") console.log(state.rows[0]);
  else if (state.status === "error") console.error(state.phase, state.cause);
  else console.log(state.status);
});
// When finished
view.dispose(); // client stays open
```

Rows come directly from tmux. Soft wraps start another row, blank rows
are empty strings and trailing ASCII spaces are stripped, just as in
`readPaneText(client, paneId, { joinWrapped: false })`. Each sample costs a
round trip. Output during a read schedules one more read. This can skip
intermediate pictures. Use `attachLineSink` for a log of emitted lines.

Only `live` means the pane is covered by this connection and its picture has
been read. A `snapshot-only` picture has rows but the pane is outside the
attached session. Treat any earlier rows as stale while `acquiring`, including
after known output loss, or when `disconnected` or `gone`. Errors carry a
phase and cause. Closing the connection ends observation. After a failed capture,
the next write can trigger another attempt. A fresh picture restores screen
contents, but cannot recover a missing stretch of the log.

## Follow a pane in another session

Choose a link from a watcher’s search results. `followPane` uses the same
launcher, environment, working directory and socket, then checks the new
attachment against the original watcher before delivering output. Searching
opens no extra client. A preview opens one and leaves your watcher in place.

```ts
import { connectWatcher, paneLocations, readServer } from "@promptctl/tmux-control-mode-js";
import { followPane } from "@promptctl/tmux-control-mode-js/pane-text";

const watcher = await connectWatcher({ socketPath });
try {
  const links = paneLocations(await readServer(watcher), paneId);
  const hit = links.find(link => link.sessionId === sessionId);
  if (!hit) throw new Error("Pane link disappeared");
  const view = await followPane(hit, {
    onText: (state) => console.log(state),
    onLine: ({ line }) => console.log(line),
    onGap: () => console.warn("Log interrupted"),
  });
  try {
    await untilPreviewCloses();
  } finally {
    view.dispose();
  }
} finally {
  watcher.close();
}
```

Keep the original watcher open through setup. The check compares live
server PIDs, so the launcher must stay in one PID namespace. If a wrapper
can switch hosts or containers, use a source pinned to the chosen host.
`currentLocation` and
`paneLocations` on its snapshots (including `watchServer` updates) return
`PaneSelection` objects. Copying or serializing these tree results keeps only IDs.

For plain locations or custom transports, supply the source explicitly.
Use `open: target => connectWatcher({ ...target, socketPath })` for the
same server you searched. An explicit source determines the server even if
you pass a selection. The follow closes an owned client, including on setup failure.
To borrow an existing connection in the chosen session, pass `connection`
in place of `open`. The caller keeps ownership. Use `watchPaneText` directly
when a remote snapshot is enough.

Setup rejects a stale location. Wait for `live` before acting on rows.
The optional line reader accepts `completeOnly`. When membership becomes
uncertain the reader marks a break and waits for verification. Losing the
selected link ends the follow with `gone`, even if the pane survives elsewhere.
Connection loss ends it with `disconnected`. Choose a new hit after reconnect
because another server can reuse all three IDs.

The extra watcher counts as a client, changes recent session use, clears
current-window alerts and can run attach hooks. It stays out of sizing.
The follow requests `onSessionEnd: "server-default"` so tmux decides
whether to detach. If tmux moves the watcher, the follow ends. Standalone
`connectWatcher` still requests a switch by default.

## A live pane with your own renderer

Use `/pane-stream` on a ready connection for a pane in the attached session.
It works without a DOM or xterm dependency. Here `renderer` is a terminal
emulator that consumes bytes in order.

```ts
import { watchPane } from "@promptctl/tmux-control-mode-js/pane-stream";

const pane = watchPane(client, paneId, {
  onAvailability: state => console.log(state),
  history: 500,
  sink: {
    resize(cols, rows) { renderer.resize(cols, rows); },
    seed(snapshot, trailing) {
      renderer.write(snapshot);
      for (const bytes of trailing) renderer.write(bytes);
    },
    write(bytes) { renderer.write(bytes); },
  },
  onError: error => console.error(error),
});

pane.dispose();
```

Pass the optional onAvailability callback to watchPane or mountPaneTerminal for a session-aware preview. It follows the server tree on this connection. It reports acquiring until a picture arrives, live for a pane linked into this session, snapshot-only for a remote picture, gone for a missing pane and disconnected during connection loss. Use followPane for a remote text view or focusPane to move this client. On return the viewer replaces its picture, including on the first uncertain write, because tmux can deliver bytes already visible in a capture. A failed refresh reports through onError. After a pause the preview waits for continue. After disabling output, use PaneAction.On or clearFlags with no-output to resume. The library takes a fresh picture once all observed restrictions have lifted, even for a quiet pane. A remote snapshot can be read while live output is disabled.

The seed restores terminal state including the cursor, followed by bytes
written after capture. Apply each replacement at its reported size. The
stream captures again on resize, resume after lost output and reconnect.
After a known gap, all viewers withhold uncertain bytes until a fresh
capture succeeds. If it fails, the next write triggers another attempt.
An ordinary viewer whose initial capture fails can still stream buffered
bytes. Capture failures reach `onError`. Treat byte arrays as borrowed. The caller owns the
renderer and connection. Disposing stops delivery immediately. Remote
cleanup failures reach `onError(cause, phase)`. The `renderer` phase means a sink
callback threw and the watch stopped. Callbacks run synchronously. A renderer
that queues work must copy borrowed bytes before returning and preserve order.

## One live pane in the browser

With `@xterm/xterm` installed and its CSS loaded, mount a pane in the ready control client's attached session.

```ts
import { mountPaneTerminal } from "@promptctl/tmux-control-mode-js/window-terminal";

const preview = mountPaneTerminal(element, {
  connection: client,
  pane: 3,
  onError: (cause) => console.error("Preview failed", cause),
});

preview.setFont(16);
preview.dispose(); // the connection and other viewers stay live
```

tmux owns the grid. The font shrinks to fit, up to the maximum you set. The mount captures up to 2,000 rows of history by default, follows pane output and size changes, and captures again on reconnect. Set `history: 0` for the viewport alone. Input stays local unless you set `input: "forward"`. Mounting leaves the selected pane and window size alone. A one-off snapshot can reach other sessions, but live output and size reports require the pane to be in the attached session.

## A window in the browser

`./window-terminal` draws one tmux window, every pane in tmux's layout, into
an element with xterm.js, and sends what is typed in a pane to that pane:

```bash
npm i @promptctl/tmux-control-mode-js @xterm/xterm
```

```ts
import "@xterm/xterm/css/xterm.css";
import { WebSocketTmuxClient } from "@promptctl/tmux-control-mode-js/websocket";
import { mountWindowTerminal } from "@promptctl/tmux-control-mode-js/window-terminal";

const connection = new WebSocketTmuxClient({
  url: "ws://localhost:8080",
  reconnect: { maxAttempts: Infinity },
});
const terminal = mountWindowTerminal(document.getElementById("term")!, {
  connection,
  window: "@3",
});
terminal.onState((s) => console.log(s.phase)); // connecting | live | stale | gone
```

`connection` is a `TmuxClient`, a `WebSocketTmuxClient` or the Electron
renderer client. Each pane shows up to `history` lines of tmux's scrollback
(default 2000), copied again from tmux whenever the pane is resized or
reconnects, and follows splits, closes and zoom. A click, or
`terminal.focus(paneId)`, picks the pane this page's keys go to; tmux's
active pane never moves.
`terminal.dispose()` releases every subscription the terminal holds.

`./window-terminal/react` is the same terminal as a component, and also needs
`react` (and `@types/react` for TypeScript):

```tsx
import { WindowTerminal } from "@promptctl/tmux-control-mode-js/window-terminal/react";

<WindowTerminal connection={connection} window="@3" sizing={sizing} onState={setState} />;
```

A new `connection`, `window` or `history` mounts a new terminal; `sizing` and
`xterm` update the one there is, each on its own, as `terminal.update()` does.
A prop taken away returns to its default.

`xterm` is xterm.js's options for every pane (`ITerminalOptions`): `theme`,
`fontFamily`, `linkHandler`, `cursorStyle`, `disableStdin` and the rest. An
option left out returns to its default. A key xterm.js does not have, a
value it refuses, or a `lineHeight` or `letterSpacing` that is not finite
throws `RangeError` at the call that passed it, changing nothing. The
terminal sets the ones tmux or its layout decides, and the type refuses
them: `cols` and `rows`, `fontSize` (`sizing.font`), `scrollback`
(`history`), `tabStopWidth` (tmux's tab stops), `windowOptions` (tmux
answers the window reports), `overviewRuler` (a pane is exactly its cells
wide), `allowProposedApi` (below), `convertEol`, `windowsMode`, `windowsPty`
and `documentOverride`.

A pane counts a character's cells as tmux does: an emoji is two, a character
with VS16 two, and a ZWJ sequence or a flag is one character, so whatever
follows lands in tmux's column. tmux takes a codepoint's width from utf8proc
(the platform's `wcwidth` when built without it); the terminal counts as tmux
3.8 does with its default options, utf8proc's table and
`variation-selector-always-wide` on, so a tmux older than 3.8, on another
table, or with either option changed (`codepoint-widths` too) can count a
character differently. Where xterm.js decides rather than the count, it
parts from tmux: a codepoint tmux drops (a combining character, U+3164) in
column 0 takes a cell; a character that would join the one before it (a
combining character, VS16, a skin tone, a flag's second letter, a jamo
vowel, whatever follows a ZWJ) starts a cell of its own after an escape
sequence, such as a color change between the two; and a character that VS16,
a skin tone or a flag's second letter widens in the last column wraps. The
count runs through xterm.js's proposed Unicode API, so `allowProposedApi` is
always on, and an addon that changes `terminal.unicode.activeVersion` as it
loads is an `onError` (`render`), as an addon that throws.

`addons` is a factory each pane calls once, when it opens, for the xterm.js
addons it loads; it is read at mount. An addon that throws as a pane opens is
an `onError` (`render`), and that pane stays empty. Panes are laid out in the
cell their renderer draws, xterm.js's DOM renderer or the WebGL addon.
xterm.js 6 makes an OSC 8 link with a scheme other than `http:` or `https:`
only when `linkHandler` allows it:

```tsx
import type {
  XtermAddons,
  XtermOptions,
} from "@promptctl/tmux-control-mode-js/window-terminal";
import { WebLinksAddon } from "@xterm/addon-web-links";

const activate = (_: MouseEvent, uri: string) => openLink(uri);
const xterm: XtermOptions = {
  linkHandler: { allowNonHttpProtocols: true, activate },
};
const addons: XtermAddons = () => [new WebLinksAddon(activate)];

<WindowTerminal connection={connection} window="@3" xterm={xterm} addons={addons} />;
```

An OSC 8 link's text need not be its URI, so a host that opens one should
show where it goes first.

`sizing` says who decides the window's size:

- `{ window: "box", font }` (the default, at `font: 14`): the element's box
  declares this client's size for the window (`refresh-client -C`), and tmux
  arbitrates with its other clients by its `window-size` option. With
  `font: { min, max }`, the largest font at which `minCols` x `minRows` fit.
- `{ window: "tmux", font, fit }`: tmux's size is given; the largest font at
  which the window fits the box's width, height, both, or (`"none"`) `max`.

The element needs a definite size; what does not fit scrolls inside it.

Things to know:

- One connection has one size. Two terminals on it showing different
  windows both declare it, and the last declaration wins; after its first
  per-window declaration, tmux sizes the session's other windows to it too.
- Nothing withdraws a declared size. `dispose()`, or switching to
  `{ window: "tmux" }`, clears this window's size, and the window then reads
  the connection's overall size, which keeps the last size declared. Only the
  connection's `ignore-size` client flag, or closing it, takes the connection
  out of window sizing.
- Behind a bridge, pages share one tmux client, and each page's sizes are a
  claim of its own on it. A page that closes, with or without `dispose()`,
  leaves the sizes the other pages declared; once no page declares one, the
  client stops counting toward window sizes (`ignore-size`), and the windows
  read the other tmux clients' sizes. tmux counts an `ignore-size` client
  when no other client counts, so with none the windows keep the last size.
  A `WebSocketTmuxClient` that reconnects is a new page to the bridge, so it
  declares its sizes again; a window terminal does.
- With `pane-border-status` set, a pane's cell is taller than its terminal;
  the terminal sits at the top of its cell.
- Floating panes (tmux 3.8) are not shown.

## Capturing a pane screen

For plain UTF-8 text use readPaneText. It joins soft wraps by default, strips trailing ASCII spaces and separates the remaining rows with LF. Blank rows count, including at the bottom. No extra final newline is added. History defaults to zero. A number adds up to that many preceding physical rows and "all" includes all retained history. The first row in the range can begin partway through a wrapped line.

~~~ts
const rows = (await readPaneText(client, paneId, { joinWrapped: false })).split("\n");
for (const pane of uniquePanes(await readServer(client))) {
  const text = await readPaneText(client, pane.id, { history: "all" });
  if (text.includes(query)) console.log(pane.id);
}
~~~

`capturePane(client, paneId)` returns styled text with soft wraps joined across the full history. To reproduce the physical rows, use `capturePaneScreen` from the root or browser entry point.

```ts
import { capturePaneScreen } from "@promptctl/tmux-control-mode-js/browser";

const screen = await capturePaneScreen(client, paneId);
const { cols, rows } = screen.geometry;
const transcript = await capturePaneScreen(client, paneId, {
  history: "all",
  format: "plain",
});
```

The default includes the visible rows with ANSI formatting. Each line is a byte array without a newline. A nonnegative history count requests up to that many preceding rows. The last `rows` lines form the viewport. A physical snapshot preserves row boundaries but carries no soft-wrap markers or cursor state.

tmux answers the capture and its dimensions on one command line. A subsequent resize requires a new snapshot. Blank rows remain present. Refused commands and unreadable replies reject the promise.

## Reading pane output across reconnects

For a browser client, import the readers from `/browser`. The Node entry
also exports them. This example logs lines from a connected
`WebSocketTmuxClient` until the page is hidden.

```ts
import { attachLineSink } from "@promptctl/tmux-control-mode-js/browser";

const stop = attachLineSink(client, ({ paneId, line }) => console.log(paneId, line), {
  onGap(id) {
    console.warn("Incomplete log", id === undefined ? "all panes" : id);
  },
});

// Release this reader without closing the shared client.
window.addEventListener("pagehide", stop, { once: true });
```

`onGap` marks known interruptions in delivery order, even between complete
lines. A number identifies the affected pane. `undefined` covers the entire
reader, including on connection replacement. When output is disabled for
the whole client, the default `serverScope` sees one such break and narrower
scopes can receive individual pane IDs. Scopes filter output available on
this connection. Silence alone says nothing about continuity.

Chunks containing `"he"` and `"llo\n"` produce one line, `"hello"`.
If tmux pauses the pane or the connection changes between chunks, the
reader drops the incomplete prefix and emits `"llo"`. This suffix may
begin mid-line. Output printed during a pause is lost. For streaming
UTF-8 without line splitting, attach one `createTextStreamSink(handler)`
per `paneScope(id)`. It discards unfinished characters at the same breaks.

For automation that must ignore fragments, set completeOnly. Each pane's first LF after attachment or a gap establishes a boundary, so the reader skips that first line even when it looks complete. It never emits an unterminated tail on disposal. A complete line only establishes what the terminal printed. Echoed input can also look like a response.

~~~ts
const stopMatching = attachLineSink(client, ({ line }) => {
  if (line === "READY") onReady();
}, { scope: paneScope(paneId), completeOnly: true });
~~~

A successful setPaneAction with PaneAction.Off interrupts that pane. Setting the no-output flag with setFlags interrupts every pane on that control client, including readers on a shared bridge. The break is delivered before subsequent bytes, even if a listener stops before output resumes. A rejected command leaves the stream intact.

A custom byte sink can implement `gap(paneId?)` to reset its parser in
write order, even when a pane listing delays delivery. With a pane ID,
discard partial state for that pane alone. This happens on a tmux pause
or when the pane prints outside the subscribed scope. An omitted ID interrupts all panes, as on connection replacement or a client-wide output break. A permanent close or disposal calls
`end()` once. The last line reader in a scope flushes only uninterrupted
trailing text on disposal.

Window and session readers may have to wait for tmux to identify a
pane. The client holds up to 4 MiB of output across unplaced panes.
A chunk that will not fit is dropped for those readers. Smaller chunks
can still fit. The affected readers get a pane gap between the retained
prefix and any later bytes. Pane and server readers already received the
whole stream. The `topology-error` event reports the total refused byte
count when a query settles. Use `gap` for the position of a break.

A failed listing can still be followed by successful replay, with no
gap. If the client discards output it cannot place, the window and
session readers that previously received that pane get a gap. They can
stay attached. Once a later listing places the pane, delivery resumes
with new bytes. Discarded text cannot reappear on recovery or disposal.

## Idle pane suppression (opt-in)

By default tmux streams output for **every** pane to a control-mode client,
whether or not anything is consuming it. For a client that only watches a few
panes at a time, that is wasted decoding and wire traffic.

Passing `{ idlePaneSuppression: true }` flips on an opt-in layer that pauses any
pane no sink is interested in and resumes it the moment one is:

```ts
const client = new TmuxClient(transport, { idlePaneSuppression: true });

// Every idle pane is paused. Attaching a sink continues exactly the panes its
// scope admits; disposing it re-pauses them when nothing else admits them.
const dispose = client.attachBytesSink(sink, { scope: paneScope(3) });
```

A pane in a window linked to two sessions is delivered once to each matching session attachment. Either keeps it interesting. Scopes filter the bytes this control client receives. Attaching a sink for another session does not give the client a live feed of panes exclusive to that session.

How it works: the library tracks, per pane, the number of attachments whose
scope admits it (`paneScope` + `windowScope` + `sessionScope` + `serverScope`).
When that count crosses 0 ↔ 1 it issues `refresh-client -A <pane>:pause` /
`:continue`. A `serverScope` sink keeps all available output enabled on
this client.

- **Default off** — without the option the client behaves exactly as before and
  issues no pause/continue traffic.
- **Per-control-mode-client** — `pause`/`continue` only affect *this* client's
  view. Other tmux clients attached to the same session are untouched.

## A slow command

tmux runs a `TmuxClient`'s commands one at a time, in the order they arrive, so
a slow command holds up every command sent after it on that connection. A
`run-shell` waiting on its process holds up only that connection. A
`capturePane` of a pane with a very long scrollback runs on tmux's single
server thread, so it also stalls every other client of that server while it
runs. `TmuxClient` sets no timeout: tmux cannot cancel a command it has already
received, so a later command waits for the slow one however long the caller
waits.

To bound how long one caller waits, race the command against a timer, and clear
the timer when the race settles:

```ts
import { capturePane } from "@promptctl/tmux-control-mode-js";

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const capture = await within(5_000, capturePane(client, paneId));
```

The command keeps running in tmux. The client still holds its place in line,
so the reply that arrives later settles the promise you stopped waiting on and
never reaches another command's. To free the commands queued behind a command
that will never finish, `close()` the connection: the queued commands reject
with `TransportClosedError`.

A `WebSocketTmuxClient` call rejects on its own with `BridgeError`
`BRIDGE_TIMEOUT`, but the same holds there: the command keeps running on the
server's `TmuxClient`, and a retry waits behind it.

## Testing

```bash
pnpm test                 # unit tests only (fast, no tmux required)
pnpm run test:integration # integration tests against real tmux
pnpm run test:all         # everything
```

Integration tests are gated behind `TMUX_INTEGRATION=1` so the default test
run is green even on hosts without tmux installed. The integration suite is
the canonical "is this library spec-compliant" check — it exercises every
client method against a real tmux server.

Its conformance gate covers every server→client message in `SPEC.md` §23: each
is either observed live against a real tmux, or carries an in-code exemption
stating why it cannot be provoked deterministically from the test harness. The
`COVERAGE` table in `tests/integration/client.test.ts` is the single source for
that partition — a structural test reconciles it against the SPEC §23 catalogue
and the parser's own message types, so the doc, the parser, and the tests
cannot drift apart, and the gate reddens if any §23 event is left unaccounted.
At present 26 of the 28 events are observed live. Each probe specifies its
minimum tmux version. The two exemptions are `%config-error`, which older
versions may omit at runtime, and `%extended-output`, delivered through byte
sinks. The flow-control probes pause and resume a pane explicitly.

## Demo

The [web multiplexer](examples/web-multiplexer/) is a runnable example for
learning the library and testing how easily its public APIs fit together.
It is intended for local use only and provides no authentication.

```bash
pnpm install   # once at the repo root — workspaces install demo deps; library itself still has zero runtime deps
pnpm run demo  # starts bridge + Vite dev server; open http://localhost:44173
```

The demo connects to your **existing host tmux server** and shows every
session you already have — click one in the sidebar to switch to it, and the
control client will also switch its attached session so notifications follow
your focus. The only requirement is that tmux must have at least one session
(otherwise `attach-session` fails at startup). If your tmux has zero
sessions, create one first:

```bash
tmux new-session -d -s demo
```

To follow one connection, start in [the browser](examples/web-multiplexer/web/ws-bridge.ts).
It uses the library's `WebSocketTmuxClient` to connect to `/ws`. On the
[Node server](examples/web-multiplexer/server/bridge.ts), `createWebSocketBridge`
connects the page to a `TmuxClient` that talks to local tmux. Both ends use
the same public WebSocket connector you can use in your application.

Detaching stops the web demo's pane capture and cancels any pending retry.
An active recording ends there and remains available for review. Reconnect
to read fresh output or start a new recording.

Try these views to see different parts of the API in action.

- **Multiplexer** — the full xterm.js experience: every session, window, and
  pane live, with keystroke forwarding and resize handling. Exercises the
  round-trip input path and pane output rendering.
- **Protocol Inspector** — see the commands the page sends, how long their
  replies take, and which tmux events arrive alongside them.
- **Activity Heatmap** — a live grid of every pane in every session, each cell
  glowing in proportion to its current output byte-rate. A decay tick keeps
  quiet panes visible next to loud ones. Click a cell to jump to that pane in
  the multiplexer.

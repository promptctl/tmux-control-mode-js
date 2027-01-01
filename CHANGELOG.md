# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); version numbers follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.17.0] - 2027-01-01

### Changed

- Custom WebSocket server adapters must expose `bufferedAmount` and
  forward pong payloads. An authentication hook receives `undefined`
  when the host supplies no upgrade request.
- The five-second startup deadline now includes authentication and
  client creation. Turning off heartbeats leaves the close deadline in
  effect. Invalid output thresholds fail at bridge construction.
- Upgrade both WebSocket peers together. A full connection now returns
  `BRIDGE_INFLIGHT_LIMIT`. Rate refusals keep `BRIDGE_RATE_LIMITED`.
  Protocol errors (1002) and invalid UTF-8 (1007) stop automatic retries.

### Fixed

- WebSocket viewers that catch up on a quiet connection resume pane
  output even with heartbeats disabled.
- Each WebSocket call keeps its own reply and deadline through approval
  and execution. A late result cannot answer a newer call with the same ID.
- The server stops accepting work on goodbye and releases clients that
  finish connecting after their viewer leaves. A failed authorization
  hook reports `BRIDGE_INTERNAL` separately from an explicit denial.
- `capturePaneScreen` reports the dimensions of the rows it captured.
  It uses an extra round trip to check the grid in tmux immediately
  before capture. A mismatch rejects with `TmuxReplyFormatError`.

## [0.16.0] - 2026-12-29

### Changed

- **Move named servers to `socketName` before upgrading.** `socketName`
  selects `tmux -L`. `socketPath` always selects `tmux -S`, even for a
  relative filename such as `cell.sock`. Omit both for tmux's own choice.
- Pass connection options to `isTmuxServerAlive`. For example, replace
  `isTmuxServerAlive("work")` with `isTmuxServerAlive({ socketName: "work" })`.
  An inconclusive probe throws. Only an absent server returns `false`.
- Custom transports now report a `TransportClose` object to `onClose`.
  Switch on `kind` for process exit, signal, WebSocket close, error or
  clean close. Send a single command per call or a bare LF to detach.

### Fixed

- A broken write pipe settles outstanding commands even if the process
  keeps running. A child that exits while another process holds its
  output pipes no longer leaves the connection open indefinitely.
- A reader registered after startup receives the buffered input. A
  transport that stops accepting writes can still deliver final replies.
- A normal WebSocket close can include a reason without turning into a
  transport failure.

## [0.15.0] - 2026-12-29

### Changed

- Custom WebSocket clients using `decodePaneOutput` should handle both
  `output` and `extended-output`. Both carry pane bytes. The latter also
  carries tmux's `age` in milliseconds. The host sends extended frames
  only to clients that advertise support.

### Fixed

- MobX publishes new panes and their zoomed bounds together, even when
  the layout arrives before the listing. Moving a pane retires stale
  zoom and geometry in its old window.
- Focus shortcuts keep up with pane switches while the terminal offset
  refreshes. A change to another window's links no longer interrupts a
  known selection. A window lists each session once across multiple links.
- Electron and WebSocket viewers joining a paused connection wait for
  output coverage. Both bridges preserve the age of extended output.
- Text viewers of a pane on the same connection share screen captures
  without sharing their line buffers or selected locations.

## [0.14.0] - 2026-12-29

### Changed

- A synchronous exception from a transport, event, sink or line callback
  reaches the host on a microtask. Other consumers still get their turn.
  Handle expected errors inside the callback. An uncaught exception can
  terminate a Node process.
- If a custom `DeliveryQueue` error reporter throws, its exception follows
  the same host path. `step()` keeps its return value. Both `step()` and
  `batch()` propagate the operation's own exception to the caller.

### Fixed

- Named and wildcard listeners share one registration snapshot. Removing
  and re-adding a listener starts a new registration at the next event.
- A line handler that throws no longer loses later lines in the same chunk
  or the unfinished lines of other panes. Disposed readers stop receiving
  output, and closing a connection ends each attachment once.
- A nested focus change reaches terminal observers in order and leaves
  keyboard focus on the last pane selected.
- A keymap listener can handle the next key immediately. Other listeners
  see prefix mode turn on and off in order.
- Failed terminal setup and disposal release observers, sibling panes and
  owned elements even when a cleanup step throws. Closing a window during
  addon activation leaves no new pane subscriptions behind.

## [0.13.0] - 2026-12-29

### Changed

- `capturePaneScreen` from `/browser` takes a tmux pane ID such as `"%3"`.
  Pass the `pane_id` from discovery directly. A window ID or a bare number
  cannot accidentally select a pane with the same number.
- Raw `subscription-changed` fields use `null` for tmux's dash. Zero remains
  a valid ID or window index. Check for `null` instead of `-1`.
- Low-level input, size and subscription calls that need no tmux command
  return `null`. Callers sharing an in-flight command get its real reply.
  Upgrade both ends of WebSocket and Electron bridges together.
- Raw subscriptions require a native tmux scope. Use `""` for the attached
  session, a pane or window ID for one resource, or `"%*"` and `"@*"` for groups.

### Fixed

- A malformed creation reply with one trustworthy window and pane pair
  preserves that address on the launch error.
- Formatted replies handle CRLF without trimming captured bytes. Invalid
  UTF-8 in encoded text fields is reported instead of changing a path.
- Unknown percent lines outside replies surface as `unguarded-line`.
  Out-of-range octal escapes follow the malformed escape rule.
- Invalid sizes, resource IDs and launch options fail before they can
  affect another target.

## [0.12.0] - 2026-12-29

### Changed

- The `topology-error` event now carries a `TopologyError` from `/protocol`.
  Check `error.kind` to distinguish listing failures, automatic flow control
  and output loss. Callers that used `error.paneId` to identify a failed
  pause or continue should check for `"flow"` first.
- Window and session readers retain the bytes that fit within the 4 MiB
  buffer. An `"output-loss"` error reports the byte count and reason,
  including when a connection ends before tmux answers.

### Fixed

- Opening or closing an unrelated window no longer discards a useful pane
  listing. Delayed replies from an earlier connection cannot change where
  the current connection sends output.
- A failed lookup no longer counts as proof that a pane disappeared.
  An Electron client can continue routing output after a refused command
  on a live connection.

## [0.11.0] - 2026-12-29

### Changed

- `watchFormat` uses `target` on both the Node client and `/browser`.
  Use `"%*"` for all panes or `"@*"` for all windows in the attached
  session. Each group uses one native tmux subscription. Individual pane
  and window IDs report `unavailable` outside the session and resume when
  the resource becomes available again.

### Removed

- Replace `what` with `target` in `watchFormat` calls. For `what: ""`, omit
  the selector. Passing `what` now throws before subscribing. The protocol
  method `subscribeRaw(name, what, format)` is unchanged.
- Remove `completeOnly` from calls to `attachLineSink` and `followPane`.
  Both readers deliver the first line they observe after attachment or a
  gap, even if it starts mid-line. Disposing either reader delivers any
  remaining partial line.

## [0.10.0] - 2026-12-29

### Changed

- Each `attachLineSink` reader now receives its own final partial line
  when it detaches, even if another reader has the same scope. A confirmed
  pane closure also delivers that pane’s tail while the reader continues
  following other panes. Use `completeOnly: true` for terminated lines
  whose beginning the reader observed.
- `createTextStreamSink` supports multi-pane scopes. It decodes UTF-8
  separately for each pane.

### Fixed

- Late readers no longer inherit earlier bytes from another attachment.
  A gap discards the interrupted text. Moving a pane between windows
  no longer leaves readers using stale window membership.
- Idle suppression and bridge backpressure share one pause decision
  per pane on each control client. Closing a slow peer cannot resume
  an idle pane. A refused automatic action remains observable and
  does not count as a successful change.

## [0.9.0] - 2026-12-29

### Changed

- Each window terminal owns its size on a shared client. Direct, Electron
  and WebSocket consumers can use `client.claimSize()` and
  `claim.setTerminalSize(windowId, width, height)` for the same behavior.
  Custom window terminal connections must forward `claimSize()`. Upgrade
  both sides of a bridge together for the new `sizeClaim` RPC.
- Bridge hosts can observe automatic resource failures through
  `onResourceError` in Electron or the WebSocket `resource-error` event.

### Fixed

- Retrying a refused resize or cleanup sends the outstanding change.
  Disposing a terminal releases its overall and per-window sizes. If
  cleanup still fails after one retry, the terminal reports the failure
  with a `retry()` function through `onError`, including in React.
- Peers sharing a tmux client share matching subscriptions. A late reply
  or a departing peer cannot cancel a surviving peer’s subscription.
  Reinstalling a bridge on a borrowed client preserves the same ordering.
  A closing socket cannot start a call after delayed authorization.
  Failed setup no longer consumes a later request for layout coverage.
- A slow reader that catches up during a pause gets a matching resume
  after tmux accepts the pause. A refused resume gets a bounded retry
  even when the pane cannot send more output.

## [0.8.1] - 2026-12-29

### Fixed

- An unknown command resembling an internal reply marker now returns
  tmux’s own error. The next caller keeps its reply and connection.
- Raw replies and pane captures on tmux 3.2 through 3.6 preserve unrelated
  guard-shaped rows, including a literal `%end` followed by `%begin`.
  If the same boundary between a command and the following block appears
  twice, `execute()` reports the ambiguity instead of returning a truncated
  capture. An orphan guard ends the connection with a diagnostic.
- Direct, Electron and WebSocket clients reject invalid named subscriptions
  with `TmuxInvalidCommandError` before sending. Callers that previously
  caught `RangeError` or a bridge error for these inputs should catch
  `TmuxInvalidCommandError`.

## [0.8.0] - 2026-12-28

### Changed — breaking

- See the [0.7 migration guide](README.md#migrating-from-07).
  Observe a live workspace with `watchServer` from `/mobx`. Use
  `connect()` for scripts. A client owns `panes()`, `launch()` and
  `watchFormat()`. Use `/protocol` and `/transport` for custom clients.
- MobX and native connections accept the same `session` target.
  Optional MobX values and missing snapshot fields use `undefined`.
  Save a checked `PaneTarget` from `focus.location` or a session link.
  It keeps `session_id`, `window_index`, `window_id` and `pane_id`.
- The borrowed browser connection supplies `watchTree` for display.
  WebSocket imports are split by role. Removed the aggregate
  `/websocket` entry, duplicate mock codecs and internal test helpers.
- `WebSocketTmuxClient.connect()` waits for welcome across retries and
  rejects on permanent failure or close. Session switches interrupt
  readers. A checked preview ends when its window slot disappears.

### Added

- MobX `watchValue` receives the first available value and subsequent
  changes. Observe health separately with `observation` or receive
  individual notifications on `server.on`. Reported layout changes
  reach observers in order, including a zoom and immediate restore.
  Samples can still miss changes between reads.
- Launch a program with a required working directory on tmux 3.6 or
  later. Pass the result to `server.pane(job)` to observe the live pane,
  share the window with `review.linkWindow(job)`, and unlink the returned
  location independently. The original result retains its checked actions.
- Pane snapshots include process and exit evidence. A client can request
  extra tmux format fields when listing panes. `connect({ signal })`
  allows canceling a pending attach.

### Fixed

- A completed exit reply wins over a subsequent disconnect in the same
  read. A pane moved to a different window cannot satisfy an old wait.
- An unrelated unlink no longer breaks a live preview. Pane and window
  terminals refuse keystrokes on stale pictures through `onError`.

## [0.7.0] - 2026-12-18

- Added saved pane previews, command runs, unlinking a window and saving
  the focused location. See the [release notes](https://github.com/promptctl/tmux-control-mode-js/releases/tag/v0.7.0).

## [0.6.0] - 2026-12-18

- Added cross-session observation and retained exits. See the
  [release notes](https://github.com/promptctl/tmux-control-mode-js/releases/tag/v0.6.0).

### Fixed

- `./window-terminal` and `./pane-stream`: an alternate-screen refresh draws
  only the program's viewport. A view opened during the program restores the
  main screen, cursor and bounded scrollback when tmux reports the return.
  Views that already have a usable main buffer can restore it in place.

### Added

- `./websocket`: `truncateCloseReason(reason)`, the cut a WebSocket close
  reason needs to fit its close frame, for a host that closes its own sockets
  beside the bridge's.
- `./electron/renderer`: `IPC`, the bridge's channel names, so a preload can
  let its page use exactly those channels.
- `./electron/main`: `livePage(event)`, the page life the bridge's proxies
  follow. It returns the `LivePage` that sent `event`, or `undefined` when
  that page has ended, so a host's own IPC can refuse a message from a page
  that has ended. `LivePage.watchEnd(onEnd)` tells when the page ends, so
  what the host opened for it closes with it: its WebContents is destroyed,
  it commits a new document, its renderer dies, or a failed load commits an
  error page. Watch a page while handling the message that named it: a
  reload can reuse the page's frame host, and a page that ended that way
  first looks like the page after it.
- `./chaos`: `Clock`, a clock that reads its time (`now()`) and sets a timer
  it can take back (`after(ms, fn)`). `ManualClock` is one, so a deadline or
  a backoff kept on a `Clock` runs on it in a test, in the same order as its
  `schedule`d callbacks.

## [0.5.1] - 2026-11-30

### Fixed

- `./window-terminal`: a pane taken again just after its program filled a
  row to the last column keeps that row whole, and the program's next
  character starts the next row, as it does in tmux. It overwrote the row's
  last character.
- A command's reply carries names, paths and a pane's captured text as tmux
  holds them, whatever the locale the library runs in. `spawnTmux`, and so
  `watchServer`, starts tmux's control client as UTF-8 (`-u`). Before, in a
  locale without UTF-8, as under launchd or systemd, tmux replaced each
  non-ASCII character, tab and escape of a reply with `_`: a pane could not
  be drawn, and every read of the reactive model failed.
- `./mobx`: a pane's screen is drawn at the pane's new size as soon as tmux
  announces a resize, split or zoom that changes the pane's size. Before,
  output after a resize was drawn at the old width for up to a second, so
  `find` could place text wrongly.
- `./mobx`: in the watcher's own session a pane's `geometry`, and its window's
  size and `zoomed`, are read again as soon as tmux announces a new layout, so
  they move with a resize, split or zoom at once and stay tmux's own, with
  `pane-border-status` or scrollbars too. A layout tmux sends that cannot be
  read is listed in `failures` as `layout @<window>`, until a readable one
  comes or the window is gone.
- `./mobx`: `focus` follows a switch to a window or session made that moment at
  once, and a client's view is read again as a switch moves it. Before, focus
  read `undefined` until tmux's next report, up to a second later.
- `./mobx`: an observed screen reads each cell once per output into one string
  and one list of columns per row. Before, every output also built a new array
  for each cell.

## [0.5.0] - 2026-11-29

### Changed — breaking

- `./window-terminal` needs `@xterm/xterm` 6 (peer `^6.0.0`, was `^5.5.0`);
  renderer addons move with it (`@xterm/addon-webgl` 0.19; there is no canvas
  addon for xterm.js 6). A pane whose view follows its output now keeps
  following when it grows. Under xterm.js 5.5 it could stop: when output
  landed before the scroll event the browser raised for the taller viewport,
  xterm.js read that event as the person scrolling and held the view rows
  above the bottom. xterm.js 6 keeps the scroll position itself. Its
  scrollbar, drawn over a pane's last column, is hidden, as the old one was,
  so the theme's `scrollbarSlider*` colors draw nothing. The terminal owns `xterm.overviewRuler`, which replaced
  `overviewRulerWidth`, so a host that passes it gets a `RangeError`, as
  `windowsMode` still does: xterm.js 6's typings dropped it, but xterm.js
  still acts on it.

- `xterm.allowProposedApi` (`./window-terminal`) is the terminal's: a pane
  counts cells through xterm.js's proposed Unicode API, so it is always on,
  and a host that passes it gets a `RangeError`. A host that loaded
  `@xterm/addon-unicode11` for emoji widths drops it, and the option with it.

- `decodePaneOutput` (`./websocket`) returns `OutputMessage`, and a frame
  with any flags bit set throws `BridgeProtocolError`. It used to accept an
  "extended" frame carrying an `age` that `encodePaneOutput` never wrote, so
  this package's bridge never sent one; a custom server that does now fails
  every pane-output frame. `./websocket` and `./websocket/protocol` no longer
  re-export `PaneOutputMessage`; import it from `./protocol`, where
  `OutputMessage` and `ExtendedOutputMessage` already are.

- `./electron`: main replies to an invoke on `IPC.event`, as an
  `InvokeReplyMessage`, so the reply follows every event sent before it.
  `IpcRendererLike.invoke` takes one `InvokeCall` (`{ proxy, id, request }`)
  and resolves to an `InvokeReturn`. A preload that forwards
  `invoke(channel, arg)` as is keeps working. A custom `IpcRendererLike` that
  answers invokes itself, such as a test fake, returns
  `{ via: "invoke", result }`. Main and renderer must come from the same
  version.
- `./electron`: each `TmuxClientProxy` is its own peer in main, named by a
  `ProxyId` it picks. `IPC.event` carries an `AddressedEvent`
  (`{ to, msg }`), and the proxy named takes it; `IpcRendererLike.send`
  names the proxy sending (`send(IPC.register, proxy)`,
  `send(IPC.ack, proxy, ack)`). A preload that forwards a listener's one
  argument and `send`'s arguments as is keeps working; a hand-written
  `IpcRendererLike` or `WebContentsLike` takes the new shapes.
- `./electron/main` no longer exports `WebContentsSink` or
  `attachWebContentsSink`. Their bytes went to the page unaddressed, which
  no proxy takes now, and main never gives a host a proxy's address.
- `./window-terminal`: a `TerminalConnection` must emit each command's
  `begin` event in tmux's order with the pane bytes, before the command's
  reply resolves. `TmuxClient`, `WebSocketTmuxClient` and the Electron
  `TmuxClientProxy` do. A seed over a connection that does not fails with
  `lastError`, and the pane goes live with no picture.
- A closed `TmuxClientProxy` answers every call `BRIDGE_CLOSED`, as a closed
  WebSocket client does, so `isConnectionGone` reads it as gone. Calls in
  flight at `close()` used to get `BRIDGE_ABORTED` from main.
- `./electron`, `./websocket`: `outputHighWatermark` and
  `outputLowWatermark` apply to each peer's unacknowledged bytes for a pane:
  a pane pauses when one peer is that far behind, and resumes when no peer
  is. They used to apply to the total across peers, so a pane with many
  viewers paused sooner, and Electron proxies each holding a partial ack
  batch could keep a paused pane from ever resuming.
- `./electron`: main opens a proxy's peer on its `IPC.register` only. An
  invoke naming a proxy its page never registered answers `BRIDGE_ABORTED`
  instead of opening a peer.

### Added

- `Outcome` is exported from `./browser`, as from the root entry.

- `./mobx`: a tmux server as MobX observables (`watchServer()`). Sessions,
  windows, panes and clients, the focused pane and where its client shows
  it, the panes on screen, each pane's mode, title, command, path, process,
  exit, tty and cursor, any format variable, and a pane's screen as text
  with where a string is on it. A value is read from tmux only while
  observed. `connection` says why the model closed, `held` what it holds
  open on the server, and `failures` what failed. Needs the optional peers
  `mobx` 7 and `@xterm/headless` 6, and tmux 3.4.

- `TmuxClient` emits `unguarded-line` for each line tmux writes outside a
  command's reply once connected, such as what a `run-shell` hook prints.
  It dropped them. The WebSocket and Electron bridges carry the event.

- `checkTmuxVersion(client, required)` resolves to the live version, or to
  the required and live versions when it is older. `getServerPid(client)`
  reads the server's pid. `CLIENT_LOOP_MIN_VERSION` (3.4) and
  `PaneProcessStatus` are exported.

### Fixed

- `paneCwd` reads a path that ends in a carriage return whole. It dropped
  the carriage return as line-ending residue.

- A connection tmux refuses at its start closes with every line tmux wrote
  before refusing, in order, in `exit` and in every rejection. It kept only
  the last.

- `./window-terminal`: a pane report tmux sends that cannot be read is a
  `subscribe` error on `lastError`. It was skipped.

- A window terminal draws a pane again after `respawn-pane`. tmux clears a
  respawned pane's screen without writing any output, so the old process's
  text stayed until something drew over it. The pane's report now carries
  its pid, and a new pid takes the pane again.

- A window terminal takes a pane once when tmux resumes its output
  (`%continue`) after the capture was sent but before tmux ran it. It took
  the pane twice, the first capture thrown away though it was whole.

- `newWindow` and `respawnPane` start a process whose `cwd`, `command` or
  `environment` holds a newline. They rejected it with a `RangeError`; a NUL
  still rejects. `paneCwd` reads a path holding a newline, which it rejected
  with a `TmuxReplyFormatError`. Every argument the library quotes carries a
  newline the same way.

- `./window-terminal`: a capture whose pane-state reply is malformed fails
  as a `TmuxReplyFormatError` on the `seed` error seam, and the pane keeps
  what it showed. It used to be drawn anyway, with the cursor at the end of
  the captured text and the terminal modes left as they were.

- `./window-terminal`: a pane draws at tmux's size from its first frame.
  tmux reports a pane's size to a control client only for a pane in that
  client's session, and only at its next check, up to a second later, so a
  pane in another session stayed blank and any other pane waited for the
  report. Each capture now reads the pane's size with its contents, and is
  drawn at that size.

- `./window-terminal`: a zoom undone at once leaves the pane drawn at the
  size it went back to. A capture was drawn at tmux's last size report,
  which tmux sends at most once a second and only when it changed, so a
  capture taken while zoomed could be drawn at the wrong size, with nothing
  to take the pane again. A capture is now drawn at the size it was taken
  at. A pane is taken again when its window's `%layout-change` resizes its
  cell (sent at once for every resize and zoom), or when tmux reports a
  size the newest capture is not at (border status and scrollbars resize a
  pane with no layout change). A capture in flight when the pane resizes is
  still drawn, then the pane is taken again, so a pane resized continuously
  keeps showing its output.

- `./electron`: proxies on one page no longer share what they hold.
  Closing one left the page's other proxies deaf to every event, so a
  `PaneStream` over one failed every seed; one proxy's `unsubscribe` ended a
  subscription another still held; a new proxy made every proxy on the page
  bootstrap again; and the fastest proxy's acks resumed a pane a slower one
  had not drained. `close()` releases the proxy's own subscriptions, size
  claims and unacked bytes, and nothing of the others'.

- `./window-terminal`: a pane's scrollback holds its history once, however
  often it is captured again. Each resize, `%continue` or reconnect wrote
  the history in again under what was already there, so a pane resized
  three times scrolled back through it three times. Each capture now
  replaces the scrollback with tmux's history, so a view scrolled back in
  a pane moves when the pane is captured again. A redraw also no longer
  leaves the tail of an old row under a shorter new one, or fills the
  cleared screen with a colour the program had saved. A redraw is drawn
  outside any scroll region the program set, then restores tmux's region.

- `./window-terminal`: a pane seeded while its program prints draws each
  line once. Every byte that reached the client during the capture was
  replayed after the snapshot, so lines tmux had already drawn into it
  appeared twice.

- A pane counts a character's cells as tmux does, with nothing from the host:
  an emoji two, a character with VS16 two (⚠️), an emoji newer than Unicode
  11 two, and a ZWJ sequence, a skin tone or a flag one character. Before,
  xterm.js's Unicode 6 table counted an emoji one cell, and whatever followed
  it on the line drew a cell left of where tmux had it.

- `./window-terminal`: a host that loads a renderer addon (`@xterm/addon-webgl`,
  the canvas addon) through `addons` gets panes laid out in the cell that
  renderer draws. They were laid out in the DOM renderer's wider cell, so each
  pane's xterm fell short of its box and the gap grew with its columns.
- `tmuxSocketDir()` (and so `listTmuxSocketNames()`) honors `TMUX_TMPDIR`
  as tmux does: `$TMUX_TMPDIR/tmux-<UID>`, or `/tmp/tmux-<UID>` when it is
  unset or empty. It named `/tmp/tmux-<UID>` whatever the environment said.
- `disableCrossSessionLayoutChange()` resolves when the subscription
  already does not exist (`isAlreadyUnsubscribed`): the connection is gone
  and took it along, or a bridge answers `BRIDGE_UNKNOWN_SUBSCRIPTION`.
  It used to reject with that error. A refusal from a live tmux still
  rejects.
- `./window-terminal`: a pane taken again draws its line-drawing characters
  as tmux shows them, and keeps origin mode if its program set it. A
  captured row that ended on a coloured cell no longer paints the blank end
  of the next row with that colour.

## [0.4.0] - 2026-11-16

### Changed — breaking

- `./window-terminal` takes the host's xterm.js options as `xterm`
  (`XtermOptions`: `ITerminalOptions` less the ones the terminal sets) in
  place of `appearance` (`Appearance` is gone), at mount and through
  `update()`, and every pane has them. A key xterm.js does not have, a value it refuses, or a non-finite `lineHeight` or `letterSpacing` throws
  `RangeError` there. `xterm` refuses `scrollback` (`history` sets it),
  `tabStopWidth`, `windowOptions` and `overviewRulerWidth`, as well as the
  sizes and modes tmux owns. The React component updates each setting on
  its own, and a prop taken away returns to its default.
- `createWebSocketBridge` types the connection identity: the identity
  `authenticate()` attaches reaches `createClient`, `disposeClient`,
  `authorize` and `onEvent` as the app's own type. The type is inferred from
  an inline `authenticate` listed before those hooks; otherwise name it,
  `createWebSocketBridge<User>(…)`. An accept names its identity
  (`{ ok: true, identity: undefined }` for none). Either leave `authenticate`
  out or pass a hook: `authenticate: cond ? hook : undefined` no longer
  compiles. `WebSocketBridgeOptions<Identity>` requires `authenticate`: an
  options object typed `WebSocketBridgeOptions` with none becomes
  `WebSocketBridgeOptions<undefined>` with
  `authenticate: () => ({ ok: true, identity: undefined })`. An options object
  typed for one identity is not assignable to another's.
  `ConnectionIdentity` is gone; `Authenticate<Identity>` is the hook's type.
- The free functions `setSize`, `setWindowSize` and `clearWindowSize` are
  gone: call the connection's methods of the same names (`ClientSizeSurface`).
  They sent `refresh-client -C` through `execute()`, past the client's size
  claims. A connection of your own sends the `./protocol` encoders
  (`refreshClientSize`, …) through `execute()`.
- `TerminalConnection` (`./window-terminal`) also requires
  `ClientSizeSurface`. `TmuxClient`, `WebSocketTmuxClient` and the Electron
  renderer client have it.
- The bridge wire gains `setWindowSize` and `clearWindowSize`; upgrade server
  and client together.
- `WebContentsLike` requires `mainFrame` and `isCrashed`, and takes
  `did-navigate`, `render-process-gone` and `did-fail-load` listeners;
  `IpcMainEventLike` requires `processId` and `frameId`. Electron's
  `WebContents` and IPC events have them; a hand-written fake needs them.
  `./electron/main` exports these types.
  `WebContentsSink` needs only `send` and `isDestroyed`.
- The Electron IPC interfaces type each channel's arguments. `IPC.event`
  carries `IpcEventMessage` (an `EmitterMessage` or an `OutputMessage`):
  `WebContentsLike.send` takes `IPC.event` and one `IpcEventMessage`, and
  `IpcRendererLike.on`/`removeListener` take `IPC.event` with a listener
  `(event, msg: IpcEventMessage)`. `IpcRendererLike.send` takes
  `IPC.register` or `IPC.unregister` alone, or `IPC.ack` with an
  `AckMessage`; `IpcMainLike.on`/`removeListener` take those three
  channels. `IpcRendererLike.invoke` takes `IPC.invoke` and an
  `InvokeRequest` and resolves to an `InvokeResultEnvelope`;
  `IpcMainLike.handle`/`removeHandler` take `IPC.invoke`, whose listener
  returns a `Promise<InvokeResultEnvelope>`. Electron's `ipcMain` and
  `WebContents` are still assignable. A preload wrapper whose `invoke`
  returns `Promise<unknown>` no longer is: type it as `IpcRendererLike`
  and return `ipcRenderer.invoke(channel, req)`, which needs no cast. A
  hand-written fake that sends other channels or arguments no longer
  compiles. `./electron/main` and
  `./electron/renderer` export `IpcEventMessage` and
  `InvokeResultEnvelope`; `./electron/renderer` also exports
  `IpcRendererOnListener`.
- The Electron main bridge refuses IPC from subframes (an invoke answers
  `BRIDGE_ABORTED`): a renderer's peer is its page's main frame.
- A watcher passes `watchServerOptions` to its `TmuxClient`. Without it the
  client's size methods clear the `ignore-size` flag `watchServerArgs` sets,
  and the watcher resizes windows.
- A `SendResult` refusal states `closing`: `true` when the transport is
  ending (its `onClose` has fired or will, and it refuses every later send),
  `false` otherwise. A `TmuxTransport` of your own must set it.
- `TmuxClient.execute()` after the connection closed rejects with
  `TransportClosedError` and the `exit` reason, as a command pending at the
  close does; it was `TransportSendError`. `TransportSendError` now means a
  transport that is not ending refused the send.
- `TopologyEpochTracker.isLatestBootstrap` is also false after
  `supersedeAll()`.
- `PaneTopologyManager.updateWindow` and `unplaceContradicted` return
  `Contradiction.lostPanes`, the tiled pane ids the listing or layout
  dropped, in place of `lostTrack: boolean`; `Contradiction.left` is now
  `leftWindows`. Ask about each lost pane (`list-panes -t %P`) instead of
  re-querying the whole server.
- `TopologyEpochTracker.isWindowRefreshCurrent` is gone: call
  `isListingCurrent(windowId, gen)` with the gen of the query that listed the
  window, a window refresh's or a locate's. `startLocate()` returns a gen of
  its own, and `isLocateCurrent` is false only once something supersedes
  every query. `invalidateWindow` no longer supersedes the window's listings
  in flight: the window refresh you start after it does.
- `execute()` numbers the command lines it writes and follows each with a
  sentinel line, `tmux-control-mode-js-sentinel-<number>`, whose parse error
  ends the line's reply (SPEC §5.6). A line tmux runs several commands for
  (`a ; b`, `if-shell`, `source-file`, `run-shell -C`) resolves with all their
  output, or rejects with the first that failed; before, its extra blocks
  answered the commands queued after it. A blank, comment-only or `%hidden`
  line is sent and resolves with no output. A sentinel reply for a line other
  than the one being answered ends the connection, and so does a reply to a
  command written past the client onto its transport. Each line costs tmux
  one more command and block. A `TmuxTransport` fake
  answers the second line of each send as tmux does: an `%error` block
  reading `parse error: unknown command: <that line>`. `MockTmuxServer` does.
- A block's `begin` event is announced when the block closes, just before its
  `end` or `error`. A sentinel's block is never announced.
- A `WebSocketTmuxClient` no longer retries a close in 4400–4499, the
  bridge's refusals, the auth denial's default 4401 among them: it ends
  `closed` / `refused`. An `authenticate` hook whose denial a retry may
  outlast (a rate limit, a credential minted afresh per attempt) returns a
  `code` outside that range, such as 1013 (Try Again Later).
- A WebSocket bridge whose `authenticate` hook throws reports
  `BRIDGE_INTERNAL` and closes the socket with 1011, not `BRIDGE_AUTH_DENIED`
  and 4401, so a `WebSocketTmuxClient` retries it: a throw is a fault (an auth
  backend's outage), not a decision. A denial the hook returns closes as
  before.

### Added

- `addons` (`./window-terminal`, and the React component): a factory each
  pane calls once for the xterm.js addons it loads (Unicode 11, web links).
  With `xterm.linkHandler`, an OSC 8 link with a custom scheme reaches the
  host's `activate`. An addon that throws as a pane opens is an `onError`
  (`render`), and that pane stays empty (README).
- `letterSpacing` is part of the measured cell, so the sizing solver lays
  out the grid xterm draws at any spacing.
- `sendKeyBytes(client, target, bytes)` (`.`, `./browser`; the encoder in
  `./protocol`) sends raw bytes to a pane through `send-keys -H`, for input no
  text can carry, such as a legacy mouse report's coordinates ≥ 0x80. An
  xterm.js host forwards `onData` as its UTF-8 bytes and `onBinary` through
  `latin1ToBytes`, which `./browser` now exports too (`KEYMAP.md`).

- `ConnectionState` gains `{ status: "closed", reason: "refused", error }`:
  the server refused the connection for good, and `error` is the bridge's
  fatal error (`BRIDGE_AUTH_DENIED`, `BRIDGE_REFUSED`), or a `BRIDGE_CLOSED`
  with the close's reason from a server that sent none. A
  `WebSocketTmuxClient` ends this way, without retrying, on a close in
  4400–4499 — the bridge's auth denial (4401), or a `createClient` that throws
  `new BridgeError("BRIDGE_REFUSED", reason)` (4403). A `WindowTerminal` on
  it is `gone` at once. The bridge wire gains the `BRIDGE_REFUSED` error
  code; an older client reads it as a protocol fault and retries.
- `ClientSizeSurface` (exported from `.` and `./browser`): `setSize`,
  `setWindowSize` and `clearWindowSize` as methods of a connection.
- `TmuxClient.claimSize()` returns a `ClientSizeClaim` (exported from `.`):
  one consumer's share of the client's size, withdrawn by `release()`. tmux
  holds the latest live claim's overall and per-window sizes, and the client
  counts toward window sizes (`ignore-size` off) only while some claim
  declares one. `TmuxClient`'s own size methods are one such claim. A size
  outside 1..10000 is refused before it is sent.
- `TmuxClientOptions.ignoreSize` and `watchServerOptions`: a client spawned
  with `ignore-size` keeps it whatever sizes it sets.
- `TopologyEpochTracker.supersedeAll()`: makes every query in flight stale
  without starting a bootstrap, for a connection that was replaced, lost or
  closed.

### Fixed

- In the window terminal, a click in a pane whose program asked for legacy
  (X10/normal) mouse reports reaches the program byte-exact. xterm.js emits
  those reports on `onBinary`, which the terminal did not forward.
- A window terminal disposed from an `onError` or `onState` listener leaves
  no pane stream attached and no subscription on the connection. The
  terminal calls its listeners once its own work is done, with its state
  already set, so an `onError` listener reads the state its error belongs to.
- In the window terminal, a pane recaptured before its first resize no
  longer draws twice the output that arrived behind the earlier capture, and
  a failed capture no longer blanks the pane: the pane keeps what it shows
  and the output that follows is written to it.

- A `WebSocketTmuxClient` no longer retries a connection the bridge refused
  for good, which spawned a tmux client per attempt on the server and showed a
  gone window as reconnecting for the whole retry budget. A `createClient`
  must throw `BRIDGE_REFUSED` for a target that does not exist; any other
  throw is still retried.
- A pane that leaves a window's layout, by exiting or by moving to a window
  of a session tmux sends no layout for, is asked about alone
  (`list-panes -t %P`), not with `list-panes -a`. That query no longer
  discards every window refresh in flight. The reply lists the pane's window
  and places the pane itself, as does the reply about a pane that printed
  before topology knew it: one round trip, not two.
- A command sent after tmux died but before its connection closed is no
  longer refused as one failed command: it settles at the close with
  `TransportClosedError` and the connection's end. So a window event read in
  that window reports no `topology-error` and sends no recovery query, and a
  bridge sends its browser no `BRIDGE_CLOSED` result ahead of the connection's
  own close. A topology query answered after its connection was lost no
  longer seeds the topology.
- A page that closes without `dispose()` no longer leaves its window size on
  the bridge's tmux client. Each bridge peer's sizes are a claim on the
  client the pages share, withdrawn when its socket closes or its Electron
  renderer's page ends — the WebContents destroyed, reloaded or navigated
  (into an error page too), or its renderer process crashed — so a departed
  page's window reads the other pages' size, or the other tmux clients' once
  no page declares one, under `window-size latest` and `smallest` alike. tmux cannot withdraw an overall
  size, so a departed page's overall size stays until another page sets one
  or no page declares any; a window terminal always sets both.
- A reloaded or navigated Electron renderer no longer inherits its old page's
  format subscriptions and byte forwarder. A message the old page still had in
  flight is refused (an invoke answers `BRIDGE_ABORTED`) instead of opening a
  peer the new page would inherit.
- A browser project that type-checks library declarations
  (`skipLibCheck: false`) without `@types/node` compiles against
  `./websocket`: `ServerWebSocketLike`'s close listener takes its reason as
  `Uint8Array | string`, not Node's `Buffer`. `ws` still satisfies it.
- The WebSocket bridge reads a browser's text frames as UTF-8. It decoded them
  byte-per-character, so non-ASCII text a browser typed into a call
  (`sendKeys`, `execute`) reached tmux garbled: `é` arrived as `Ã©`.

## [0.3.0] - 2026-11-15

### Changed — breaking

- `TopologyRouter`'s constructor takes a `DeliveryQueue` first:
  `new TopologyRouter(delivery, reportTopologyError, options)`. A transport
  adapter passes the queue its own entry points step through, so the
  router's sinks and error reports run after the adapter's transition. A
  sink now receives a chunk when the outermost step drains, not inside
  `dispatchBytes`, so an adapter must not reuse a chunk's buffer within
  that step.
- `WebSocketTmuxClient`'s frame handlers, public only so a module-level table
  could call them, are gone from its surface: `onWelcome`, `onResult`,
  `onDraining`, `dispatchEvent` and `emitError` are private, and `onPong`
  and `emitSynthetic` are removed.
- `PaneRecord` says whether its pane has a process. `pid`, `cwd` and
  `currentCommand` move into `process`, a `PaneProcessState` (exported from
  `.`, `./browser` and `./protocol`): `{ state: "running", pid, cwd,
  currentCommand }`, `{ state: "dead" }` for a pane `remain-on-exit` kept
  after its process exited, or `{ state: "empty" }` for a pane that never had
  one (`newEmptyWindow()`, `split-window -I`). Before, a pane with no
  process read as `pid: 0` and `cwd: ""`, its `currentCommand` the default
  shell's name or the exited command, and on tmux 3.7 a dead pane kept the
  exited process's pid. A
  running pane's `cwd` is `null` when tmux cannot read it, where it was
  `""`. Read `p.process.pid` after checking `p.process.state === "running"`.
  The bridge wire carries the new shape; upgrade server and client together.
- `listWindows`, `listPanes` and `listSessions` reject with
  `TmuxReplyFormatError` (carrying the command and the reply) when a reply
  line does not parse, where 0.2.0 skipped the line and a pane list read as
  one pane fewer. An id, size or count that is not an unsigned integer no
  longer parses, where it was `NaN`.
- `parsePaneList` is removed: it skipped a line it could not read. The
  topology bootstrap and window refresh now reject such a reply, which
  reaches `topology-error`, where a skipped line left that pane's output
  unrouted. `parsePaneListLine` also rejects an id beyond
  `Number.MAX_SAFE_INTEGER`.
- `listPanes` reads a pane whose process name holds a tab, as tmux on Linux
  can report it: `pane_current_command` is escaped like `pane_current_path`.
  It also reads a pane whose cwd or process name holds a newline, which tmux
  prints raw, splitting the pane's line. 0.2.0 dropped both panes from the
  list.
- `BrowserWebSocketLike` requires `removeEventListener` for the four event
  types, and `addEventListener` no longer takes an `{ signal }` option.
  `WebSocketTmuxClient` removes its listeners from a socket by handler
  identity, the one teardown both browsers and `ws` honor; `ws` ignores
  `signal`. A browser `WebSocket` or a `ws` socket satisfies the new shape
  as before; a hand-written socket or fake must add `removeEventListener`.
- `createWebSocketBridge` parses `rateLimit`: `maxCalls` and `windowMs`
  must each be an integer >= 1, and anything else throws
  `BRIDGE_INVALID_ARG` naming `rateLimit.<field>` and the value. A negative
  window used to disable the limit silently, `NaN` refused every call once
  the window filled, and `maxCalls: Infinity` no longer means unlimited —
  omit `rateLimit` instead.
- `ServerWebSocketLike.close` takes a `ServerCloseCode`, where it took any
  `number`: a number branded by the bridge as a code a server may send (the
  type is exported from `./websocket`). Calling `close(4000)` on a
  `ServerWebSocketLike` no longer compiles; an adapter whose `close` takes a
  `number` still satisfies the interface.

### Added

- `./window-terminal` renders one tmux window — every pane, laid out as tmux
  lays it out, with the borders and the active pane marked — into one
  container with xterm.js: `mountWindowTerminal(element, { connection,
  window })`. Each pane arrives seeded with its history, follows splits,
  closes and zoom, and takes the keys typed into it without changing tmux's
  active pane. The terminal reports `connecting`, `live`, `stale` (connection
  lost, last picture kept) or `gone`, and its size is a `Sizing` constraint:
  the box declares the window's size, or tmux's size is given and the font
  fits it. The box form, the default, needs tmux 3.3+: tmux 3.2 refuses the
  per-window size and applies the overall size that goes with it, so every
  box size resizes the session's windows. On 3.2 pass `{ window: "tmux",
  font: 14, fit: "both" }`.
  `./window-terminal/react` wraps it as `<WindowTerminal>`.
  `@xterm/xterm` (and `react` for `/react`) are optional peer dependencies
  needed only by those two subpaths; `.` and every other subpath still
  install nothing.
- `setWindowSize(connection, windowId, width, height)` and
  `clearWindowSize(connection, windowId)` (exported from `.` and
  `./browser`): the per-window forms of `refresh-client -C`, declaring this
  client's size for one window or dropping it. After its first per-window
  declaration a control client sizes every window of its session, using its
  overall size (`setSize`, 80x24 if never set) for the windows it declared
  nothing for (measured on tmux 3.8). Set the overall size too. Both need
  tmux 3.3+: tmux 3.2 reads `-C` only as the overall size and answers `bad
  size argument`. Their encoders, `refreshClientWindowSize(windowId, width,
  height)` and `refreshClientClearWindowSize(windowId)`, are exported from
  `./protocol`.
- `isAlreadyUnsubscribed(err)` (exported from `.` and `./browser`): whether
  an `unsubscribe` that rejected left the name holding no subscription —
  the connection is gone, or a bridge answers that this peer never held the
  name (`BRIDGE_UNKNOWN_SUBSCRIPTION`), as it does for an unsubscribe made
  during a reconnect.
- `PaneRecord.title`: the pane's title (`#{pane_title}`), as tmux stores it.
  The bridge wire carries it; upgrade server and client together.
- `SubscriptionSurface` (exported from `.` and `./browser`):
  `subscribeRaw(name, what, format)` and `unsubscribe(name)` as methods of a
  connection. `TmuxClient` gains them; `WebSocketTmuxClient` and the Electron
  renderer client already had them. Through a bridge they are the calls the
  bridge tracks per peer and ends when the peer goes away, where the same
  `refresh-client -B` sent with `execute()` outlives the page that sent it.
- `DeliveryQueue`, with its `Outcome` and `ReportError` types (exported
  from `.`): runs a transport adapter's entry
  points as run-to-completion steps and delivers what they post to
  listeners, sinks and error handlers once each step has committed. A
  delivery that throws is reported to the host as an uncaught error, and
  the deliveries after it still run.
- `WireSyntheticMessage` (exported from `./websocket/protocol`): the
  events a bridge's event frame carries beside tmux's own messages
  (`unsolicited-response`, `protocol-error` and cross-session layout).
- `truncateCloseReason` (exported from `./websocket/protocol`): cuts a
  WebSocket close reason to the 123 UTF-8 bytes a close frame carries,
  without splitting a character. Both halves of the bridge use it; the
  server used to cut at 123 characters, which a non-ASCII reason could
  overrun.
- A `shutdown-requested` bridge observability event, one per `shutdown`
  call: the `drainMs` it asked for, the `deadlineMs` the drain enforces, and
  whether it `joined` a drain already recorded. It is the bridge's own event,
  so it has no `identity`: code reading `ev.identity` must narrow on `kind`
  first, and a switch over `BridgeObservabilityEvent` needs this kind.

### Fixed

- A bridge's `rateLimit` window reads a monotonic clock, so a wall-clock
  step back no longer refuses a peer until the clock catches up.
- `WebSocketTmuxClient.close()` before the bridge's welcome sends no `bye`.
  0.2.0 sent it on any open socket, and the bridge read a `bye` before its
  welcome as a protocol error.
- A subscription name that is empty or holds `:` or whitespace is refused.
  tmux splits `-B name:what:format` at its colons, so such a name was sent
  as a different subscription from the one asked for, and nothing reported
  it. The `refreshClientSubscribe`/`refreshClientUnsubscribe` encoders
  throw `RangeError`, so `subscribeRaw(connection, ...)` and
  `unsubscribe(connection, ...)` reject with it on any connection, and so do
  `TmuxClient`'s new methods. A bridge refuses such a name from a peer:
  `WebSocketTmuxClient`'s and the Electron renderer client's methods reject
  with a `BridgeError` whose code is `BRIDGE_INVALID_ARG`.
- `WebSocketBridge.shutdown` called while a drain is in flight joins that
  drain: it settles with the first call, and peers are terminated at the
  deadline their `draining` frame named. Before, a second call with a
  shorter `drainMs` terminated every peer at its own, earlier bound. A peer
  whose handshake was in flight when the drain started is now welcomed and
  sent a `draining` frame with that deadline; before, it was welcomed as if
  no drain were running and terminated at the drain's end without notice.
- A socket `WebSocketBridge` refuses because a drain is in flight is now
  terminated at the drain's deadline if its peer never answers the close
  frame (its close handshake holds the drain open until then). One refused
  after the drain settled is terminated after one heartbeat cycle, interval
  plus timeout, and is unbounded with the heartbeat off. It also emits `connection-closed` (`BRIDGE_CLOSED`), and its
  close reason reads `bridge is shutting down`. Before, nothing in the bridge
  bounded that close handshake, `shutdown()` could resolve with the socket
  still open, and the refusal emitted no event. Separately, once the bridge
  has sent a connection a fatal error, it reads no more frames from that
  connection. Before, a `hello` arriving on such a socket (`ws` still
  delivers messages while closing) ran `authenticate` and `createClient`.
- Under `ws`, a socket `WebSocketTmuxClient` has let go no longer reaches
  the client. Before, `close()` followed by `connect()` let the first
  socket's late close event end the second connection, and the late `error`
  `ws` emits for a socket closed while connecting reached `onError` as a
  `BRIDGE_INTERNAL` "websocket error", so the next connection's clean exit
  read as `transport-error`. Now the client removes its listeners when a
  connection ends; an inert `error` listener stays on the old socket so its
  late `error` does not throw in the host.
- A `WebSocketTmuxClient` whose server sends a welcome it cannot parse
  (missing `limits`, a wrong type, or the negative `heartbeatIntervalMs` a
  previous release's bridge advertises) now fails the connection: it reports
  the `BRIDGE_PROTOCOL_ERROR`, closes the socket with code 4002 and the parse
  error as the reason, and the connection reads `closed` / `transport-error`,
  or `reconnecting` with that error under a reconnect policy. Before, the
  connection stayed `connecting` with the socket open, every call timed out
  and the reconnect policy never engaged. Any frame before the welcome other
  than a fatal `error` does the same: an event, pane output, a pong, a drain
  notice, or a result, which before could resolve a call the client had not
  yet sent. Once `ready`, a bad frame is still reported and the connection
  stays up; a second welcome is reported and no longer re-runs the
  handshake. Under `ws`, a socket the client has begun closing no longer
  delivers messages, as a browser's does not.
- A connection `WebSocketTmuxClient` decides is over — `close()`, a failed
  handshake, a missed pong — ends at the decision, not when the peer answers
  the close handshake. Before, a failed handshake or a heartbeat timeout left
  the connection `connecting` or `ready` until the socket's close event,
  which a peer that has stopped answering never sends. A heartbeat timeout is
  now reported through `onError` as `BRIDGE_CLOSED` "heartbeat timeout after
  Nms", the socket closes with code 4000 and that reason, and the connection
  reads `transport-error`, or `reconnecting` with that error, where it read
  as a clean `exit`.
- A `WebSocketTmuxClient` whose server never sends its welcome — an
  `authenticate` hook that never resolves, a bridge that never answers hello,
  a connection gone half-open after the upgrade, a socket that never opens —
  now fails the connection when the new `handshakeTimeoutMs` option (default
  10000) passes from the socket's creation: it reports `BRIDGE_CLOSED`
  "handshake timeout after Nms" through `onError`, closes the socket with code
  4000 and that reason, rejects queued calls, and reads `transport-error`, or
  `reconnecting` with that error under a reconnect policy. Before, the
  connection stayed `connecting` with the socket open, every call timed out
  and the reconnect policy never engaged. A handshake that legitimately takes
  longer — an `authenticate` hook slower than about 10s — now fails every
  attempt; raise `handshakeTimeoutMs` past it.
- An `authenticate` hook's denial whose `code` a WebSocket endpoint may not
  send (anything outside 1000–1003, 1007–1009, 1011–1014 and 3000–4999, such
  as an HTTP status like 401, or the client-only 1010) now closes the socket at once with 4401. Its
  `connection-closed` reason, `BRIDGE_AUTH_DENIED`, names the value and the
  denial's reason. Before, `ws` refused the close, the bridge swallowed the
  refusal, and the denied socket stayed open until the heartbeat deadline.
  A legal code still reaches the peer unchanged. The reason for a denial
  from a hook that throws, or returns such a code, now begins
  `authenticate failed:` (was `authenticate threw:`).
- A `createWebSocket` that throws is reported through `onError`, and the
  connection reads `transport-error` instead of a clean `exit`.
- A listener, a sink, `onError` or `onDraining` may call `close()` or
  `connect()` at any transition, and the client ends in the state its last
  call asked for. `TmuxClient`, `WebSocketTmuxClient` and the Electron
  `TmuxClientProxy` call consumer code only once the transition that caused
  it has finished. That is before a call from outside the client returns,
  and after the current listener returns for a call made from one. Before,
  a `WebSocketTmuxClient` callback that closed or reconnected mid-transition
  could leave a heartbeat timer or socket running on a closed client, or
  announce a connection the callback had ended.
  - Listeners hear events in the order the client reached them: `exit`
    before `closed`, and `ready` before `reconnected` before a `closed` its
    listener caused.
  - Each message tmux sends is one transition, so a sink a listener
    attaches or disposes takes effect from the next message, however the
    transport split its reads. A reply that a transport delivers
    synchronously from within `send()`, as `./mock` does, is part of the call
    that sent it.
  - A sink receives no `write` once its disposer or the connection's close
    has run, and `end` exactly once after its last write.
  - A listener that throws no longer interrupts the client's transition, the
    call that caused it, or the events after it, though it still skips the
    rest of that one event's listeners. Its error is reported to the host as
    an uncaught error, where before it left through whichever transport
    callback or method happened to be running.
- `execute()` rejects a command holding a NUL with `TmuxInvalidCommandError`,
  and nothing is sent. tmux ends a command line at a NUL, runs what precedes
  it and replies success, so `execute("new-window -e 'A=x<NUL>y' -- cmd")`
  opened a window running the default shell and resolved. This holds on
  `TmuxClient`, `WebSocketTmuxClient` and the Electron `TmuxClientProxy`.
  `sendKeys` still sends a NUL key: it writes keys as hex. The error's
  message now says why the command was refused and leaves the command out,
  since an `-e` value in it is often a credential and a bridge forwards the
  message to its peer; the command stays on `.command`.
- `WebSocketTmuxClient` now receives `unsolicited-response` and
  `protocol-error`. Its `on` accepted both names, but the WebSocket bridge
  never forwarded the events, so a handler compiled and stayed silent. Both
  bridges now deliver them to every connected peer; the README section
  "Events over a bridge" says which events reach a peer. Upgrade server and
  client together: an older `WebSocketTmuxClient` reports each such frame
  through `onError` as a non-fatal `BRIDGE_PROTOCOL_ERROR`.
- `toEventEmitter` now re-emits `unsolicited-response` and `protocol-error`,
  like tmux's own notifications. `connection-state`, `reconnected` and
  `topology-error` stay on the client's typed channels.
- A WebSocket result frame whose `tmuxError` is not a well-formed
  `CommandResponse` (numbers `commandNumber` and `timestamp`, a string array
  `output`, a boolean `success`) is now a `BRIDGE_PROTOCOL_ERROR` naming the field, instead of
  reaching the caller's `TmuxCommandError` as whatever arrived.
- `WebSocketTmuxClient` now checks every field of what a bridge sends against
  its type. A result whose `response` is not the shape its method returns (a
  `CommandResponse`, or the `listWindows`/`listPanes`/`listSessions` records,
  or `null`), or whose `error.code` is not a `BridgeErrorCode`, rejects the call
  with a `BRIDGE_PROTOCOL_ERROR` naming the field, for example
  `result(listPanes).response[0].pid must be a number`. An event frame
  carrying a tmux message with a missing or mistyped field is reported through
  `onError` the same way, for example
  `event.msg(window-renamed).name must be a string`, instead of reaching
  listeners. Before, a bad value reached the caller unchecked, and the failure
  came later, far from the wire. A field the type does not declare is dropped.
- `parseServerFrame` returns a `ReceivedServerFrame`: a result frame comes back
  as a `ReceivedResultFrame` holding its `id` and the frame unread, since what
  a result holds depends on the call it answers. `parseResultFrame(method, raw)`
  parses it as the answer to a call of `method`.
- A tmux line whose id or number field is not an unsigned decimal integer
  (`%output %x5 …`, `%window-add @12abc`) is no longer delivered as a message
  holding `NaN` (or `12`). Like a line with too few fields, it is now a
  `protocol-error`, which reports every line of a known type that the parser
  cannot read, not only a reply block's malformed terminator.
  `ProtocolErrorMessage` gains `kind`: `terminator` (the block's command
  rejects with `TmuxProtocolError`, as before, and only this kind carries
  `commandNumber`), `begin` (an unreadable `%begin`: no reply can be matched
  to its command any more, so `TmuxParser` reads no further line until
  `reset()` and `TmuxClient` ends the connection, rejecting every pending
  command and refusing any a listener issues, with `exit` reason
  `malformed %begin: "<line>"` (the line JSON-quoted) and state
  `closed`/`transport-error`), or `line` (anything else; dropped).
  `TmuxParser` takes its `onProtocolError` handler as a required second
  constructor argument (no longer a settable field), so no parser can miss a
  `begin` report. Upgrade a WebSocket bridge and its clients together: an
  older `WebSocketTmuxClient`
  reports a `begin` or `line` `protocol-error` frame through `onError`.

## [0.2.0] - 2026-11-13

### Changed — breaking

- `listWindows` and `listPanes` return structured records for the whole
  server instead of a raw `CommandResponse` for the current session or
  window. `listWindows(client)` resolves `readonly WindowRecord[]`
  (`sessionId`, `sessionName`, `windowId`, `windowName`, `width`, `height`)
  and `listPanes(client)` resolves `readonly PaneRecord[]` (`sessionId`,
  `sessionName`, `windowId`, `windowName`, `paneId`, `cwd`, `pid`,
  `startCommand`, `currentCommand`, and the pane's `width` and `height`);
  both query with `-a`. Names, cwd and commands arrive decoded as Unicode
  text, a cwd containing a tab or backslash survives intact, and a reply
  line that does not parse is skipped. Code that read `response.output` must
  read the records instead. `WebSocketTmuxClient` and the Electron
  `TmuxClientProxy` return the same records and the bridge wire carries
  them, so upgrade server and client together. The `WindowRecord` and
  `PaneRecord` types are exported from `.`, `./browser` and `./protocol`.
- `execute()` rejects a command that is not one non-empty line with the new
  `TmuxInvalidCommandError` (carrying `command`; exported from `.` and
  `./browser`) before anything is sent: an empty or whitespace-only string,
  a line whose first non-blank character is `#`, or a string containing a
  newline, a trailing one included. `execute("")` used to send a bare
  newline, which detaches the control client; a multi-line string ran as
  several commands behind one promise, and the extra replies answered the
  commands queued after it; a blank or comment line, which tmux does not
  answer, took the next command's reply, so every later reply went to the
  wrong caller. `TmuxClient`, `WebSocketTmuxClient` and the Electron
  `TmuxClientProxy` all check locally, and a bridge server answers such a
  call from a raw peer with `BRIDGE_INVALID_ARG`. Use `TmuxClient.detach()`
  to detach.
- `WebSocketTmuxClient` now rejects with `TmuxCommandError` when tmux answers
  a call with `%error`, instead of resolving with a `CommandResponse` whose
  `success` is `false`. This matches the Electron renderer proxy and a direct
  `TmuxClient`. Code that checked `!r.success` after awaiting a WebSocket
  `execute()` must catch instead. The wire carries this as a new
  `{ k: "result", ok: false, tmuxError }` frame, and the hello handshake has no
  protocol version, so a mismatch fails silently in both directions. A client
  from an earlier release talking to this server treats that frame as a
  protocol error. A client from this release talking to an earlier server
  still receives `{ ok: true, response: { success: false } }` and resolves
  it, so code written to catch never sees the failure. Upgrade server and
  client together.
- `WebSocketTmuxClient` has one connection-state surface. The deprecated
  `state` getter, the `onState` option and the `WebSocketTmuxClientState`
  type are removed; read `connectionState` or listen for the
  `connection-state` event, as on every other connection. While a server
  drains, `connectionState` now stays `ready` — it used to report `closed`
  with reason `exit` although the socket was open and calls in flight were
  still being answered. New calls are still refused with `BRIDGE_CLOSED`
  and `onDraining` still fires.
- `connection-state` reaches `ready` when the reply to the command tmux was
  started with closes, not on the first byte received, and `TmuxClient`
  tells that block from a reply to a caller by the `flags` field of
  `%begin`. A transport that writes guard lines itself (a custom
  `TmuxTransport`, a fake in a test, a replay) must write flags 0 on the
  block that answers the command tmux was started with and flags 1 on every
  reply to a command the client sent, as tmux does. With no flags-0 block,
  or with flags 1 on the first block, the client stays `connecting` even
  while its `execute()` calls settle; with flags 0 on a reply, `execute()`
  never settles. `MockTmuxServer` (`./mock`) writes its greeting with flags
  0 on `start()`.
- `CommandResponse.output` lines are no longer stripped of a trailing `\r`.
  The parser used to drop one from every line; it now does so only for
  protocol lines, so pane bytes read through a response block
  (`capturePane`, `capture-pane -p`) keep a real carriage return. On a
  transport that delivers CRLF line endings an output line can therefore end
  in `\r` — strip it where a reply is parsed as text
  (`line.replace(/\r+$/, "")`). `parsePaneListLine` and the record parsers
  behind `listWindows`/`listPanes`/`listSessions` already tolerate it.
- `TmuxTransport.send()` returns `SendResult`
  (`{ ok: true } | { ok: false; reason: string }`) instead of `void`. A send
  failure is now a representable outcome rather than a silent no-op — every
  transport the package ships, and every `TmuxTransport` a consumer
  implements, must state whether it accepted the command. Update the
  `send()` return type of a custom transport; `TmuxClient.execute()` rejects
  with the new `TransportSendError` (carrying `reason`) when a send is
  refused. `websocketTransport` refuses a send while its socket is not open,
  where it used to call `ws.send()` regardless, which throws on a connecting
  socket and drops the command on a closing one. `SendResult` is exported
  from `.`.
- `TmuxClient.detach()` likewise returns `SendResult` instead of `void`, for the
  same reason — a refused detach is now observable instead of silently dropped.
- `queryTmuxVersion` — and so `requestReport` — rejects with typed errors
  instead of a generic `Error`: the new `UnrecognizedTmuxVersionError`
  (carrying the raw `reported` reply) when tmux's reply is one line that is
  not a tmux version, and the new `TmuxReplyFormatError` when the reply is
  not exactly one line. It used to scan every reply line for anything that
  looked like a version. `queryClipboard` and the new `paneCwd`,
  `newEmptyWindow` and `respawnPane` ask the version first and reject the
  same way.
- `parseTmuxVersion` accepts only tmux's own version shapes (`3.2a`,
  `next-3.6`, `3.4-rc`, bare or after the program name) and returns `null`
  for anything else. Vendor tags such as OpenBSD base's `openbsd-7.4` used to
  read as tmux 7.4 and pass every version gate; strings with trailing text
  (`tmux 3.5 built 1.2`) no longer parse either.
- `createWebSocketBridge` and `WebSocketTmuxClient` parse `heartbeatIntervalMs`
  and `heartbeatTimeoutMs` at construction and throw
  `BridgeError("BRIDGE_INVALID_ARG", ...)` naming the option and value when
  one is not an integer number of ms in [1, 2^31-1]. `heartbeatIntervalMs: 0`
  remains the off switch; a negative interval used to disable the heartbeat
  silently and a non-positive timeout closed every peer with
  `heartbeat timeout after 0ms` one interval after hello. On the wire,
  `WelcomeLimits.heartbeatIntervalMs` is typed `HeartbeatInterval`
  (`0 | DurationMs`; the types and their parsers `parseDurationMs` and
  `parseHeartbeatInterval` are exported from `./websocket/protocol` and
  `./websocket`), and a client rejects a welcome advertising any other value
  as `BRIDGE_PROTOCOL_ERROR` — a server configured with a negative interval
  must be reconfigured to `0`.
- The same parsing covers every other ms and count option a timer or call
  limiter consumes. `createWebSocketBridge` parses `requestTimeoutMs` and
  `maxInflight` (an integer >= 1); `bridge.shutdown(drainMs)` rejects with
  `BRIDGE_INVALID_ARG` for a `drainMs` outside [1, 2^31-1] before any peer is
  told to drain, so `shutdown(0)` is no longer a "terminate now" idiom.
  `WebSocketTmuxClient` parses `requestTimeoutMs` and every field of
  `reconnect` (`maxAttempts` must be `0`, a positive integer, or `Infinity`;
  `initialDelayMs` and `maxDelayMs` are durations; `factor` is finite and
  >= 1; `jitterMs` is `0` or a duration; `maxDelayMs + jitterMs` must fit the
  timer range) whether or not reconnect is on — `maxAttempts: -1` used to
  disable reconnect silently and now throws. On the wire,
  `WelcomeLimits.requestTimeoutMs` is `DurationMs` and `maxInflight` is the
  new `PositiveInt` (parser `parsePositiveInt`, exported beside the others),
  so a welcome built from raw numbers no longer compiles, and a client rejects
  a welcome advertising `requestTimeoutMs: 0` or `maxInflight: 0` as
  `BRIDGE_PROTOCOL_ERROR`.
- The WebSocket server's `onEvent` `result` event for a call tmux answered
  with `%error` now reports `ok: false, code: "TMUX_ERROR"` instead of
  `ok: true`. Hosts that count `ok: false` results as bridge failures will
  see ordinary tmux errors (a mistyped command, a closed window) counted.
- `PaneTopologyManager.seed` and `updateWindow` entries carry a required
  `floating` flag (tmux 3.8 floating panes), and `updateWindow` returns what
  the update contradicted (`{ left, lostTrack }`) instead of `void`.
  `parsePaneListLine` returns a `PaneListEntry` (`paneId`, `windowId`,
  `sessionId`, `floating`), reading the flag from an optional fourth field;
  query with the new `PANE_LIST_FORMAT` (unquoted) and parse a whole reply
  with `parsePaneList`.
- `TopologyRouter`'s constructor takes a required `reportTopologyError` reporter
  as its first argument (`new TopologyRouter(reportTopologyError, options?)`),
  an `(error: Error) => void` the router calls with the `error` of each
  `topology-error` event. External consumers constructing a
  `TopologyRouter` directly (an advanced path — building a custom transport
  adapter) must supply it. An adapter also calls the new
  `onTransportLost(run)` the moment its connection drops, before it rejects
  the commands in flight.
- Four unions have new members, so a `switch` written to cover every member
  stops compiling until it handles them: `TmuxEventMap` / `EmitterMessage`
  (`.` and `./browser`: `protocol-error`, `unsolicited-response`,
  `topology-error` and the seven `cross-session-layout-*` events),
  `BridgeObservabilityEvent` (`./websocket`: six kinds, named under Added),
  `RpcMethod` (`./websocket` and `./websocket/protocol`: `listSessions`,
  `enableCrossSessionLayoutChange`, `disableCrossSessionLayoutChange`) and
  `ResultFrame` (`./websocket/protocol`: the `ResultTmuxErrorFrame` arm, so
  `!frame.ok` alone no longer narrows to the frame that has `error`). Two
  frame fields of `./websocket/protocol` are wider the same way:
  `EventFrame.msg` also carries the `cross-session-layout-*` messages, and
  `ResultOkFrame.response` is the result of the method that was called — a
  `CommandResponse`, the records of `listWindows`/`listPanes`/`listSessions`,
  or `null` for the two cross-session-layout calls — so code that reads
  `frame.response.output` must narrow first.
- Two types have new required fields, so code that builds one itself (a
  fixture, a fake) must supply them: `LayoutChangeMessage` (`layout` and
  `visibleLayout`; `windowLayoutFields`, from `./protocol`, builds them from
  the raw strings) and the `connection-closed` `BridgeObservabilityEvent`
  (`socketEnd`). Both are described under Added.

### Added

- `listSessions(client)` — a typed free function over `TmuxConnection`
  returning structured `SessionRecord[]` (`sessionId`, `sessionName`,
  `windowCount`, `attached`), mirroring `listWindows`/`listPanes`. Bridged on
  every RPC connector (Electron, WebSocket).
- `capturePane(client, paneId)` — reads a pane's whole history and screen as
  a `PaneCapture` (`bytes`, `lineCount`): escape sequences included,
  soft-wrapped lines rejoined, lines joined with `\n`. A free function over
  `TmuxConnection`, exported from `.` and `./browser`.
- `newWindow(client, { sessionId, command, environment, select, cwd })` opens
  a window in the session with that id (`listSessions()` reports it) and
  returns the new window's and pane's ids. `environment` is for the window's
  process alone, `select: true` makes the window the session's current one
  (otherwise it opens in the background), and an omitted `cwd` is where tmux
  starts a new window of that session. A `cwd` that does not exist does not
  reject: tmux starts the pane in `$HOME`, except tmux 3.3, which leaves it
  in the server's own cwd — the new `missingCwdFallback(version)` returns
  `"home"` or `"server-cwd"` for a `TmuxVersion`.
- `newEmptyWindow(client, { sessionId, select })` and
  `EMPTY_WINDOW_MIN_VERSION` (tmux 3.8) open a window whose pane has no
  process, and `respawnPane(client, paneId, { command, environment, cwd })`
  starts one in it or in a dead pane. Between the two a caller sets what must
  hold before the process starts, such as `remain-on-exit failed`, which keeps
  the pane of a command that cannot run. The README shows the three calls,
  and which new connections tmux refuses while a pane has no process.
  `respawnPane` rejects with `UnsupportedTmuxVersionError` below
  `RESPAWN_PANE_MIN_VERSION` (tmux 3.8): older tmux can crash its server when
  a pane is respawned while a control client is attached.
- `paneCwd(client, paneId)` and `PANE_CWD_MIN_VERSION` (tmux 3.7). The
  function reads the directory a new pane is in (the requested cwd with
  symlinks resolved, or tmux's `$HOME` fallback) with one call: any path it
  returns is the settled one, so a caller never polls for a changing value.
  Below 3.7 it rejects with `UnsupportedTmuxVersionError`, because older tmux
  forks the pane before the child changes directory. When tmux cannot read
  the cwd at all it rejects with the new `PaneCwdUnavailableError`.
- `watchServerArgs(targetSession?)` — arguments for `spawnTmux` that attach a
  connection which watches a whole server as an extra client: it never
  starts a server (`-N`), leaves the attached session's environment alone
  (`-E`), takes no part in window sizing (`ignore-size`) and moves to
  another session when its own ends (`no-detach-on-destroy`, tmux 3.6+).
  With a session name it attaches to exactly that session; with none, to
  the session a bare `tmux attach-session` would land in, for a consumer
  that has no name yet. The README lists what tmux still does for any
  attached client. `getOwnClient(client)` resolves the connection's own
  `OwnClient` — its tmux client `name`, its `pid`, and the `flags` tmux
  accepted — so a watcher can filter itself out of what it observes and
  confirm its flags took effect.
- `unsolicited-response` event on `TmuxClient`: tmux's reply to a command no
  caller sent, carrying the whole `CommandResponse` (output, and `success`
  false for a `%error`). One per command: the command line tmux was started
  with (`tmux -C list-sessions` now delivers its listing here), a hook a
  command set off (`after-*`, `command-error`), an `if-shell -b` or
  `run-shell -b -C`. Only the failure of the first startup command is also the
  `exit` reason; any other failure appears in this event only, whether or not
  the connection lives on. The Electron bridge forwards it to renderers; the
  WebSocket bridge does not.
- `protocol-error` event (`{ type: "protocol-error", commandNumber, line }`)
  on `TmuxClient`, emitted when a response block's `%end`/`%error` line is
  malformed. The command that block answered rejects with the new
  `TmuxProtocolError` (`commandNumber`, `line`, and the `output` collected so
  far) and parsing resumes with the next line. `TmuxParser` exposes the same
  detection as `onProtocolError`; the `ProtocolErrorMessage` type is exported
  from `./protocol`. `'*'` listeners receive the event and `isTmuxMessage` is
  false for it. The Electron bridge forwards it to renderers; the WebSocket
  bridge does not.
- `topology-error` event (`{ type: "topology-error", error }`) on every
  `TmuxClient`-shaped connection, emitted when the pane table that session-
  and window-scoped sinks route by could not be kept true: a bootstrap
  (`list-panes -a`) or a window refresh failed, or output held for unplaced
  panes overflowed the 4 MiB hold and the excess was dropped for those
  sinks. `error.message` says which, and for the
  first two `error.cause` is the underlying rejection. It distinguishes "no
  output because routing failed" from "no output because tmux is quiet" — a
  session/window-scoped consumer is no longer starved with no signal. A
  failure caused by the connection dropping, or superseded by a newer query,
  is not reported, and neither is a refresh that failed because its window
  is gone. `'*'` listeners receive the event and `isTmuxMessage` is false
  for it.
- Parsed layout geometry. `layout-change` messages carry `layout` and
  `visibleLayout` beside the raw strings: each a `WindowLayout`, either
  `{ kind: "parsed", panes }` with one `PaneGeometry` (`paneId`, `width`,
  `height`, `x`, `y`, in character cells) per tiled pane, or
  `{ kind: "malformed", reason }`. `parseWindowLayout(raw)` does the same
  for a layout string read any other way. Floating panes (tmux 3.8) are not
  in a layout string and so not in `panes`. The `WindowLayout`,
  `WindowLayoutFields` and `PaneGeometry` types are exported from `.`,
  `./browser` and `./protocol`.
  `windowLayoutFields(windowLayout, windowVisibleLayout, windowFlags)`, from
  `./protocol`, builds the group.
- Cross-session layout coverage. After
  `await client.enableCrossSessionLayoutChange()` a connection emits
  `cross-session-layout-change` (`sessionId`, `windowId`, and the same layout
  fields as `layout-change`) for windows in every session on the server, the
  attached one included — match on `windowId`, not `sessionId`. Enables are
  counted; each pairs with one `disableCrossSessionLayoutChange()`. Coverage
  rides on a global `window-layout-changed[9001]` hook and tmux's format
  subscriptions, so a change arrives up to about a second after it happens;
  the hook stays installed on the server after the last disable.
  The connection says what it could not cover instead of going quiet:
  `cross-session-layout-uncovered` (`windowIds`: the windows whose changes it
  cannot see — those whose own window or session hook shadows the global
  one, and every window while the global hook is removed; emitted on
  enabling and whenever the set changes, `[]` when coverage is whole, so the
  latest event is the current state), `cross-session-layout-overrun`
  (`lostEntries`), `cross-session-layout-hook-restored` (the hook had been
  removed and was reinstalled), `cross-session-layout-fetch-failed`
  (`windowId`, `reason`), `cross-session-layout-decode-error`
  (`skippedBytes`) and `cross-session-layout-repair-failed` (`reason`);
  after an overrun or a restored hook, re-read every window's layout.
  Available on `TmuxClient`, `WebSocketTmuxClient` (re-enabled after a
  reconnect) and the Electron `TmuxClientProxy`; a bridge forwards the
  events only to peers that enabled coverage, and reports a release of a
  departed peer's coverage that a live tmux refused through the
  `cross-session-layout-release-failed` `onEvent` (WebSocket) or
  `MainBridgeOptions.onCoverageReleaseFailure` (Electron). The message types
  are exported from `.` only, not `./browser`; `toEventEmitter`
  (`./streams/node`) projects the events; `'*'` listeners receive them and
  `isTmuxMessage` is false for them. The subscription name
  `ttcmjs-cross-session-layout` is reserved: a bridge refuses a peer's
  `subscribeRaw` or `unsubscribe` of it with `BRIDGE_INVALID_ARG`.
- `TransportClosedError` (`reason`), the rejection of a command that was
  queued or already inflight when the transport closed before tmux replied.
  Its `reason` is the `exit` event's `reason`: tmux's own text after a
  failed attach, `undefined` after a bare `%exit` whatever the process's
  exit code. Distinct from `TransportSendError` (the send was refused
  outright) and `TmuxCommandError` (tmux replied with `%error`).
- `TmuxReplyFormatError` (`command`, `output`), exported from `.` and
  `./browser` — the rejection of a typed command when tmux's reply does not
  have the shape that command reads: `newWindow`, `newEmptyWindow`,
  `paneCwd`, `getOwnClient`, and `queryTmuxVersion` (with every command that
  asks the version first) when the reply is not exactly one line.
- `./browser` exports the whole error taxonomy — `TmuxCommandError`,
  `TmuxProtocolError`, `TmuxInvalidCommandError`, `TmuxReplyFormatError`,
  `PaneCwdUnavailableError`, `TransportClosedError`, `TransportSendError`,
  `UnrecognizedTmuxVersionError` — where it used to export only
  `UnsupportedTmuxVersionError`, so browser code can classify a rejection
  with `instanceof`. `isConnectionGone(error)`, new on `.` and `./browser`,
  is true for `TransportClosedError` and `TransportSendError`: the
  connection went away, as opposed to a live tmux saying no. Everything else
  added to `.` in this
  release is exported from `./browser` too, except `watchServerArgs`
  (arguments for the Node-only `spawnTmux`), the `SendResult` type and the
  `CrossSessionLayout*Message` types.
- `./mock` subpath — `MockTmuxServer`, an in-process `TmuxTransport` that
  speaks the control-mode wire format with no tmux and no Node dependency.
  Construct it with a `MockScenario` (`greeting` notifications and a
  `respond(command)` that returns a `CommandReply` — `{ kind: "ok" | "error",
  output? }` — or `undefined` for an ok with no output), hand it to
  `TmuxClient`, call `start()`, then drive it with
  `emit(message)` and `emitOutput(paneId, bytes)`; `sentCommands` lists what
  the client sent. For tests, demos and browser playgrounds.
- `./chaos` subpath — `withChaos(transport, options)` wraps any
  `TmuxTransport` and drops, corrupts and delays the chunks it delivers to
  the client (`dropRate`, `corruptRate`, `latencyMs: { min, max }`,
  `corruptions`), reproducibly from a `seed`. Commands the client sends pass
  through untouched. `ManualClock`, passed as the `clock` option, makes the
  latency deterministic in tests;
  `planChunk`, `corruptChunk`, `ALL_CORRUPTIONS`, `mulberry32` and
  `randomInt` are exported for building other fuzzers.
- `./conformance` subpath — `buildConformanceChecks()` returns a list of
  `ConformanceCheck`s (`id`, `channel`, `title`, `spec`, `run()`), each of
  which drives a real `TmuxClient` over the in-process mock and resolves
  `{ status: "pass" | "fail", detail }`: one check per notification and
  pane-output sample, and three `command` checks (`command:ok`,
  `command:output`, `command:error`) that run a command through `execute()`.
  Needs no tmux, so it runs in a browser. `MESSAGE_SAMPLES` holds one sample
  per `TmuxMessage` type and `CHANNEL_OF` the channel each type is observed
  on (`notification`, `command`, `pane-output`).
- `./protocol` exports the inverse of the parser and of the octal decoder:
  `serializeMessage(message)` turns a `TmuxMessage` back into its wire text
  and `encodeOctalEscapes(bytes)` produces the `%output` escaping that
  `decodeOctalEscapes` reverses exactly. Both are also exported from
  `./mock`.
- `TmuxParser.onUnguardedLine` — called with each non-`%` line tmux writes
  outside a response block (`run-shell` output, or its complaint about a
  startup command it cannot parse). Such lines used to be dropped.
- `TmuxParser` reads a `tmux -CC` stream as it comes off a PTY: the DCS
  introducer in front of tmux's first line is dropped, wherever outside a
  response block that line falls.
- WebSocket bridge observability (`onEvent`). `connection-closed` carries
  `socketEnd`, a `SocketEnd` that says how the socket actually ended —
  `{ kind: "close-event", code, reason }`, `{ kind: "error", message }` or
  `{ kind: "terminated", by: "shutdown" | "heartbeat" }` — and `errorCode`,
  the `BridgeErrorCode` of why the bridge ended the connection: the fatal it
  sent the peer, `BRIDGE_INTERNAL` for a socket error, `BRIDGE_CLOSED` for a
  shutdown; absent when the peer closed on its own. New event kinds:
  `upstream-closed` (`reason`: why the tmux connection behind this peer
  closed — `exit`, `transport-error` or `disposed`),
  `handshake-failure-unreported` (`code`, `message`: an auth denial or
  `createClient` rejection the bridge could not send the peer, because an
  earlier fatal was already closing the connection or, for `createClient`,
  the connection had already closed), `client-dispose-failed` (`message`:
  the `disposeClient` hook threw or rejected) and `release-failed`
  (`message`: one cleanup step threw while a half-opened connection was
  being unwound). A switch over `BridgeObservabilityEvent` needs these four
  and the two described in their own entries, `pane-resume-failed` and
  `cross-session-layout-release-failed`. The `SocketEnd` type is exported
  from `./websocket`.
- `pane-resume-failed` observability event on the WebSocket bridge server
  (`onEvent`) and a matching `onResumeFailure` hook on the Electron
  `MainBridgeOptions`, emitted when a live tmux refuses a pane's resume
  (`refresh-client -A %<pane>:continue`) while the watermark loop wants it
  flowing. The WebSocket event carries `paneId`, `code` and `message`; the
  Electron hook receives a `ResumeFailure` (`paneId`, `error: BridgeError`),
  a type exported from `./electron/main`. Both are opt-in: a host that does
  not observe them is making an informed choice — the bridge never swallows
  the failure internally.
- `./websocket/protocol` exports `toBridgeProtocolError(error)`, which
  returns a `BridgeError` unchanged and wraps anything else as
  `BRIDGE_PROTOCOL_ERROR`, and the `ResultTmuxErrorFrame` type for the
  `{ k: "result", ok: false, tmuxError }` frame.

### Fixed

- A reply to a command no caller sent no longer takes a caller's place. tmux
  writes a response block for each command of the command line it was
  started with and of each hook a command sets off; the client used to hand
  every such block to the oldest pending `execute()`. A command issued
  before the startup block arrived (right after construction), a startup
  list of two commands, or one hook, gave that caller the wrong output — an
  early `execute()` resolved with the startup block's empty output — and
  shifted the replies of the commands queued behind it by one. The client
  now assigns a block to a caller only when tmux marks it as answering a
  line the client wrote (`flags` 1, SPEC.md §5.5).
- A failed attach says why. When the command tmux was started with fails
  (`can't find session: main`, `no sessions`, an unknown flag) or tmux never
  reaches a server (`no server running on …`, from `watchServerArgs`' `-N`),
  the `exit` event's `reason` is tmux's own text, where it used to say only
  `exit 1`, or nothing, and every command pending at the end rejects with a
  `TransportClosedError` whose `reason` is that same text. `spawnTmux` now
  reads the child's stderr: it is the close reason when the child exits
  non-zero without having written to stdout.
- `execute()` promises no longer hang forever when the transport closes. A
  command queued or inflight when the transport closes rejects with
  `TransportClosedError`, and one issued after it closed rejects with
  `TransportSendError` (reason `transport closed: <the exit reason>` when
  there is one); it used to be written to nothing and never settle. Through
  a bridge (Electron, WebSocket) both arrive as `BRIDGE_CLOSED`.
- A malformed `%end`/`%error` line no longer wedges the connection. The
  parser used to stay inside the response block, so everything after it —
  notifications and the next command's reply included — was read as that
  command's output until a later well-formed terminator closed the block,
  and from then on each reply settled the command sent before its own. The
  command now rejects with `TmuxProtocolError` (carrying `commandNumber`,
  the raw `line` and the `output` collected so far), a `protocol-error`
  event fires, and parsing resumes.
- The `exit` event now fires exactly once per connection. Previously a
  graceful disconnect (tmux sends `%exit`, then the transport closes) fired
  it twice; a killed server that never gets to send `%exit` still fires it
  exactly once, synthesized from the transport's own close.
- `TmuxClient`'s `closed` connection state is now terminal, matching its
  documented contract: a data chunk delivered after the transport reports
  closed (a legitimate race under delayed/chaotic delivery) no longer
  resurrects `ready`.
- `spawnTmux` dispatches close exactly once, with the first (truest) reason
  winning. A failed spawn (e.g. `ENOENT`) used to call every `onClose`
  listener twice — once from the child's `error` event and again from its
  `close` event — so one death looked like two.
- An `EPIPE` write in the window between the child dying and its `close` event
  no longer crashes the host process.
- `queryClipboard` no longer kills the connection on tmux 3.2: it probes the
  running version and rejects with `UnsupportedTmuxVersionError` instead of
  sending `refresh-client -l`, which made the control client exit. Adds one
  `display-message` round-trip per call. `QUERY_CLIPBOARD_MIN_VERSION`,
  `PASTE_BUFFER_NOTIFY_MIN_VERSION`, and `MESSAGE_NOTIFY_MIN_VERSION` are
  exported for consumers that pre-check.
- Session- and window-scoped sinks no longer lose output for a pane the
  topology table has not placed yet. Output that arrives while a topology
  query is in flight — at startup, or after `break-pane` or `move-window`
  moved a pane — is held (up to 4 MiB) and delivered in arrival order once
  the pane is placed, to the sinks that were attached when it arrived; it
  used to be dropped for those scopes. `window-add` and `window-close` now
  both unplace the window's panes and re-query — `window-add` used to
  re-query without unplacing, `window-close` to unplace without re-querying
  — a `layout-change` that contradicts the table unplaces the affected
  panes and re-queries, and a failed window refresh re-bootstraps and
  raises `topology-error` instead of silently emptying the window (tmux
  answering `can't find window`, the expected reply for a closed window,
  raises nothing). A hold that overflows is reported as a `topology-error`
  too.
- A failed topology bootstrap no longer silently starves session/window-scoped
  byte sinks. Previously the bootstrap's `list-panes -a` rejection was
  swallowed, leaving an empty topology that routed every session/window
  consumer to zero bytes with no error — indistinguishable from a quiet tmux.
  The failure now surfaces as a `topology-error` event, and the next
  bootstrap trigger (`session-changed`, a window event, a new session- or
  window-scoped sink) tries again.
- The websocket transport reports how the socket really closed. An `error`
  event used to dispatch close at once with the generic `websocket error`,
  discarding the close code that followed (1006, 1001, …); the `close` event
  is now the only dispatcher, and `websocket error` is the reason only when
  the close carried neither a code nor a reason. A clean closure (code 1000
  with no reason text) reports no reason, as a clean tmux exit does — it
  used to report `code 1000`, which reads as an abnormal close. A socket
  already closed when `websocketTransport` adapts it now dispatches close
  (`websocket already closed`) instead of never closing.
- `WebSocketTmuxClient.connect()` called while the client is waiting to
  reconnect no longer opens a second socket. It used to open one without
  cancelling the retry, so the retry opened another on the same client:
  events arrived twice, `reconnected` fired spuriously, and when the
  orphaned socket closed it tore down the working connection and rejected
  its pending calls. The call is now a no-op until the retry has run.
- The WebSocket bridge closes a peer when the tmux connection behind it
  closes. A peer used to stay `ready` on a dead `TmuxClient`: the forwarded
  `exit` event was its only signal, the socket stayed open and nothing
  further arrived. It is now closed with `BRIDGE_CLOSED` (`upstream tmux
  connection closed (<reason>)`) and the host sees an `upstream-closed`
  event. A `createClient` that returns an already-closed client ends the
  same way at hello, so a `createClient` that hands one `TmuxClient` to
  every connection must return a new one once that client has closed.
- A WebSocket peer that never answers a fatal close is terminated. After
  sending a fatal error and a close frame the bridge used to wait for the
  peer's own close frame with no bound of its own, keeping the connection
  and its tmux client alive; the heartbeat now bounds the wait at one cycle
  (`heartbeatIntervalMs` + `heartbeatTimeoutMs`, 40 s by default), after
  which the socket is terminated (`socketEnd: { kind: "terminated", by:
  "heartbeat" }`). With `heartbeatIntervalMs: 0` the bridge sets no bound
  and only the transport's own close timer ends the wait.
- A WebSocket `ping()` that throws now counts as an unanswered ping. The
  bridge used to skip that heartbeat tick, so a socket whose every ping
  threw was never timed out.
- The WebSocket bridge's hello handshake no longer leaks a tmux client. A
  peer that disconnected while `authenticate` or `createClient` was pending
  left the created client and its listeners alive, and a client was not
  disposed when wiring it to the connection threw. A disconnect during
  `authenticate` now creates no client at all; a disconnect during
  `createClient` and a wiring failure both end in `disposeClient`. A second
  hello sent while the first is still being handled closes the connection
  with `BRIDGE_PROTOCOL_ERROR` (`duplicate hello frame`); it used to run a
  second handshake alongside the first.
- A `disposeClient` hook that throws or rejects no longer escapes the
  bridge. A rejection used to become an unhandled rejection in the host
  process, and a synchronous throw escaped the socket's `close` handler
  before `connection-closed` was emitted; the bridge now reports either as
  a `client-dispose-failed` `onEvent` (carrying `message`).
- `connection-closed`'s `reason` (WebSocket bridge `onEvent`) is the
  bridge's own fatal message whenever the bridge closed the peer. It used to
  prefer the close frame's text, so an abnormal close with an empty reason
  blanked the reason the peer had been given.
- A failed pane resume no longer strands the pane paused in tmux while the
  bridge's ledger claims it resumed. Previously the bridge deleted the pane
  from its paused ledger _before_ the `continue` command settled and
  swallowed every rejection, so a transient failure on a live pane left it
  paused in tmux forever — no retry, no signal. The ledger transition now
  follows the command's
  outcome: on success the pane leaves the ledger; on a connection-gone
  rejection (transport refused/closed — a moot pane on a dead connection) it is
  dropped quietly; on any live-tmux failure (`%error`, corrupted terminator) the
  pane stays paused so the next watermark crossing retries, and the failure is
  surfaced (see the `pane-resume-failed` / `onResumeFailure` additions above).

## [0.1.0]

Initial public release. Implements the tmux control mode protocol as documented
in [`SPEC.md`](./SPEC.md), targeting tmux 3.2 or later. Wire-protocol conformance
was audited against tmux next-3.7 with **zero conformance bugs**.

Zero runtime dependencies (enforced at publish time). Ships `dist/` only.

### Added — core client & protocol

- `TmuxClient` with FIFO command/response correlation and a typed event emitter
  for every server→client message type the parser emits — see the `TmuxMessage`
  union in `src/protocol/types.ts` for the authoritative list (`src/client.ts`,
  `src/emitter.ts`).
- Streaming line-oriented parser with full response-block tracking
  (`src/protocol/parser.ts`).
- Wire-format encoder as the single source of truth for every client→server
  command (`src/protocol/encoder.ts`). Argument escaping via `tmuxEscape`.
- Octal escape decoder for `%output` data (`src/protocol/decode.ts`).
- Node.js `child_process` spawn transport with DCS framing primitives for a
  future PTY-backed `-CC` transport (`src/transport/spawn.ts`).
- Free-function command surface over `TmuxConnection` (not methods on
  `TmuxClient`): `listWindows`, `listPanes`, `sendKeys`, `splitWindow`,
  `setSize`, `setPaneAction`, `subscribeRaw`, `unsubscribe`, `setFlags`,
  `clearFlags`, `requestReport`, `queryClipboard`, `queryTmuxVersion`.

### Added — pane-output routing

- **`attachBytesSink(sink, options?)`** on every `TmuxClientLike`: a single entry
  point with a scope discriminator. Default scope is `serverScope` (all panes).
- **`BytesSink`** — the unified byte-consumer contract exported from the package
  root. `write(msg: PaneOutputMessage): void; end?(): void`.
- **`PaneScope`** — discriminated union with four arms: `serverScope`,
  `sessionScope(id)`, `windowScope(id)`, `paneScope(id)`. Exported as value
  factory functions and as a type.
- **`PaneTopologyManager`** — paneId→{sessionId,windowId} topology table, lazily
  bootstrapped and kept current by `window-add`, `window-close`, `layout-change`,
  and `sessions-changed` notifications.
- **`TopologyEpochTracker`** — epoch guard for async topology queries; prevents
  stale `list-panes` results from clobbering synchronous `window-close` updates.
- **`parsePaneListLine`** — parses one line of
  `list-panes -F '#{pane_id} #{window_id} #{session_id}'` output.
- **`SinkRegistry`** — scope-bifurcated dispatch, one bucket per scope kind;
  snapshot-before-write prevents re-entrant attach/detach from skipping or
  double-delivering a chunk.
- Topology bootstrap is lazy: fires only when a session- or window-scoped sink
  is attached, so server-scope and pane-scope consumers pay zero extra cost.

### Added — packaging & subpaths

- **`./browser` subpath** — the browser/Deno/Bun-safe protocol + pane-output
  core (`dist/browser.js`), with **zero Node coupling** (never pulls
  `node:child_process`). Non-Node consumers import this instead of the root entry.
- Subpath imports take the form `@promptctl/tmux-control-mode-js/<subpath>` where
  `<subpath>` is one of: `browser`, `protocol`, `keymap`, `electron/main`,
  `electron/renderer`, `websocket`, `websocket/server`, `websocket/client`,
  `websocket/protocol`, `websocket/transport`, `streams/web`, `streams/node` —
  see the `exports` map in `package.json` for the authoritative list.

### Added — tmux version compatibility

- Version-compatibility contract exported from both `.` and `./browser`:
  `MIN_TMUX_VERSION`, `REQUEST_REPORT_MIN_VERSION`, `parseTmuxVersion`,
  `meetsTmuxVersion`, `TmuxVersion`, `queryTmuxVersion`, and the typed
  `UnsupportedTmuxVersionError`. These are the machine-readable form of the
  README Compatibility floors.
- `requestReport` probes the running tmux version and rejects with
  `UnsupportedTmuxVersionError` on tmux 3.2–3.4 (`refresh-client -r` needs 3.5),
  instead of leaking tmux's raw unknown-flag `%error`. Adds one
  `display-message` round-trip per call.

### Tests & demo

- Unit suite plus an integration suite that runs against a real tmux process,
  gated by `TMUX_INTEGRATION=1`. `tests/integration/client.test.ts` is the
  spec-conformance gate (≥ one observation per major event in `SPEC.md` §23).
- Reference `examples/web-multiplexer/` demo with three modes: a full pane
  multiplexer, a protocol inspector (Wireshark for control mode), and an
  activity heatmap across every pane in every session.

### Requirements

- Node.js ≥ 20.
- tmux ≥ 3.2. The 3.2 floor is load-bearing; see the Compatibility section of
  [`README.md`](./README.md) for details.

[Unreleased]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.17.0...HEAD
[0.17.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/promptctl/tmux-control-mode-js/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/promptctl/tmux-control-mode-js/releases/tag/v0.1.0

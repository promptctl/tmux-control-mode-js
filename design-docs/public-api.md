# Public API retention decisions

The [fundamental requirements](../DIRECTION.md#fundamental-requirements)
apply before choosing an interface. **Start with no exports.** These are the
interfaces we would choose again, with the jobs that justify them. Retention
covers the named operations, the data they exchange and their documented
failure and lifetime semantics. A module name alone does not retain every
helper in the module.

## From the caller's side

An editor has a session the user chose, a checkout, a program and a place
to show its output. This is the path through the library.

```ts
const job = await work.launch({ directory, command });
const stop = watchValue(
  () => server.pane(job)?.visibleBounds,
  drawOverlay,
  hideOverlay,
);
try {
  const shared = await review.linkWindow(job);
  try {
    const exit = await job.waitForPaneExit();
    await showResult(exit, await job.readText({ history: "all" }));
  } finally {
    await shared.unlinkWindow();
  }
} finally {
  stop();
}
```

The running program lives in one pane. The original and review links
provide two places from which to act on it. Moving focus changes neither.
Moving the pane changes where an overlay belongs and can invalidate the
saved address. Copying a row, guessing a session from the current focus or
matching the same ID on another server cannot establish that address.

### Retain the live model in `/mobx`

- **`watchServer` and `dispose`** own one attachment, its subscriptions and
  any helper attachments. Start observing synchronously. The caller can
  see connection state, server PID and version without managing startup.
- **Sessions, windows, panes and clients** have stable identities and
  observable relationships. Keep the collections, lookups, own session,
  focus and panes on screen. A session's window entry holds the index of
  a link to a shared window. A pane has a window, never a guessed owner
  session. A terminal client supplies its own view and placement.
- **`watchValue` and `observation`** keep the ordinary value easy to consume.
  Deliver available values including false, zero and empty strings.
  A missing value is `undefined`. A separate health read can distinguish
  waiting, absence, removal and interruption. Screen previews also carry
  their coverage so a viewer can stop presenting stale rows as live.
- **`visibleBounds`, window zoom and layout, geometry, cursor, process,
  exit, names, paths, commands, titles, modes, client flags and activity**
  describe the resources themselves. Keep `variable(name)` for individual
  tmux variables and options. Validate the name inside the library.
  Keep `preview` for rows and `content` for a screen or byte sink.
- **`on`** receives each decoded notification on the primary connection,
  including repeated or anonymous notices. Observing a value answers a
  different question. Equal consecutive values can share a result.
  **`onTrace`** helps diagnose when the library requests a sample and how
  tmux answered it. Callers can diagnose a resource without learning feed
  names, generation numbers or subscription keys.
- **`session.launch`, `session.linkWindow`, `link.location(pane)`,
  `focus.location` and `server.pane(target)`** carry the user's choice
  between observation and action. Resolving a live pane from a saved
  result verifies its origin and needs no conversion of tmux identifiers.

### Retain one-shot operations and checked addresses

A script taking inventory or running a command to completion should need
neither MobX nor a terminal renderer. The package root owns this path.

| Retain | Reason |
| --- | --- |
| `connect`, client `close` | Own a bounded attachment to an existing server, including cancellation of startup. |
| Client `panes` and `launch` | Obtain a `PaneSnapshot` for each location or for a newly launched program. A snapshot keeps its process evidence as observed. |
| `PaneTarget` with `readText`, `sendOnly`, `waitForPaneExit`, `unlinkWindow` and `launch` | Use the same checked operations from a script, a picker or a focus shortcut. A receipt includes all the authority needed to use it. |
| Client `on`, `watchFormat`, `exec` and `rows` | Receive native notifications, sample an arbitrary expression, or use an existing command or listing without reimplementing control-mode framing. |
| Typed startup, command, transport, version, selection, launch, link and preview errors | Distinguish refusal, missing evidence, uncertain outcomes and confirmed creation followed by failure. Never replay a mutation to obtain a cleaner answer. |

### Retain adapters by the work they own

| Entry | Retained interface and reason |
| --- | --- |
| `/browser` | `watchTree` supplies a shared display projection over a borrowed bridge. A complete listing can confirm membership. Neither a row nor a refresh grants the authority to act on a Node watcher. Retain `exec`, `rows`, `readFormat`, `watchFormat`, `capturePaneScreen` and `sendKeyBytes` for bridges that cannot spawn tmux. |
| `/pane-text`, `/pane-stream` | `followPane` manages a preview at the chosen location. `watchPaneText` and `watchPane` use an existing connection. Renderers need snapshots and subsequent bytes. Recorders need explicit gaps. |
| `/window-terminal`, `/window-terminal/react`, `/keymap` | Pane and window mounts, typed target parsing, the React window component, and key parsing, matching, binding and dispatch let a host provide its own terminal UI and policies. |
| `/transport`, `/protocol` | Socket discovery, liveness and spawning belong to Node. Retain the control client, parser, command and notification codecs, layout decoding, reply blocks, byte and line sinks, scopes, routing and ordered delivery for authors of transports and bridges. These interfaces operate at wire fidelity. |
| `/electron/main`, `/electron/renderer` | Main and renderer bridges, live page lifetime, proxy and IPC channels let a host separate the process that owns tmux from the page that uses it. |
| `/websocket/server`, `/websocket/client`, `/websocket/protocol`, `/websocket/transport` | Keep the server bridge, reconnecting proxy, typed frame codecs, protocol errors and raw byte transport at their respective boundaries. A transparent byte relay and a structured RPC connection speak different protocols. |
| `/streams/node`, `/streams/web` | EventEmitter, Node stream and Web ReadableStream adapters transfer delivery and disposal to the host stream lifecycle. |
| `/mock`, `/chaos`, `/conformance` | `MockTmuxServer`, `ManualClock`, `withChaos`, `corruptChunk` and `buildConformanceChecks` let a consumer force a particular interleaving, inject a fault or verify a transport without touching a user's server. |

## What we removed

A browser tree used to carry hidden native selection authority. Keeping
that second source of selections required binding every row, tracking
copies and deciding which refresh could issue a target. The browser
projection has no such responsibility. The native observer and script
issue checked locations at the point of choice.

Standalone operations that required passing back a client or pane moved
to that receiver. The separate variable-name parser, raw watcher client
and subscription ledger left the application surface. Each WebSocket role
has a single import path. Protocol helpers, random number generators and
sample fixtures used by the package's own tests do not become application
APIs merely by being useful internally.

See the [consumer migration guide](../README.md#migrating-from-07) and
the [observer checks](../DIRECTION.md#prove-delivery-at-the-observer).

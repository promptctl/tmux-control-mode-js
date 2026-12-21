# Keymap

`@promptctl/tmux-control-mode-js` ships a headless keymap engine that turns raw key events into tmux actions. It lets UI consumers hand off the "user pressed `C-b c`, so create a window" boilerplate to the library without forcing any particular UI stack (xterm, Electron, React, plain DOM) onto everyone.

The module is exported at a separate subpath:

```ts
import {
  bindKeymap,
  defaultTmuxKeymap,
  handleKey,
  parseChord,
} from "@promptctl/tmux-control-mode-js/keymap";
```

It is pure, has no runtime dependencies, and does not import the transport layer — so it is safe to use in the browser, in Deno/Bun, or in a worker. The only thing that ever touches `TmuxClient` is the thin dispatcher in `bindKeymap`, which takes a structural `TmuxCommander` interface that many clients (including the WebSocket bridge in `examples/web-multiplexer`) already satisfy.

---

## What it does, and what it deliberately doesn't

**In scope (MVP):**

- Tmux's prefix keytable — the bindings you get by pressing `C-b` followed by another key.
- Window operations: create, kill, cycle, jump-to-index, rename, last.
- Pane operations: split (horizontal / vertical), cycle, kill, zoom, break, swap, resize, select by direction.
- Session/client operations: detach, next/previous session, choose-tree, command-prompt.

**Explicitly out of scope (for now):**

- **Copy-mode.** tmux's copy-mode is a server-side mode with its own keytable. A client-side JS reimplementation would fight the server. For now, `C-b [` is not a recognized chord — it falls through as an unhandled key and the UI can let tmux handle it if it wishes (e.g., by not consuming the `C-b` that precedes it, or by sending the chord as literal keys).
- **The root keytable.** Only the prefix table is wired. Keys pressed *without* the prefix are returned to the caller as "not handled" so the UI can route them wherever it already does (typically: straight to the focused pane via `send-keys`).
- **Focus tracking.** Every dispatched tmux command relies on tmux's implicit "current client" targeting — e.g. `new-window` applies to the client's current session automatically. The library owns no per-client focus state. If you need to target a specific pane or session explicitly, either `switch-client` first or build a custom dispatcher (see [Custom dispatchers](#custom-dispatchers)).

---

## Architecture at a glance

Three layers, same split as the rest of the library (protocol / transport / client):

```
┌──────────────────────────────────────────────────────────────┐
│  UI adapter   (xterm, Electron, plain DOM, TUI)              │
│     translates native KeyboardEvent → KeyEvent and feeds it  │
│     to binding.handleKey(event)                              │
└────────────────────────┬─────────────────────────────────────┘
                         │ KeyEvent
                         ▼
┌──────────────────────────────────────────────────────────────┐
│  bindKeymap  (src/keymap/bind.ts)                            │
│     stateful closure: owns the KeymapState, calls the pure   │
│     engine, then dispatches each emitted Action through a    │
│     TmuxCommander.                                           │
└────────────────────────┬─────────────────────────────────────┘
                         │ Action
                         ▼
┌──────────────────────────────────────────────────────────────┐
│  Pure engine  (src/keymap/engine.ts)                         │
│     (event, state, keymap) → { state, actions, handled }     │
│     Zero I/O. Zero dependencies. Trivially testable.         │
└──────────────────────────────────────────────────────────────┘
```

The pure engine is the core; `bindKeymap` is a ~150-line convenience wrapper that exists so you don't have to reimplement the `Action` → tmux command table. If you need to, you can call the engine directly and wire your own dispatcher.

---

## Concepts

### `KeyEvent`

A neutral, platform-independent key-event shape:

```ts
interface KeyEvent {
  readonly key: string;     // "a", "Enter", "ArrowUp", "%", "1"
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
}
```

The `key` field uses the [`KeyboardEvent.key`](https://developer.mozilla.org/en-US/docs/Web/API/UI_Events/Keyboard_event_key_values) vocabulary — `"ArrowUp"`, not `"Up"` — because that's what browsers give you. When writing keymaps by hand, use `parseChord` so you don't have to remember the exact spellings.

### `parseChord(chord: string) → KeyEvent`

Parse tmux-style chord notation:

```ts
parseChord("C-b")    // ctrl:true,  key:"b"
parseChord("M-x")    // alt:true,   key:"x"
parseChord("S-Tab")  // shift:true, key:"Tab"
parseChord("Up")     // key:"ArrowUp"      (tmux "Up" maps to browser "ArrowUp")
parseChord("%")      // key:"%",    no modifiers
parseChord("C-Left") // ctrl:true,  key:"ArrowLeft"
```

Modifier prefixes: `C-` (control), `M-` (alt/meta in emacs notation), `S-` (shift), `D-` (meta key on macOS / super/win elsewhere). These can be combined: `C-M-x` is Ctrl+Alt+x.

### `Action`

A discriminated union of every intent a bound chord can produce. A few examples:

```ts
{ type: "new-window" }
{ type: "split", orientation: "horizontal" | "vertical" }
{ type: "select-window", index: 3 }
{ type: "select-pane", direction: "up" | "down" | "left" | "right" }
{ type: "resize-pane", direction: "up", amount: 5 }
{ type: "detach" }
// ...and 13 more
```

See `src/keymap/actions.ts` for the full list. Adding your own action means extending this union (see [Custom actions](#custom-actions)).

### `Keymap`

A plain-data description of prefix + bindings:

```ts
interface Keymap {
  readonly prefix: KeyEvent;
  readonly bindings: readonly ChordBinding[];
}

interface ChordBinding {
  readonly chord: KeyEvent;
  readonly action: Action;
}
```

This is *data*, not code. A custom keymap is just a different array of bindings — no subclassing, no config DSL, no registration functions.

### `KeymapState`

```ts
type KeymapState = { mode: "root" } | { mode: "prefix" };
```

- `root`: the default. Keys flow through the UI to the pane as normal.
- `prefix`: the user has pressed the prefix chord and the engine is waiting for the second keystroke.

The engine is stateless *per call*. The state is passed in and returned out. `bindKeymap` holds it in a closure so consumers don't have to thread it through event handlers.

### The engine function

```ts
function handleKey(
  event: KeyEvent,
  state: KeymapState,
  keymap: Keymap,
): {
  state: KeymapState;
  actions: readonly Action[];
  handled: boolean;
};
```

Contract:

| Current state | Event               | New state | Actions       | `handled` |
| ------------- | ------------------- | --------- | ------------- | --------- |
| `root`        | prefix chord        | `prefix`  | `[]`          | `true`    |
| `root`        | anything else       | `root`    | `[]`          | `false`   |
| `prefix`      | bound chord         | `root`    | `[the action]`| `true`    |
| `prefix`      | unbound chord       | `root`    | `[]`          | `true`    |

The `handled` flag is how the UI knows whether to also route the key somewhere (back to the pane, to the menu system, etc.). **Unhandled = "I didn't do anything with this; it's still yours."**

Unbound keys *in prefix mode* are swallowed silently — same as tmux's own behavior when you press an unbound key after the prefix.

### `bindKeymap(client, keymap) → KeymapBinding`

The convenience layer. Creates a closure with the state machine and an `Action` → tmux-command dispatcher.

```ts
interface KeymapBinding<R = unknown, D = unknown> {
  onResult(listener: (result: ActionResult<R, D>) => void): () => void;
  handleKey(event: KeyEvent): boolean;
  readonly state: KeymapState;
  onStateChange(listener: (state: KeymapState) => void): () => void;
}
```

`handleKey` returns the same `handled` flag as the pure engine, so the calling code has one branch to take.

`state` is a read-only snapshot of the current engine state. Most UIs won't read this directly — they subscribe to `onStateChange` instead, so they can re-render whenever the engine moves between `root` and `prefix`. The typical use is a "prefix active" indicator so users get immediate feedback that the next keystroke will be interpreted as a tmux command:

```ts
bound.onStateChange((state) => {
  prefixActive.value = state.mode === "prefix";
});
```

`onStateChange` fires only on *transitions*, not on every keystroke. Pressing a non-prefix key in root mode does not notify. Returning to root after a bound chord does notify. Unsubscribe by calling the returned function.

### Command results

`handleKey` decides immediately whether to consume the key. Subscribe before the first chord to see each dispatched action as it settles. A prefix by itself and unbound input produce no results. Unsubscribing stops delivery even for outstanding requests.

```ts
import { bindKeymap, defaultTmuxKeymap, dispatchAction } from "@promptctl/tmux-control-mode-js/keymap";

const binding = bindKeymap(client, defaultTmuxKeymap());
const stop = binding.onResult((outcome) => {
  switch (outcome.kind) {
    case "command": console.log(outcome.action, outcome.response.output); break;
    case "error": console.error(outcome.action, outcome.error); break;
    case "detach": console.log(outcome.result); break;
  }
});

// When driving the engine yourself, await the same outcome directly.
const outcome = await dispatchAction(client, { type: "new-window" });
if (outcome.kind === "error") console.error(outcome.error);
stop();
```

An error carries the original thrown value, including a `TmuxCommandError` with its response or a transport rejection. A resolved command carries the value returned by your commander. Detach has no tmux reply. Its result on a `TmuxClient` is a send receipt, so check `result.ok` for local refusal. A commander returning void supplies no receipt. Explicitly typed bindings default to unknown results. Let TypeScript infer the binding to keep the exact response and detach types.

### `TmuxCommander`

The minimal interface the dispatcher needs:

```ts
interface TmuxCommander<R = unknown, D = unknown> {
  execute(command: string): R;   // send a raw tmux command
  detach(): D;                      // detach this client from tmux
}
```

`TmuxClient`, the demo's [`LibraryBridge`](examples/web-multiplexer/web/library-bridge.ts),
and any test fake with those two methods satisfy this interface structurally.
A WebSocket client shares a host connection. To make detach close only this page's connection, bind the page's own close operation.

~~~ts
const keys = bindKeymap({
  execute: (command) => socket.execute(command),
  detach: () => socket.close(),
}, defaultTmuxKeymap());
~~~

---

## Quickstart

### Node / CLI / headless scripts

```ts
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { spawnTmux } from "@promptctl/tmux-control-mode-js/transport";
import { bindKeymap, defaultTmuxKeymap, parseChord } from "@promptctl/tmux-control-mode-js/keymap";

const client = new TmuxClient(spawnTmux(["-N", "attach-session", "-E", "-f", "ignore-size"]));
try {
  await client.waitForStartup();
  const bound = bindKeymap(client, defaultTmuxKeymap());
  const created = new Promise<void>((resolve, reject) => {
    bound.onResult(result => result.kind === "error" ? reject(result.error) : resolve());
  });
  bound.handleKey(parseChord("C-b"));
  bound.handleKey(parseChord("c"));
  await created;
} finally {
  client.close();
}
```

### Browser (xterm.js)

You have two choices for where to hook the listener. They have meaningfully different semantics — pick deliberately.

**Option A: `term.attachCustomKeyEventHandler` (per-terminal)**

```ts
term.attachCustomKeyEventHandler((ev) => {
  if (ev.type !== "keydown") return true;
  const consumed = bound.handleKey({
    key: ev.key, ctrl: ev.ctrlKey, alt: ev.altKey,
    shift: ev.shiftKey, meta: ev.metaKey,
  });
  return !consumed;
});
```

Simple, scoped. But: **the handler only fires while that specific xterm has focus.** If your UI tears down and rebuilds xterm instances when tmux switches windows (a common pattern), the new xterm is unfocused for one tick and the user's follow-up chord goes nowhere. Same if the user clicks a non-terminal UI element — focus leaves the terminal and tmux shortcuts stop working.

Fine for a single-pane app. Awkward for anything that juggles multiple panes or has significant non-terminal UI.

**Option B: document-level capture listener (recommended for multi-pane apps)**

```ts
window.addEventListener(
  "keydown",
  (ev) => {
    // Don't hijack real form inputs, but DO fire when focus is on xterm's
    // hidden textarea (that's where xterm captures input).
    const el = document.activeElement;
    const isXterm = el?.classList.contains("xterm-helper-textarea");
    const isInput =
      el !== null &&
      !isXterm &&
      (el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        (el as HTMLElement).isContentEditable);
    if (isInput) return;

    const consumed = bound.handleKey({
      key: ev.key, ctrl: ev.ctrlKey, alt: ev.altKey,
      shift: ev.shiftKey, meta: ev.metaKey,
    });
    if (consumed) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  },
  true, // capture phase: run BEFORE xterm's own textarea handler
);
```

The capture-phase flag is critical — without it, xterm's textarea handler runs first and translates `C-b` into a byte on the wire before you get a chance to intercept.

With this setup:
- `C-b n` works whether the terminal is focused or not.
- Switching tabs doesn't break shortcuts.
- Real form inputs (a search box, a settings dialog) keep their normal keystroke behavior.

The trade-off: you're now responsible for the "is this a form input?" check, and for focusing the right xterm when panes change so typed text still lands somewhere sensible. The demo does both — see `examples/web-multiplexer/web/App.tsx` (the document listener + input filter) and `examples/web-multiplexer/web/components/PaneView.tsx` (the `useEffect` that calls `terminal.focus()` whenever `pane.active` flips true).

Either way, xterm's input events fire after the keymap handler decides. xterm emits input on two events, and the pane needs both: `onData` carries text, sent as its UTF-8 bytes, and `onBinary` carries one byte per character, which is how a legacy mouse report (`CSI M Cb Cx Cy`, coordinates ≥ 0x80) arrives:

```ts
import { latin1ToBytes } from "@promptctl/tmux-control-mode-js/protocol";
import { sendKeyBytes } from "@promptctl/tmux-control-mode-js/browser";

// Reached only for input the keymap did NOT consume.
const send = (bytes: Uint8Array) => sendKeyBytes(client, `%${paneId}`, bytes);
term.onData((text) => send(new TextEncoder().encode(text)));
term.onBinary((data) => send(latin1ToBytes(data)));
```

The window terminal's `XtermSink.onInput` does exactly this.

### Plain DOM / React (no xterm)

```ts
const bound = bindKeymap(client, defaultTmuxKeymap());

window.addEventListener("keydown", (ev) => {
  const consumed = bound.handleKey({
    key: ev.key,
    ctrl: ev.ctrlKey,
    alt: ev.altKey,
    shift: ev.shiftKey,
    meta: ev.metaKey,
  });
  if (consumed) ev.preventDefault();
});
```

### Electron main process

```ts
// After the BrowserWindow is ready
win.webContents.on("before-input-event", (event, input) => {
  if (input.type !== "keyDown") return;
  const consumed = bound.handleKey({
    key: input.key,
    ctrl: input.control,
    alt: input.alt,
    shift: input.shift,
    meta: input.meta,
  });
  if (consumed) event.preventDefault();
});
```

---

## Default bindings

These are the bindings tmux ships with, minus copy-mode. Prefix is `C-b`.

### Windows

| Chord       | Action                                 | tmux command dispatched |
| ----------- | -------------------------------------- | ----------------------- |
| `C-b c`     | new-window                             | `new-window`            |
| `C-b n`     | next-window                            | `next-window`           |
| `C-b p`     | previous-window                        | `previous-window`       |
| `C-b l`     | last-window                            | `last-window`           |
| `C-b &`     | kill-window                            | `kill-window`           |
| `C-b 0`–`9` | select-window at that index            | `select-window -t :N`   |

### Panes

| Chord       | Action               | tmux command dispatched      |
| ----------- | -------------------- | ---------------------------- |
| `C-b %`     | horizontal split     | `split-window -h`            |
| `C-b "`     | vertical split       | `split-window -v`            |
| `C-b o`     | next pane            | `select-pane -t :.+`         |
| `C-b x`     | kill pane            | `kill-pane`                  |
| `C-b z`     | zoom pane            | `resize-pane -Z`             |
| `C-b !`     | break pane           | `break-pane`                 |
| `C-b {`     | swap with previous   | `swap-pane -U`               |
| `C-b }`     | swap with next       | `swap-pane -D`               |
| `C-b ↑/↓/←/→`   | select pane by direction | `select-pane -U/-D/-L/-R` |
| `C-b C-↑/↓/←/→` | resize pane by 5 rows/cols | `resize-pane -U/-D/-L/-R 5` |

### Sessions / client

| Chord       | Action           | tmux command dispatched |
| ----------- | ---------------- | ----------------------- |
| `C-b d`     | detach           | (LF on stdin)           |
| `C-b (`     | previous session | `switch-client -p`      |
| `C-b )`     | next session     | `switch-client -n`      |
| `C-b s`     | choose session   | `choose-tree -s`        |
| `C-b :`     | command prompt   | `command-prompt`        |

---

## Customizing

### Change the prefix

The default is `C-b`. For `C-a` (screen-style):

```ts
import { defaultTmuxKeymap, parseChord } from "@promptctl/tmux-control-mode-js/keymap";

const keymap = {
  ...defaultTmuxKeymap(),
  prefix: parseChord("C-a"),
};
const bound = bindKeymap(client, keymap);
```

### Add or replace bindings

The `Keymap` is plain data. Start from the default, filter/append, pass it to `bindKeymap`:

```ts
import { defaultTmuxKeymap, parseChord } from "@promptctl/tmux-control-mode-js/keymap";

const base = defaultTmuxKeymap();

const keymap = {
  ...base,
  bindings: [
    ...base.bindings,
    // Extra binding: C-b | for a horizontal split (an ergonomic alias for %)
    { chord: parseChord("|"), action: { type: "split", orientation: "horizontal" } },
    // And C-b - for a vertical split
    { chord: parseChord("-"), action: { type: "split", orientation: "vertical" } },
  ],
};
```

Later bindings in the array win over earlier ones for the same chord, so you can override defaults by appending.

### Build a keymap from scratch

```ts
import { parseChord } from "@promptctl/tmux-control-mode-js/keymap";
import type { Keymap } from "@promptctl/tmux-control-mode-js/keymap";

const minimal: Keymap = {
  prefix: parseChord("C-Space"),
  bindings: [
    { chord: parseChord("c"), action: { type: "new-window" } },
    { chord: parseChord("x"), action: { type: "kill-pane" } },
    { chord: parseChord("|"), action: { type: "split", orientation: "horizontal" } },
    { chord: parseChord("-"), action: { type: "split", orientation: "vertical" } },
  ],
};
```

---

## Custom dispatchers

If the built-in dispatcher's assumptions don't fit (e.g., you want to confirm destructive actions before dispatching, target a specific pane explicitly, log every action, or route some actions through a UI widget instead of tmux), skip `bindKeymap` and drive the engine yourself. The library exports everything you need: `handleKey` for the pure engine, `INITIAL_STATE` for the starting state, and `dispatchAction` — the canonical `Action → tmux command` table — so you can delegate unchanged actions instead of reimplementing the switch.

```ts
import {
  handleKey,
  INITIAL_STATE,
  dispatchAction,
  defaultTmuxKeymap,
  type Action,
  type KeymapState,
} from "@promptctl/tmux-control-mode-js/keymap";

const keymap = defaultTmuxKeymap();
let state: KeymapState = INITIAL_STATE;

function onKey(ev: KeyboardEvent): boolean {
  const result = handleKey(
    { key: ev.key, ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey, meta: ev.metaKey },
    state,
    keymap,
  );
  state = result.state;
  // UI can read state.mode here to render a "prefix active" indicator.

  for (const action of result.actions) {
    dispatch(action);
  }
  return result.handled;
}

function dispatch(action: Action): void {
  switch (action.type) {
    case "kill-pane":
    case "kill-window":
      // Override: show our own confirm dialog first, then dispatch on yes.
      showConfirmDialog(action);
      return;
    case "choose-session":
      // Override: show our own session picker instead of tmux's choose-tree.
      openOurSessionPicker();
      return;
    case "command-prompt":
      // Override: show our own command palette.
      openCommandPalette();
      return;
    default:
      // Everything else: delegate to the canonical dispatch table.
      dispatchAction(client, action);
  }
}
```

The demo's [keymap controller](examples/web-multiplexer/web/keymap-controller.ts)
uses `handleKey` for chord recognition. It asks for confirmation before killing
a pane or window, opens the sidebar for `choose-session`, and delegates tmux
commands to `dispatchAction`.

### Targeting a specific pane

`bindKeymap`'s built-in dispatcher uses tmux's implicit current-client targeting. If you need to target a specific session/pane (e.g., you have a multi-session UI where the UI-selected session ≠ tmux's current), write your own dispatcher that appends `-t <target>`:

```ts
function targetedDispatch(paneId: number, action: Action): void {
  switch (action.type) {
    case "new-window":
      client.execute(`new-window -t %${paneId}`);
      return;
    case "split":
      client.execute(
        `split-window -${action.orientation === "vertical" ? "v" : "h"} -t %${paneId}`,
      );
      return;
    // ...
  }
}
```

The engine stays pure; the variability is in the dispatcher.

---

## Custom actions

If you want actions that aren't tmux commands — show a modal, open a devtools panel, trigger an app feature — extend the `Action` union in your own code:

```ts
import type { Action as BaseAction } from "@promptctl/tmux-control-mode-js/keymap";

type AppAction =
  | BaseAction
  | { type: "open-settings" }
  | { type: "toggle-inspector" };

const keymap: Keymap = {
  prefix: parseChord("C-b"),
  bindings: [
    ...base.bindings,
    { chord: parseChord(","), action: { type: "open-settings" } as AppAction },
    { chord: parseChord("?"), action: { type: "toggle-inspector" } as AppAction },
  ],
};
```

Then your custom dispatcher handles the extra variants and delegates the rest.

---

## Gotchas and design notes

### "Not handled" vs. "swallow"

Root-mode: "not a prefix" → `handled: false`, UI sends the key to the pane as usual.
Prefix-mode: "unbound chord" → `handled: true`, key is swallowed. This matches tmux's own behavior (`C-b Q` does nothing, the `Q` doesn't reach the pane).

If you prefer the `C-b <unbound>` case to forward both keys to the pane, write a custom dispatcher on top of the pure engine that detects the prefix-mode-unbound case by comparing `handled === true && actions.length === 0`.

### Timeouts

Tmux has a `repeat-time` / `escape-time` concept; this library does not. Once the user presses the prefix, the engine stays in prefix mode until the next keystroke, no matter how long that takes. In practice, this is rarely noticeable — the time between two keystrokes in a chord is typically milliseconds. If you need a timeout, wrap `bindKeymap` and call `handleKey` with a synthesized no-op event (or reset state externally) when your timer fires.

### Single engine per client session

The engine state is per-binding. If you instantiate multiple `KeymapBinding`s, each has its own state — which is almost certainly wrong if they share a `TmuxClient`: pressing `C-b` in one pane would leave the *other* panes' keymaps still in root mode.

Share one engine per client session. The demo keeps its engine state in one
`KeymapController` owned by `DemoStore`. A consumer using `bindKeymap` can
simply share one binding.

### Bare modifier keydowns are ignored

Browsers fire a keydown for `Shift`/`Control`/`Alt`/`Meta` *before* the shifted character arrives. The engine short-circuits on these — it returns the state unchanged and `handled: false`. Without this, pressing `Shift` to type `%` after `C-b` would be seen as "unbound chord in prefix mode" and silently cancel the prefix.

### Implicit shift on shifted characters

The browser's `KeyboardEvent.key` already encodes Shift into the character: `Shift+5` arrives as `{ key: "%", shift: true }`; `Shift+a` as `{ key: "A", shift: true }`. Requiring binding authors to write `S-%` for `%` would be noise, so `keysEqual` treats `shift` as "don't care" when the `key` is a single non-alphanumeric-lowercase character (symbols and uppercase letters).

Lowercase letters (`a` vs `A`) and digits (`1` vs `!`) keep strict shift comparison — there, shift genuinely changes what the user typed.

Consequence: `parseChord("%")` and `parseChord("A")` match the events browsers actually produce. You don't need to think about shift when writing a keymap.

### Meta keys in browsers

`KeyboardEvent.metaKey` is the `⌘` key on macOS and the Win/Super key on other platforms. `KeyboardEvent.altKey` is `⌥` / Alt. If you want consistent bindings across platforms, prefer `ctrl` chords (like tmux itself does — the default prefix is `C-b` precisely because it's the most portable).

### Why no `forward` action?

An earlier design emitted a `forward` action for unbound prefix-mode keys. We dropped it: the same outcome is cleaner via `handled: false` in root mode (caller sends), and swallow-on-unbound-in-prefix mirrors tmux. Mixing "please send these keys through" as an action muddied the dispatcher and required a second encoder path to send key names (vs. literal text). The current design: the library decides *what* to do; the caller decides *what to do with keys the library doesn't care about*.

---

## Complete API reference

Module: `@promptctl/tmux-control-mode-js/keymap`

### Types

```ts
interface KeyEvent {
  readonly key: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
}

type Action =
  | { type: "new-window" }
  | { type: "next-window" }
  | { type: "previous-window" }
  | { type: "last-window" }
  | { type: "select-window"; index: number }
  | { type: "kill-window" }
  | { type: "split"; orientation: "horizontal" | "vertical" }
  | { type: "select-pane"; direction: "up" | "down" | "left" | "right" }
  | { type: "next-pane" }
  | { type: "kill-pane" }
  | { type: "zoom-pane" }
  | { type: "break-pane" }
  | { type: "swap-pane"; direction: "next" | "previous" }
  | { type: "resize-pane"; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "detach" }
  | { type: "next-session" }
  | { type: "previous-session" }
  | { type: "choose-session" }
  | { type: "command-prompt" };

interface ChordBinding {
  readonly chord: KeyEvent;
  readonly action: Action;
}

interface Keymap {
  readonly prefix: KeyEvent;
  readonly bindings: readonly ChordBinding[];
}

type KeymapState = { mode: "root" } | { mode: "prefix" };

interface HandleResult {
  readonly state: KeymapState;
  readonly actions: readonly Action[];
  readonly handled: boolean;
}

interface TmuxCommander<R = unknown, D = unknown> {
  execute(command: string): R;
  detach(): D;
}

interface KeymapBinding<R = unknown, D = unknown> {
  onResult(listener: (result: ActionResult<R, D>) => void): () => void;
  handleKey(event: KeyEvent): boolean;
  readonly state: KeymapState;
  onStateChange(listener: (state: KeymapState) => void): () => void;
}
```

### Functions

```ts
function parseChord(chord: string): KeyEvent;
function keysEqual(a: KeyEvent, b: KeyEvent): boolean;

function handleKey(
  event: KeyEvent,
  state: KeymapState,
  keymap: Keymap,
): HandleResult;

function defaultTmuxKeymap(): Keymap;

function bindKeymap<R, D>(client: TmuxCommander<R, D>, keymap: Keymap): KeymapBinding<R, D>;

// Canonical Action → tmux-command mapping. Exported so consumers who drive
// the pure engine themselves can delegate the unchanged actions here
// instead of reimplementing the switch.
function dispatchAction<R, D>(client: TmuxCommander<R, D>, action: Action): Promise<ActionResult<R, D>>;
```

### Constants

```ts
const INITIAL_STATE: KeymapState;   // { mode: "root" }
```

---

## Related files

- `src/keymap/engine.ts` — pure state machine
- `src/keymap/actions.ts` — `Action` union
- `src/keymap/key-event.ts` — `KeyEvent`, `parseChord`, `keysEqual`
- `src/keymap/default-keymap.ts` — tmux default bindings
- `src/keymap/bind.ts` — `bindKeymap` + built-in dispatcher
- `tests/unit/keymap/*.test.ts` — engine + dispatcher unit tests (pure, no tmux)
- `tests/integration/keymap.test.ts` — end-to-end against a real tmux server
- `examples/web-multiplexer/web/store.ts` — creates the shared keymap controller
- `examples/web-multiplexer/web/App.tsx` — demo: routes document-level `keydown` (capture phase, ahead of xterm's own handler) into the keymap via `keymap-controller.ts`

// src/keymap/bind.ts
// Binding layer: connects a pure engine to a live TmuxClient.
// [LAW:single-enforcer] This file is the SOLE place where Action → tmux
// command translation happens. No dispatcher logic lives elsewhere.

import { deliver } from "../deliver.js";
import type { Action } from "./actions.js";
import type { KeyEvent } from "./key-event.js";
import type { Keymap, KeymapState } from "./engine.js";
import { INITIAL_STATE, handleKey } from "./engine.js";

// [LAW:locality-or-seam] Minimal interface the dispatcher needs. Keeps the
// keymap module from depending on the full TmuxClient type (and its
// transport transitive deps), and makes the dispatcher trivially testable
// with a fake. TmuxClient and any thin WebSocket bridge client satisfy
// this structurally — just `execute` for every named tmux command and
// `detach` for the LF-on-stdin signal.
export interface TmuxCommander<R = unknown, D = unknown> {
  execute(command: string): R;
  detach(): D;
}

type CommandAction = Exclude<Action, { type: "detach" }>;

// [LAW:types-are-the-program] Detach sends a newline with no tmux reply.
// Preserve both return types, even for commanders with synchronous methods.
export type ActionResult<R = unknown, D = unknown> =
  | {
      readonly kind: "command";
      readonly action: CommandAction;
      readonly response: Awaited<R>;
    }
  | {
      readonly kind: "detach";
      readonly action: Extract<Action, { type: "detach" }>;
      readonly result: Awaited<D>;
    }
  | {
      readonly kind: "error";
      readonly action: Action;
      readonly error: unknown;
    };

export interface KeymapBinding<R = unknown, D = unknown> {
  /** Observe each dispatched action as it settles, in completion order. */
  onResult(listener: (result: ActionResult<R, D>) => void): () => void;

  /**
   * Feed a key event. Returns `true` if the engine consumed the event
   * (prefix transition or bound chord, including unbound-in-prefix which is
   * swallowed silently per tmux behavior). Returns `false` if the UI should
   * handle the event itself — e.g. send as literal input to the focused
   * pane via its existing path.
   */
  handleKey(event: KeyEvent): boolean;

  /**
   * Current engine state. Read-only snapshot; use `onStateChange` to react
   * to transitions instead of polling.
   */
  readonly state: KeymapState;

  /**
   * Subscribe to state transitions. The listener fires whenever the engine
   * moves between `root` and `prefix` (and any future modes). Returns an
   * unsubscribe function.
   *
   * Typical use: render a "prefix active" indicator in the UI so users can
   * see that the next keystroke will be interpreted as a tmux command.
   */
  onStateChange(listener: (state: KeymapState) => void): () => void;
}

/**
 * Wire a keymap engine to a TmuxClient. The returned object holds the
 * engine state in a closure; callers feed key events and the dispatcher
 * translates emitted actions into client calls.
 *
 * Tmux commands dispatched here rely on the server's implicit "current
 * client" targeting — e.g. `new-window` applies to the client's active
 * session automatically. The binding layer therefore owns no focus state
 * for MVP; adding explicit targeting (for multi-client or headless-driver
 * scenarios) is a later expansion.
 *
 * [LAW:dataflow-not-control-flow] Every `handleKey` call runs the same
 * pipeline: engine → for-each action → dispatch. No short-circuit path.
 */
export function bindKeymap<R, D>(
  client: TmuxCommander<R, D>,
  keymap: Keymap,
): KeymapBinding<R, D> {
  const results = new Set<(result: ActionResult<R, D>) => void>();
  let state: KeymapState = INITIAL_STATE;
  const listeners = new Set<(state: KeymapState) => void>();

  return {
    get state() {
      return state;
    },
    handleKey(event) {
      const prev = state;
      const result = handleKey(event, prev, keymap);
      state = result.state;
      // [LAW:dataflow-not-control-flow] Notify listeners only when the
      // reference changed — equal-by-reference is enough because the engine
      // returns the shared INITIAL_STATE singleton for root transitions.
      if (state !== prev) {
        deliver(listeners, state);
      }
      // [LAW:no-ambient-temporal-coupling] Only the handling decision
      // belongs to this keystroke. Commands can complete in any order.
      for (const action of result.actions) {
        void dispatchAction(client, action).then((outcome) => {
          deliver(results, outcome);
        });
      }
      return result.handled;
    },
    onResult(listener) {
      results.add(listener);
      return () => {
        results.delete(listener);
      };
    },
    onStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Translate a single `Action` into the corresponding `TmuxCommander` call.
 * Exported so consumers that drive the pure engine themselves can delegate to
 * the canonical dispatch table instead of reimplementing it — and can
 * selectively override individual actions while forwarding the rest here.
 *
 * [LAW:single-enforcer] This is the sole canonical mapping from Action →
 * tmux command. The command builder must return a string for every non-detach action.
 */
export async function dispatchAction<R, D>(
  client: TmuxCommander<R, D>,
  action: Action,
): Promise<ActionResult<R, D>> {
  // [LAW:no-silent-failure] The caller receives the original refusal even
  // when a structural commander throws before it returns a promise.
  try {
    if (action.type === "detach")
      return { kind: "detach", action, result: await client.detach() };
    return {
      kind: "command",
      action,
      response: await client.execute(commandFor(action)),
    };
  } catch (error) {
    return { kind: "error", action, error };
  }
}

function commandFor(action: CommandAction): string {
  switch (action.type) {
    case "new-window":
      return "new-window";
    case "next-window":
      return "next-window";
    case "previous-window":
      return "previous-window";
    case "last-window":
      return "last-window";
    case "select-window":
      return `select-window -t :${action.index}`;
    case "kill-window":
      return "kill-window";
    case "split":
      // tmux: `-v` stacks top/bottom, `-h` splits left/right. The command
      // takes no user-supplied arguments, so raw execute is safe — no
      // escaping required.
      return `split-window -${action.orientation === "vertical" ? "v" : "h"}`;
    case "select-pane":
      return `select-pane -${DIRECTION_FLAG[action.direction]}`;
    case "next-pane":
      // tmux's C-b o default: cycle to next pane in current window.
      return "select-pane -t :.+";
    case "kill-pane":
      return "kill-pane";
    case "zoom-pane":
      return "resize-pane -Z";
    case "break-pane":
      return "break-pane";
    case "swap-pane":
      // tmux `{` → swap with previous (-U), `}` → swap with next (-D).
      return `swap-pane -${action.direction === "next" ? "D" : "U"}`;
    case "resize-pane":
      return `resize-pane -${DIRECTION_FLAG[action.direction]} ${action.amount}`;
    case "next-session":
      return "switch-client -n";
    case "previous-session":
      return "switch-client -p";
    case "choose-session":
      return "choose-tree -s";
    case "command-prompt":
      return "command-prompt";
  }
}

// [LAW:one-source-of-truth] Direction → tmux flag lookup. Four directions,
// one table; no inline ternaries scattered across the dispatcher.
const DIRECTION_FLAG: Readonly<
  Record<"up" | "down" | "left" | "right", string>
> = {
  up: "U",
  down: "D",
  left: "L",
  right: "R",
};

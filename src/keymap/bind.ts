// src/keymap/bind.ts
// Binding layer: connects a pure engine to a live TmuxClient.
// [LAW:single-enforcer] This file is the SOLE place where Action → tmux
// command translation happens. No dispatcher logic lives elsewhere.

import { deliver, Listeners } from "../deliver.js";
import { DeliveryQueue } from "../delivery-queue.js";
import type { Action } from "./actions.js";
import type { KeyEvent } from "./key-event.js";
import type { HandleResult, Keymap, KeymapState } from "./engine.js";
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
   * Latest published engine state. During `onStateChange`, this is the state
   * being delivered even if another key has already been handled.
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
 * [LAW:dataflow-not-control-flow] The engine decides what each key changes
 * and which actions it commits. The binding publishes those changes in order.
 */
export function bindKeymap<R, D>(
  client: TmuxCommander<R, D>,
  keymap: Keymap,
): KeymapBinding<R, D> {
  const deliveries = new DeliveryQueue();
  const results = new Listeners<ActionResult<R, D>>();
  const listeners = new Listeners<KeymapState>();
  let latest: KeymapState = INITIAL_STATE;
  let current: KeymapState = INITIAL_STATE;

  const publish = ({ state, actions }: HandleResult): void => {
    // The engine returns the shared INITIAL_STATE for a return to root.
    if (state !== current) {
      current = state;
      deliver(listeners.snapshot(), state);
    }
    for (const action of actions) {
      void dispatchAction(client, action).then((outcome) => {
        deliver(results.snapshot(), outcome);
      });
    }
  };

  return {
    get state() {
      return current;
    },
    handleKey(event) {
      // [LAW:no-ambient-temporal-coupling] A nested key advances the engine
      // immediately. Its state and actions reach observers after the current
      // publication, so all peers read the same sequence.
      const result = handleKey(event, latest, keymap);
      if (result.state !== latest || result.actions.length > 0) {
        deliveries.step(() => {
          latest = result.state;
          deliveries.post(publish, result);
        });
      }
      return result.handled;
    },
    onResult(listener) {
      return results.add(listener);
    },
    onStateChange(listener) {
      return listeners.add(listener);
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

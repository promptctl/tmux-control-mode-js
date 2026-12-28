import type { TmuxConnection } from "./client.js";
import type { EmitterTmuxMessage, TmuxEventMap } from "./emitter.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import { paneIdOf, sessionIdOf, windowIdOf } from "./protocol/targets.js";
import type { ChunkPayload } from "./pane-output.js";

// [LAW:domain-language] A notification's ID is already a target for a command.
export type PaneId = ReturnType<typeof paneIdOf>;
export type WindowId = ReturnType<typeof windowIdOf>;
export type SessionId = ReturnType<typeof sessionIdOf>;

interface Pane {
  readonly pane_id: PaneId;
}
interface Window {
  readonly window_id: WindowId;
}
interface NamedWindow extends Window {
  readonly window_name: string;
}
interface NamedSession {
  readonly session_id: SessionId;
  readonly session_name: string;
}
interface BufferName {
  readonly buffer_name: string;
}

/** Notifications visible to this control client. Text fields are decoded as UTF-8. */
export interface Notifications {
  /** Each listener owns its bytes. A character can span several chunks. */
  output: Pane & { readonly data: Uint8Array };
  /** Sent instead of output with pause-after. Age is in milliseconds. */
  "extended-output": Notifications["output"] & { readonly age: number };
  /** Discard partial input for this pane, or for every pane if pane_id is absent. */
  gap: { readonly pane_id?: PaneId };
  pause: Pane;
  continue: Pane;
  "pane-mode-changed": Pane;
  "window-add": Window;
  "window-close": Window;
  "window-renamed": NamedWindow;
  "window-pane-changed": Window & Pane;
  "unlinked-window-add": Window;
  "unlinked-window-close": Window;
  "unlinked-window-renamed": NamedWindow;
  "layout-change": Window & {
    readonly window_layout: string;
    readonly window_visible_layout: string;
    readonly window_raw_flags: string;
  };
  "session-changed": NamedSession;
  "session-renamed": NamedSession;
  "sessions-changed": Record<string, never>;
  "session-window-changed": Window & { readonly session_id: SessionId };
  "client-session-changed": NamedSession & { readonly client_name: string };
  "client-detached": { readonly client_name: string };
  "paste-buffer-changed": BufferName;
  "paste-buffer-deleted": BufferName;
  /** A null field is tmux's '-' for a resource absent from this subscription. */
  "subscription-changed": {
    readonly name: string;
    readonly session_id: SessionId | null;
    readonly window_id: WindowId | null;
    readonly window_index: number | null;
    readonly pane_id: PaneId | null;
    readonly value: string;
  };
  message: { readonly message: string };
  "config-error": { readonly error: string };
  exit: { readonly reason?: string };
}

// [LAW:types-are-the-program] Every state notification links its own wire
// fields to the matching public payload. Reply guards belong to exec.
type StateEvent = Exclude<
  EmitterTmuxMessage["type"],
  "begin" | "end" | "error"
>;
type Subscription<K extends keyof Notifications> = (
  client: TmuxConnection,
  event: K,
  listener: (value: Notifications[K]) => void,
) => () => void;

function state<K extends StateEvent>(
  project: (message: TmuxEventMap[K]) => Notifications[K],
): Subscription<K> {
  return (client, event, listener) => {
    // [LAW:no-ambient-temporal-coupling] The emitter keys by function identity.
    // Each registration owns one handler, even for the same listener twice.
    const handle = (message: TmuxEventMap[K]) => listener(project(message));
    client.on(event, handle);
    return () => client.off(event, handle);
  };
}

const pane = ({ paneId }: { paneId: number }) => ({
  pane_id: paneIdOf(paneId),
});
const window = ({ windowId }: { windowId: number }) => ({
  window_id: windowIdOf(windowId),
});
const namedWindow = (msg: { windowId: number; name: string }) => ({
  ...window(msg),
  window_name: latin1ToText(msg.name),
});
const session = ({ sessionId, name }: { sessionId: number; name: string }) => ({
  session_id: sessionIdOf(sessionId),
  session_name: latin1ToText(name),
});
const buffer = ({ name }: { name: string }) => ({
  buffer_name: latin1ToText(name),
});

// [LAW:no-ambient-temporal-coupling] A listener can mutate or transfer its
// buffer without changing the bytes seen by another listener.
const output = (msg: ChunkPayload) => ({
  pane_id: paneIdOf(msg.paneId),
  data: msg.data.slice(),
});

const subscriptions: { [K in keyof Notifications]: Subscription<K> } = {
  output: (client, _, listener) =>
    client.attachBytesSink({
      write(msg) {
        if (msg.age === undefined) listener(output(msg));
      },
      end: () => undefined,
    }),
  "extended-output": (client, _, listener) =>
    client.attachBytesSink({
      write(msg) {
        if (msg.age !== undefined) listener({ ...output(msg), age: msg.age });
      },
      end: () => undefined,
    }),
  // [LAW:single-enforcer] The router knows when the stream was interrupted,
  // including when tmux accepted a request to disable output.
  gap: (client, _, listener) =>
    client.attachBytesSink({
      write: () => undefined,
      gap: (id) => listener(id === undefined ? {} : { pane_id: paneIdOf(id) }),
      end: () => undefined,
    }),
  pause: state(pane),
  continue: state(pane),
  "pane-mode-changed": state(pane),
  "window-add": state(window),
  "window-close": state(window),
  "window-renamed": state(namedWindow),
  "window-pane-changed": state((msg) => ({ ...window(msg), ...pane(msg) })),
  "unlinked-window-add": state(window),
  "unlinked-window-close": state(window),
  "unlinked-window-renamed": state(namedWindow),
  "layout-change": state((msg) => ({
    ...window(msg),
    window_layout: msg.windowLayout,
    window_visible_layout: msg.windowVisibleLayout,
    window_raw_flags: msg.windowFlags,
  })),
  "session-changed": state(session),
  "session-renamed": state(session),
  "sessions-changed": state(() => ({})),
  "session-window-changed": state((msg) => ({
    ...window(msg),
    session_id: sessionIdOf(msg.sessionId),
  })),
  "client-session-changed": state((msg) => ({
    ...session(msg),
    client_name: latin1ToText(msg.clientName),
  })),
  "client-detached": state((msg) => ({
    client_name: latin1ToText(msg.clientName),
  })),
  "paste-buffer-changed": state(buffer),
  "paste-buffer-deleted": state(buffer),
  "subscription-changed": state((msg) => ({
    name: latin1ToText(msg.name),
    session_id: msg.sessionId === -1 ? null : sessionIdOf(msg.sessionId),
    window_id: msg.windowId === -1 ? null : windowIdOf(msg.windowId),
    window_index: msg.windowIndex === -1 ? null : msg.windowIndex,
    pane_id: msg.paneId === -1 ? null : paneIdOf(msg.paneId),
    value: latin1ToText(msg.value),
  })),
  message: state((msg) => ({ message: latin1ToText(msg.message) })),
  "config-error": state((msg) => ({ error: latin1ToText(msg.error) })),
  exit: state(({ reason }) => (reason === undefined ? {} : { reason })),
};

export function subscribe<K extends keyof Notifications>(
  client: TmuxConnection,
  event: K,
  listener: (value: Notifications[K]) => void,
): () => void {
  return subscriptions[event](client, event, listener);
}

/** The connection owner also owns any listeners the caller left installed. */
export class NotificationListeners {
  private readonly listeners = new Set<() => void>();

  on<K extends keyof Notifications>(
    client: TmuxConnection,
    event: K,
    listener: (value: Notifications[K]) => void,
  ): () => void {
    const unsubscribe = subscribe(client, event, listener);
    const stop = () => {
      if (this.listeners.delete(stop)) unsubscribe();
    };
    this.listeners.add(stop);
    return stop;
  }

  dispose(): void {
    for (const stop of this.listeners) stop();
  }
}

// src/mobx/index.ts
// `./mobx`: a tmux server as MobX observables. Needs the optional peers
// `mobx` and `@xterm/headless`.

// [LAW:decomposition] The subpath's public seam: a model is made only by
// `watchServer`, so its classes are exported as types.
export { watchValue, type Observation } from "./observation.js";
import {
  watchServer as openServer,
  type TmuxServer,
  type WatchServerOptions,
} from "./server.js";

export type { Focus, TmuxServer, WatchServerOptions } from "./server.js";

// [LAW:one-source-of-truth] Read the model's observables directly to preserve
// MobX tracking and demand.
export function watchServer(options?: WatchServerOptions): TmuxServer {
  const model = openServer(options);
  return {
    get connection() {
      return model.connection;
    },
    get pid() {
      return model.pid;
    },
    get version() {
      return model.version;
    },
    get ownSession() {
      return model.ownSession;
    },
    get sessions() {
      return model.sessions;
    },
    get windows() {
      return model.windows;
    },
    get panes() {
      return model.panes;
    },
    get clients() {
      return model.clients;
    },
    session: model.session,
    window: model.window,
    pane: model.pane.bind(model),
    on: model.on.bind(model),
    get focus() {
      return model.focus;
    },
    get panesOnScreen() {
      return model.panesOnScreen;
    },
    observation: model.observation.bind(model),
    onTrace: model.onTrace.bind(model),
    dispose: model.dispose.bind(model),
  };
}

export { WindowLinkError } from "../panes.js";
export type { ClosedConnection, ServerConnection } from "./lifecycle.js";
export type {
  ActivePane,
  Client,
  ControlClient,
  Pane,
  PaneContent,
  PanePreview,
  Session,
  SessionWindow,
  TerminalClient,
  VisiblePane,
  Window,
} from "./entities.js";
export type { Cursor, PaneExit } from "./feeds.js";
export type { PaneRect } from "../window-terminal/engine/window-model.js";
export type { Cell } from "./placement.js";
export type { Screen } from "./screen.js";
export type { ModelTraceEvent, FeedState, FeedRequest } from "./trace.js";

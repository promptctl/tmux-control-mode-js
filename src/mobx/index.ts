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
export const watchServer: (options?: WatchServerOptions) => TmuxServer =
  openServer;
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

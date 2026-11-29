// src/mobx/index.ts
// `./mobx`: a tmux server as MobX observables. Needs the optional peers
// `mobx` and `@xterm/headless`.

// [LAW:decomposition] The subpath's public seam: a model is made only by
// `watchServer`, so its classes are exported as types.
export { watchServer } from "./server.js";
export type {
  Focus,
  Held,
  HeldSubscription,
  ServerConnection,
  TmuxServer,
  WatchServerModelOptions,
} from "./server.js";
export type {
  Client,
  ControlClient,
  Pane,
  PaneContent,
  Session,
  SessionWindow,
  TerminalClient,
  VisiblePane,
  Window,
} from "./entities.js";
export type {
  Cursor,
  PaneExit,
  PaneGeometry,
  PaneProcessState,
} from "./feeds.js";
export type { Cell } from "./placement.js";
export type { Screen } from "./screen.js";
export { parseVariableName, type VariableName } from "./variable.js";

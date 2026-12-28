// src/mock/index.ts
// Public entry for the in-process tmux control-mode mock.
//
// [LAW:one-source-of-truth] Re-exports only. Pure (no Node deps) — usable from
// Node integration tests and the browser tutorial alike.

export { MockTmuxServer } from "./server.js";
export type {
  MockScenario,
  CommandReply,
  MockServerOptions,
} from "./server.js";

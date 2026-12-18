// tmux-control-mode-js/browser — browser-safe runtime surface
//
// The pane-output consumer primitives (sinks, scopes, topology) plus the
// shared types, with ZERO Node.js coupling. The Node-only transport and
// client live behind the root entry (`.`); a browser / Deno / Bun
// consumer imports from here and never pulls `node:*` into its bundle.
//
// [LAW:decomposition] The real seam is between the pure pane-output core and
//   the Node transport. This entry exposes only the former, so a bundler never
//   has to resolve `node:child_process` to build a browser graph.
// [LAW:one-way-deps] Browser consumers depend on pure modules only; nothing
//   re-exported here transitively reaches the transport layer.
// [LAW:one-source-of-truth] Re-exports only — every symbol's definition lives
//   in its owning module, identical to the root entry's view of it.

// [LAW:one-way-deps] Both readers depend only on the byte sink contract
// and TextDecoder. A browser can use them without the spawn transport.
export {
  attachLineSink,
  type LineEvent,
  type LineHandler,
  type LineSinkOptions,
} from "./line-sink.js";
export { createTextStreamSink } from "./sinks/text-stream.js";

export {
  serverScope,
  sessionScope,
  windowScope,
  paneScope,
  SinkRegistry,
  PaneTopologyManager,
  TopologyEpochTracker,
  parsePaneListLine,
  PANE_LIST_FORMAT,
} from "./pane-output.js";
export type {
  BytesSink,
  ChunkPayload,
  AttachOptions,
  PaneScope,
  PaneMeta,
  PaneListEntry,
} from "./pane-output.js";
// [LAW:single-enforcer] A browser-side connection routes pane output by
//   composing the one router every connector uses, never a copy of it.
export { TopologyRouter } from "./topology-router.js";
export type { RunCommand } from "./topology-router.js";
export { DeliveryQueue } from "./delivery-queue.js";
export type { Outcome } from "./delivery-queue.js";

export { isTmuxMessage } from "./emitter.js";
export type {
  TmuxEventMap,
  EmitterMessage,
  EmitterTmuxMessage,
} from "./emitter.js";

export type {
  CommandResponse,
  PaneCapture,
  NewWindowResult,
  PaneGeometry,
  PaneProcessState,
  PaneProcessStatus,
  PaneRecord,
  SessionRecord,
  TmuxMessage,
  WindowLayout,
  WindowLayoutFields,
  WindowRecord,
} from "./protocol/types.js";
export { parseWindowLayout } from "./protocol/layout.js";
export { latin1ToBytes } from "./protocol/byte-codec.js";
export type { ConnectionState } from "./connection-state.js";
export type {
  TmuxConnection,
  SubscriptionSurface,
  ClientSizeSurface,
  SplitOptions,
} from "./client.js";

// [LAW:one-source-of-truth] The tmux version-compatibility contract is pure
//   (zero Node coupling), so it ships identically on the browser surface. A
//   browser consumer issuing requestReport over a TmuxConnection must be able
//   to catch its version-precondition failure and pre-check the floor itself.
export { UnsupportedTmuxVersionError } from "./errors.js";
// [LAW:one-source-of-truth] The whole typed-error taxonomy is pure (each class
//   extends Error over type-only imports). A browser consumer driving commands
//   over a TmuxConnection — e.g. window-terminal's subscribe/seed seam — must be
//   able to classify a rejection by CLASS (surface-vs-quiet) rather than by
//   parsing tmux's English. `isConnectionGone` is the shared quiet-vs-surface
//   predicate; the classes back consumer-side `instanceof` checks and tests.
export {
  TmuxCommandError,
  TmuxProtocolError,
  TmuxUnansweredError,
  TmuxInvalidCommandError,
  TmuxReplyFormatError,
  PaneCwdUnavailableError,
  TransportClosedError,
  TransportSendError,
  TransportThrewError,
  UnrecognizedTmuxVersionError,
  isConnectionGone,
  isAlreadyUnsubscribed,
} from "./errors.js";
export type { TmuxVersion } from "./tmux-compat.js";
export {
  MIN_TMUX_VERSION,
  QUERY_CLIPBOARD_MIN_VERSION,
  PASTE_BUFFER_NOTIFY_MIN_VERSION,
  MESSAGE_NOTIFY_MIN_VERSION,
  REQUEST_REPORT_MIN_VERSION,
  PANE_CWD_MIN_VERSION,
  RETAIN_EXIT_MIN_VERSION,
  EMPTY_WINDOW_MIN_VERSION,
  RESPAWN_PANE_MIN_VERSION,
  missingCwdFallback,
  parseTmuxVersion,
  meetsTmuxVersion,
} from "./tmux-compat.js";

// [LAW:one-type-per-behavior] The free command functions are one family — pure
//   builders over `TmuxConnection` with no transport coupling — so the whole
//   set ships on the browser surface, identical to the root entry's view.
export {
  type PaneLocation,
  type NewWindowOptions,
  type CellSize,
  type SplitPaneOptions,
  WindowSetupError,
  splitPane,
  resizePane,
  resizeWindow,
  renameSession,
  renameWindow,
  closePane,
  closeWindow,
  unlinkWindow,
  selectSession,
  selectWindow,
  selectPane,
  inspectPane,
  waitForPaneExit,
  type ProcessReport,
  type PaneExit,
  focusPane,
  listWindows,
  listPanes,
  listSessions,
  pressKey,
  type NamedKey,
  sendKeys,
  sendToPaneOnly,
  sendKeyBytes,
  splitWindow,
  PaneAction,
  setPaneAction,
  subscribeRaw,
  unsubscribe,
  setFlags,
  clearFlags,
  requestReport,
  queryClipboard,
  queryTmuxVersion,
  capturePane,
  newWindow,
  newEmptyWindow,
  respawnPane,
  paneCwd,
  getOwnClient,
} from "./commands/index.js";
export type {
  NewWindowPlacement,
  OwnClient,
  PaneProcess,
} from "./commands/index.js";

export {
  readPaneText,
  type PaneTextOptions,
  capturePaneScreen,
  type PaneScreen,
  type ScreenCaptureOptions,
} from "./pane-screen.js";

export {
  readFormat,
  readFormats,
  watchFormat,
  type FormatTarget,
  type FormatQuery,
  type FormatState,
  type Watch,
} from "./watch-format.js";
export {
  readServer,
  type ServerSnapshot,
  type WatcherSnapshot,
  currentLocation,
  uniquePanes,
  paneLocations,
  watchServer,
  type ServerState,
  type PaneInfo,
  type WindowInfo,
  type SessionInfo,
  type ObservedSession,
} from "./server-tree.js";
export type { PaneSelection } from "./pane-origin.js";
export {
  startCommand,
  WindowLinkSetupError,
  type StartCommandOptions,
  type CommandRun,
  type WatcherCommandRun,
} from "./command-run.js";

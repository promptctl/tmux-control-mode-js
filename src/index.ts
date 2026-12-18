// tmux-control-mode-js — public API
// [LAW:one-source-of-truth] All consumer-facing exports are declared here only.

export { TmuxClient } from "./client.js";
export type {
  TmuxConnection,
  StartupState,
  SubscriptionSurface,
  ClientSizeSurface,
  ClientSizeClaim,
  SplitOptions,
  TmuxClientOptions,
} from "./client.js";
export type {
  LineRequests,
  Replies,
  RequestOutcome,
  TmuxRequest,
} from "./command-line.js";
export type { CommandSequence, TmuxCommand } from "./protocol/encoder.js";
export type { ConnectionState } from "./connection-state.js";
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
  UnsupportedTmuxVersionError,
  UnrecognizedTmuxVersionError,
  isConnectionGone,
  isAlreadyUnsubscribed,
} from "./errors.js";

// [LAW:one-source-of-truth] tmux version-compatibility contract. These are the
// machine-readable form of the support floors the README Compatibility table
// mirrors — library surface, consumed by requestReport's version gate and
// available to consumers that want to pre-check before issuing a command.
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
  CLIENT_LOOP_MIN_VERSION,
  missingCwdFallback,
  parseTmuxVersion,
  meetsTmuxVersion,
} from "./tmux-compat.js";

export { PaneAction } from "./protocol/types.js";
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
export { latin1ToBytes } from "./protocol/byte-codec.js";
export { parseWindowLayout } from "./protocol/layout.js";

export type {
  TmuxEventMap,
  EmitterMessage,
  EmitterTmuxMessage,
} from "./emitter.js";
export { isTmuxMessage } from "./emitter.js";

export type {
  CrossSessionLayoutChangeMessage,
  CrossSessionLayoutDecodeErrorMessage,
  CrossSessionLayoutFetchFailedMessage,
  CrossSessionLayoutHookRestoredMessage,
  CrossSessionLayoutMessage,
  CrossSessionLayoutOverrunMessage,
  CrossSessionLayoutRepairFailedMessage,
  CrossSessionLayoutUncoveredMessage,
} from "./cross-session-layout.js";

export type {
  BytesSink,
  ChunkPayload,
  AttachOptions,
  PaneScope,
  PaneMeta,
  PaneListEntry,
} from "./pane-output.js";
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

export { TopologyRouter } from "./topology-router.js";
export { DeliveryQueue } from "./delivery-queue.js";
export type { BatchWrapper, Outcome, ReportError } from "./delivery-queue.js";

export { createTextStreamSink } from "./sinks/text-stream.js";

export { attachLineSink } from "./line-sink.js";
export type { LineEvent, LineHandler, LineSinkOptions } from "./line-sink.js";

export { spawnTmux } from "./transport/spawn.js";
export type {
  TmuxTransport,
  SendResult,
  SpawnOptions,
} from "./transport/types.js";
export {
  tmuxSocketDir,
  listTmuxSocketNames,
  isTmuxServerAlive,
} from "./transport/sockets.js";

// [LAW:types-are-the-program] Free-function command surface — all tmux
// commands are functions over TmuxConnection, not methods on TmuxClient.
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
  setPaneAction,
  subscribeRaw,
  unsubscribe,
  setFlags,
  clearFlags,
  requestReport,
  queryClipboard,
  queryTmuxVersion,
  checkTmuxVersion,
  getServerPid,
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
  TmuxVersionCheck,
  PaneProcess,
} from "./commands/index.js";
export {
  connect,
  connectWatcher,
  type Watcher,
  type WatcherOptions,
  type ConnectOptions,
  watchServerArgs,
  watchServerOptions,
} from "./watch-server.js";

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

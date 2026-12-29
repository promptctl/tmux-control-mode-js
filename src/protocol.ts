// Building a control-mode adapter requires byte-faithful responses, command
// blocks, notifications and flow control on the same transport.
export * from "./protocol/index.js";
export {
  TmuxClient,
  type TmuxClientOptions,
  type TmuxConnection,
  type Executor,
  type SubscriptionSurface,
  type ClientSizeSurface,
  type ClientSizeClaim,
  type StartupState,
} from "./client.js";
export type {
  TmuxTransport,
  SendResult,
  TransportClose,
} from "./protocol/transport.js";
export type { ConnectionState, TopologyError } from "./connection-state.js";
export type {
  LineRequests,
  Replies,
  RequestOutcome,
  TmuxRequest,
} from "./command-line.js";
export {
  type TmuxEventMap,
  type EmitterMessage,
  type EmitterTmuxMessage,
  isTmuxMessage,
} from "./emitter.js";
export {
  TmuxCommandError,
  TmuxStartupTimeoutError,
  TmuxInvalidCommandError,
  TmuxProtocolError,
  TmuxReplyFormatError,
  TmuxUnansweredError,
  TransportClosedError,
  TransportSendError,
  TransportThrewError,
  UnsupportedTmuxVersionError,
  UnrecognizedTmuxVersionError,
  isAlreadyUnsubscribed,
  isConnectionGone,
} from "./errors.js";
export {
  type BytesSink,
  type ChunkPayload,
  type PaneScope,
  type AttachOptions,
  serverScope,
  paneScope,
  sessionScope,
  windowScope,
} from "./pane-output.js";
export {
  attachLineSink,
  type LineEvent,
  type LineHandler,
  type LineSinkOptions,
} from "./line-sink.js";
export { createTextStreamSink } from "./sinks/text-stream.js";
export { TopologyRouter, type RunCommand } from "./topology-router.js";
export {
  DeliveryQueue,
  type Outcome,
  type BatchWrapper,
} from "./delivery-queue.js";
export { paneNumber } from "./protocol/targets.js";

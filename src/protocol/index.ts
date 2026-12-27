// src/protocol/index.ts
// Barrel export for the protocol layer.
// Zero Node.js dependencies — operates on strings and Uint8Array only.
// Usable in browser, Deno, Bun, Node.

// [LAW:one-source-of-truth] Re-exports only; no logic lives here.

export type {
  BeginMessage,
  EndMessage,
  ErrorMessage,
  OutputMessage,
  ExtendedOutputMessage,
  PaneOutputMessage,
  PauseMessage,
  ContinueMessage,
  PaneModeChangedMessage,
  WindowAddMessage,
  WindowCloseMessage,
  WindowRenamedMessage,
  WindowPaneChangedMessage,
  UnlinkedWindowAddMessage,
  UnlinkedWindowCloseMessage,
  UnlinkedWindowRenamedMessage,
  LayoutChangeMessage,
  PaneGeometry,
  WindowLayout,
  WindowLayoutFields,
  SessionChangedMessage,
  SessionRenamedMessage,
  SessionsChangedMessage,
  SessionWindowChangedMessage,
  ClientSessionChangedMessage,
  ClientDetachedMessage,
  PasteBufferChangedMessage,
  PasteBufferDeletedMessage,
  SubscriptionChangedMessage,
  MessageMessage,
  ConfigErrorMessage,
  ExitMessage,
  ProtocolErrorMessage,
  TmuxMessage,
  CommandResponse,
  UnsolicitedResponseMessage,
  UnguardedLineMessage,
  PaneProcessState,
  PaneProcessStatus,
  PaneRecord,
  WindowRecord,
} from "./types.js";

export { PaneAction, emptyKeysResponse } from "./types.js";

export { TmuxParser, type ReplyBlock } from "./parser.js";

export { serializeMessage } from "./serializer.js";

export { parseWindowLayout, windowLayoutFields } from "./layout.js";

export { decodeOctalEscapes, encodeOctalEscapes } from "./decode.js";

export { bytesToLatin1, latin1ToBytes } from "./byte-codec.js";

export type { TmuxCommand, CommandSequence } from "./encoder.js";
export {
  tmuxEscape,
  sendKeys,
  sendKeyBytes,
  refreshClientSize,
  refreshClientWindowSize,
  refreshClientClearWindowSize,
  refreshClientPaneAction,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "./encoder.js";

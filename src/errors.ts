// src/errors.ts
// Typed errors thrown by TmuxClient.
//
// The library used to reject command Promises with a raw `CommandResponse`
// object — callers had to either check `success: false` on the resolve path
// or duck-type the rejection. Bridges (websocket, electron) ended up writing
// the same `"success" in err && err.success === false` check; library
// consumers had no `instanceof` to use.
//
// TmuxCommandError is the typed receipt: it extends Error (so it survives
// every Promise pipeline that expects an Error), and it carries the original
// `CommandResponse` on `.response` so consumers can still inspect tmux's
// output lines.
//
// [LAW:single-enforcer] One class for command failures; downstream
// `instanceof TmuxCommandError` is the authoritative check.

import { latin1ToText } from "./protocol/byte-codec.js";
import { BridgeError } from "./bridge-error.js";
import type { ConnectionState } from "./connection-state.js";
import { commandLineFault } from "./protocol/encoder.js";
import type { CommandResponse } from "./protocol/types.js";
import type { TmuxVersion } from "./tmux-compat.js";

/**
 * Thrown via Promise rejection when a command tmux ran for the line receives
 * an `%error` reply instead of `%end`: the first that did, as tmux runs
 * nothing after it in a `;` list. Every command flows through
 * `TmuxClient.execute` (the sole dispatch path), including the command
 * helpers in `./commands/index.ts` that compose on top of it; any of them
 * can reject with this error.
 *
 * That command's `CommandResponse` (containing the captured error output) is
 * available on `.response`; output of the line's earlier commands is not.
 *
 * Usage:
 *
 *     try {
 *       await client.execute("nonsense-command");
 *     } catch (err) {
 *       if (err instanceof TmuxCommandError) {
 *         console.error("tmux rejected:", err.response.output);
 *       } else {
 *         throw err;
 *       }
 *     }
 */
export class TmuxCommandError extends Error {
  readonly response: CommandResponse;
  /** Decoded diagnostics. The protocol response retains the original bytes. */
  readonly output: readonly string[];

  constructor(response: CommandResponse) {
    // First non-empty output line is usually tmux's diagnostic; fall back to
    // a generic message when tmux returned no body. A response-block line
    // may carry a trailing \r run (TmuxParser.processLine() no longer strips
    // it there, for capture-pane byte fidelity — see CommandResponse.output's
    // doc), so strip the whole run before judging "empty" and before using
    // the line as the message, or a lone "\r\r" line would survive a
    // single-\r strip and silently become the headline instead of being
    // skipped as blank.
    const output = response.output.map(latin1ToText);
    const headline =
      output
        .map((line) => line.replace(/\r+$/, ""))
        .find((line) => line.length > 0) ?? "tmux command failed (%error)";
    super(headline);
    this.name = "TmuxCommandError";
    this.response = response;
    this.output = output;
  }
}

/**
 * Thrown via Promise rejection when a command could not be handed to the
 * transport at all and the transport is not ending — its refusal had
 * `SendResult.closing` false (a socket still connecting). A command refused
 * because the connection is ending or has ended gets
 * {@link TransportClosedError} instead. Distinct from {@link TmuxCommandError}:
 * the command never reached tmux, so there is no `CommandResponse` to carry.
 *
 * [LAW:types-are-the-program] "Never sent" is its own domain category with its
 * own shape (a transport reason, no command number), not a command failure
 * wearing fake response fields.
 */
export class TransportSendError extends Error {
  /** The transport's stated refusal reason, verbatim. */
  readonly reason: string;

  constructor(reason: string) {
    super(`command not sent: ${reason}`);
    this.name = "TransportSendError";
    this.reason = reason;
  }
}

/**
 * A request's line was not sent because the transport's `send` threw, which
 * its contract (`SendResult`) never does. What it threw is the `cause`.
 */
export class TransportThrewError extends Error {
  constructor(cause: unknown) {
    super("command not sent: the transport's send threw", { cause });
    this.name = "TransportThrewError";
  }
}

/**
 * Thrown via Promise rejection when a command was accepted by the transport
 * (queued, or with tmux still replying to its line), refused by a
 * transport that was closing (`SendResult.closing`), or issued after the
 * connection closed — the connection ended before tmux ever replied. Only an
 * accepted command may have reached tmux and run. Distinct from
 * {@link TransportSendError} (a transport that is not ending refused the
 * command) and {@link TmuxCommandError} (tmux replied, and the reply was
 * `%error`): here tmux never got the chance to report the command's fate.
 *
 * [LAW:types-are-the-program] "The connection ended before an answer
 * arrived" is its own domain category — it carries why the connection ended,
 * not a fabricated `CommandResponse`.
 */
export class TransportClosedError extends Error {
  /**
   * For a send refused during shutdown, the immediate refusal. Otherwise
   * the reason of the connection’s exit event: tmux's text for a failed
   * startup command, else what its `%exit` said, else the transport's close
   * reason. `undefined` when tmux gave none. tmux's text is decoded as UTF-8.
   * Only the transport's reason can span lines: `spawnTmux` gives the end of
   * what a child that never reached a server wrote to stderr.
   */
  readonly reason: string | undefined;

  constructor(
    reason: string | undefined,
    /** Successful protocol blocks received before the line was cut off. */
    readonly completed: readonly CommandResponse[] = [],
  ) {
    super(
      reason === undefined
        ? "transport closed before command completed"
        : `transport closed before command completed: ${reason}`,
    );
    this.name = "TransportClosedError";
    this.reason = reason;
  }
}

/**
 * Thrown via Promise rejection when a command is invoked against a running
 * tmux older than the command's minimum version. This is a *precondition*
 * failure surfaced by the library before the command reaches tmux — distinct
 * from {@link TmuxCommandError}, which wraps tmux's own `%error` reply.
 *
 * The library supports tmux 3.2+, but individual commands have higher floors
 * (e.g. `requestReport` needs the `refresh-client -r` flag, added in tmux 3.5).
 * Without this guard the caller would receive tmux's raw "unknown flag"
 * `%error` instead of a message naming the actual requirement.
 *
 * [LAW:types-are-the-program] A version precondition failure is its own
 * domain category, not a tmux runtime error — it carries the required and
 * actual versions as data, so `instanceof UnsupportedTmuxVersionError` is the
 * authoritative check and consumers can branch on the gap.
 *
 * Usage:
 *
 *     try {
 *       await requestReport(client, paneId, "\x1b]10;?\x07");
 *     } catch (err) {
 *       if (err instanceof UnsupportedTmuxVersionError) {
 *         console.error(`needs tmux ${err.required.major}.${err.required.minor}`);
 *       } else {
 *         throw err;
 *       }
 *     }
 */
export class UnsupportedTmuxVersionError extends Error {
  readonly feature: string;
  readonly required: TmuxVersion;
  readonly actual: TmuxVersion;

  constructor(feature: string, required: TmuxVersion, actual: TmuxVersion) {
    super(
      `${feature} requires tmux ${required.major}.${required.minor}+, ` +
        `but the running tmux is ${actual.major}.${actual.minor}`,
    );
    this.name = "UnsupportedTmuxVersionError";
    this.feature = feature;
    this.required = required;
    this.actual = actual;
  }
}

/**
 * Thrown via Promise rejection when the running tmux answers `#{version}`
 * with a value that is not a tmux version shape — a vendor tag such as
 * OpenBSD base's `openbsd-7.4`. The reply is well-formed (so this is not a
 * {@link TmuxReplyFormatError}); the library just cannot place it against a
 * version floor, so a gated feature is refused rather than guessed into.
 * `reported` is the raw reply.
 */
export class UnrecognizedTmuxVersionError extends Error {
  readonly reported: readonly string[];

  constructor(reported: readonly string[]) {
    super(
      `the running tmux reports an unrecognised version: ${JSON.stringify(reported)}`,
    );
    this.name = "UnrecognizedTmuxVersionError";
    this.reported = reported;
  }
}

/**
 * Thrown via Promise rejection when a dispatched tmux command's `%end`/
 * `%error` guard terminator was malformed on the wire (fewer than the three
 * required fields — SPEC.md §5 — or a number field that is not an unsigned
 * decimal integer) while its response block was open. Distinct
 * from {@link TmuxCommandError} (a well-formed `%error` reply): here tmux's
 * own response framing was unparseable, not merely negative, so whether the
 * command actually applied is unknown — only that the connection is corrupted
 * at exactly the moment this command's block should have closed.
 *
 * The parser still recovers (`TmuxParser`'s malformed-guard-terminator
 * tolerance): the block force-closes so subsequent traffic routes normally,
 * and this rejection is the caller's only signal that this command's true
 * outcome was never learned. `output` carries whatever lines the command
 * produced before the corrupted terminator — the same diagnostic value
 * {@link TmuxCommandError} preserves on a real `%error`, just without a
 * `timestamp`/`success` to pair it with (there is no well-formed
 * `CommandResponse` here; the terminator that would have carried it is
 * exactly what was corrupted).
 *
 * [LAW:types-are-the-program] "The terminator itself was corrupted" is its
 * own domain category, not a command failure wearing a fake `%error` shape —
 * it carries the raw malformed line and partial output, not a fabricated
 * `CommandResponse`.
 */
export class TmuxProtocolError extends Error {
  readonly commandNumber: number;
  readonly line: string;
  readonly output: readonly string[];

  constructor(
    commandNumber: number,
    line: string,
    output: readonly string[] = [],
  ) {
    super(
      `malformed guard terminator for command ${commandNumber}: ${JSON.stringify(line)}`,
    );
    this.name = "TmuxProtocolError";
    this.commandNumber = commandNumber;
    this.line = line;
    this.output = output;
  }
}

/**
 * tmux ended a command line `request()` wrote before replying to each of its
 * commands: it ran fewer than the line holds, so a command left without a
 * reply may not have run. Only that line's requests hear it; the sentinel
 * still ends the line, so every later line is answered as usual.
 */
export class TmuxUnansweredError extends Error {
  constructor(
    readonly lineNumber: number,
    readonly replies: number,
    readonly commands: number,
  ) {
    super(
      `tmux ended command line ${lineNumber} after ${replies} of its ${commands} commands' replies`,
    );
    this.name = "TmuxUnansweredError";
  }
}

/**
 * `execute()` refused a command it cannot send as one line; the message says
 * why (see `commandLineFault`). A newline makes tmux read two lines, an empty
 * line detaches the client, and a NUL makes tmux run only what precedes it
 * and reply success. Nothing was sent.
 */
export class TmuxInvalidCommandError extends Error {
  readonly command: string;

  // The message leaves the command out: an -e value in it is often a
  // credential, and a bridge forwards this message to its peer.
  constructor(command: string, fault: string) {
    super(`command refused: ${fault}`);
    this.name = "TmuxInvalidCommandError";
    this.command = command;
  }
}

// [LAW:single-enforcer] The one predicate every TmuxConnection.execute
// (TmuxClient, the WebSocket client, the Electron renderer) applies before
// sending, so a caller sees the same typed error locally and over a bridge.
export function invalidCommand(
  command: string,
): TmuxInvalidCommandError | null {
  const fault = commandLineFault(command);
  return fault === null ? null : new TmuxInvalidCommandError(command, fault);
}

/**
 * A command succeeded but its reply does not have the shape of the `-F`
 * format the library sent with it (e.g. `newWindow`'s `@N\t%N`). The block
 * closed normally, so this is not a {@link TmuxProtocolError}; it means the
 * library's reply format and the running tmux disagree. Whatever the command
 * does (`newWindow` creates a window) did happen. `output` is decoded as UTF-8.
 */
export class TmuxReplyFormatError extends Error {
  readonly command: string;
  readonly output: readonly string[];

  constructor(command: string, raw: readonly string[], detail?: string) {
    const output = raw.map(latin1ToText);
    const context = detail === undefined ? "" : ` (${detail})`;
    super(
      `unexpected reply to ${JSON.stringify(command)}${context}: ${JSON.stringify(output)}`,
    );
    this.name = "TmuxReplyFormatError";
    this.command = command;
    this.output = output;
  }
}

/**
 * tmux answered `paneCwd()` with no path: it could not read the pane's cwd.
 * That happens for a pane with no process (a dead pane, or
 * `newEmptyWindow()`'s until `respawnPane()`), or for a new pane whose child
 * has not yet taken its pty (a window of microseconds after `newWindow()`
 * returns). Not a {@link TmuxReplyFormatError}: the reply has the right shape.
 * A retry helps only straight after `newWindow()`; a pane with no process
 * stays unreadable.
 */
export class PaneCwdUnavailableError extends Error {
  readonly paneId: number;

  constructor(paneId: number) {
    super(`tmux could not read the cwd of pane %${paneId}`);
    this.name = "PaneCwdUnavailableError";
    this.paneId = paneId;
  }
}

/**
 * Classify a command rejection as "no live connection carried it" — the
 * connection ended before tmux replied ({@link TransportClosedError}), a
 * transport not yet open refused the send ({@link TransportSendError}), or,
 * for a bridged connection, the bridge closed with the call in flight
 * (`BridgeError` `BRIDGE_CLOSED`). Each means the command never got a verdict
 * from a live tmux, so the operation it drove is *moot*: the next connection
 * to reach ready re-drives the pane / subscription it targeted.
 *
 * Any other rejection class ({@link TmuxCommandError}, {@link TmuxProtocolError},
 * anything else) means tmux was ALIVE and the effect's real outcome matters —
 * that is the meaning-altering failure a seam must surface, not swallow.
 *
 * [LAW:single-enforcer] The connection-gone predicate lives once, here, beside
 *   the taxonomy it classifies. Both the bridge resume-strand seam and the
 *   window-terminal subscribe/seed seam split quiet-vs-surface through this one
 *   check, so the two sites cannot drift on what "gone" means.
 */
export const isConnectionGone = (err: unknown): boolean =>
  err instanceof TransportClosedError ||
  err instanceof TransportSendError ||
  (err instanceof BridgeError && err.code === "BRIDGE_CLOSED");

// [LAW:single-enforcer] A ready connection can still own a name if the
// transport refuses the send or the bridge refuses to dispatch it.
export function isLiveSendRefusal(
  err: unknown,
  state: ConnectionState,
): boolean {
  return (
    state.status === "ready" &&
    (err instanceof TransportSendError ||
      (err instanceof BridgeError &&
        (err.code === "BRIDGE_CLOSED" || err.code === "BRIDGE_RATE_LIMITED")))
  );
}

/**
 * Classify an `unsubscribe` rejection as "the name already holds no
 * subscription here": the connection is gone and took its subscriptions with
 * it ({@link isConnectionGone}), or a bridge answered
 * `BRIDGE_UNKNOWN_SUBSCRIPTION` because this connection never held the name —
 * an unsubscribe made during a reconnect reaches the next connection. Either
 * way the state the unsubscribe asked for already holds, as tmux itself
 * answers an absent name with success.
 */
export const isAlreadyUnsubscribed = (err: unknown): boolean =>
  // A non-closing transport may refuse a send while still owning the name.
  (isConnectionGone(err) && !(err instanceof TransportSendError)) ||
  (err instanceof BridgeError && err.code === "BRIDGE_UNKNOWN_SUBSCRIPTION");

/** A rejection or a throw as an Error: itself when it is one. */
export const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

// [LAW:no-silent-failure] A custom executor can return a %error as data.
// Never interpret its diagnostic as a record or continue a multi-step launch.
export function successfulReply(reply: CommandResponse): CommandResponse {
  if (!reply.success) throw new TmuxCommandError(reply);
  return reply;
}

/** The initial tmux command never finished. The owned transport has been released. */
export class TmuxStartupTimeoutError extends Error {
  static readonly timeoutMs = 10_000;
  constructor() {
    super(
      `tmux did not answer its startup within ${TmuxStartupTimeoutError.timeoutMs / 1000}s`,
    );
    this.name = "TmuxStartupTimeoutError";
  }
}

/** What the checked operation established. A refused guard reports no finer cause. */
export class PaneActionError extends Error {
  constructor(
    readonly reason:
      | "unresolved"
      | "exit-unavailable"
      | "input-refused"
      | "link-refused"
      | "unlink-refused",
    message: string,
  ) {
    super(message);
    this.name = "PaneActionError";
  }
}

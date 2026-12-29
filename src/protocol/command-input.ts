import { isResourceId, parseSigilId } from "./targets.js";

declare const commandLine: unique symbol;
declare const clientSize: unique symbol;
declare const sizeWindowId: unique symbol;
declare const subscriptionName: unique symbol;
declare const formatSubscription: unique symbol;

// [LAW:types-are-the-program] One nonempty line suitable for the control
// transport. It may hold several commands or text tmux itself refuses.
export type CommandLine = string & { readonly [commandLine]: true };

/**
 * The library refused input it cannot send as a tmux command. Nothing was
 * sent. `command` holds the original command line or the rejected argument.
 */
export class TmuxInvalidCommandError extends Error {
  readonly command: string;

  // The message leaves the input out: an -e value in it is often a
  // credential, and a bridge forwards this message to its peer.
  constructor(command: string, fault: string) {
    super(`command refused: ${fault}`);
    this.name = "TmuxInvalidCommandError";
    this.command = command;
  }
}

// [LAW:parse-dont-validate] tmux takes what follows a newline as a second
// line, drops what follows a NUL while replying success, and detaches the
// control client on an empty line (SPEC §4.1).
// [LAW:single-enforcer] Every execute boundary uses this same line rule.
export function parseCommandLine(
  text: string,
): CommandLine | TmuxInvalidCommandError {
  if (/[\n\0]/.test(text))
    return new TmuxInvalidCommandError(text, "it holds a newline or NUL");
  if (text === "") return new TmuxInvalidCommandError(text, "it is empty");
  return text as CommandLine;
}

// [LAW:single-enforcer] A size is checked at intake, so reconciliation can
// render it without a second check. Bounds are tmux's WINDOW_MINIMUM/MAXIMUM.
export interface ClientSize {
  readonly width: number;
  readonly height: number;
  readonly [clientSize]: true;
}

export type SizeWindowId = number & { readonly [sizeWindowId]: true };

const SIDE_MIN = 1;
const SIDE_MAX = 10000;

function isSizeSide(side: unknown): side is number {
  return (
    typeof side === "number" &&
    Number.isInteger(side) &&
    side >= SIDE_MIN &&
    side <= SIDE_MAX
  );
}

export function parseClientSize(
  width: unknown,
  height: unknown,
): ClientSize | TmuxInvalidCommandError {
  if (!isSizeSide(width) || !isSizeSide(height)) {
    return new TmuxInvalidCommandError(
      "refresh-client -C",
      `each size side must be an integer in ${SIDE_MIN}..${SIDE_MAX}`,
    );
  }
  return { width, height } as ClientSize;
}

export function parseSizeWindowId(
  id: unknown,
): SizeWindowId | TmuxInvalidCommandError {
  if (typeof id !== "number" || !isResourceId(id)) {
    return new TmuxInvalidCommandError(
      "refresh-client -C",
      "window id must be an unsigned 32-bit integer",
    );
  }
  return id as SizeWindowId;
}

// [LAW:parse-dont-validate] tmux splits -B at the first two colons. Named
// subscription APIs also require one nonempty word. Raw commands can name
// subscriptions with spaces, which the notification parser preserves.
export type SubscriptionName = string & { readonly [subscriptionName]: true };
export type FormatSubscription = readonly [
  name: SubscriptionName,
  what: string,
  format: string,
] & { readonly [formatSubscription]: true };

export function parseSubscriptionName(
  name: unknown,
): SubscriptionName | TmuxInvalidCommandError {
  if (typeof name !== "string")
    return new TmuxInvalidCommandError(
      "refresh-client -B",
      "subscription name must be a string",
    );
  if (name === "" || /[:\s\0]/.test(name))
    return new TmuxInvalidCommandError(
      name,
      "subscription name must be non-empty with no ':', whitespace or NUL",
    );
  return name as SubscriptionName;
}

// [LAW:single-enforcer] tmux splits the unquoted argument at the first
// two colons, so the target cannot contain a colon and the format can.
// The target grammar also prevents tmux from wrapping oversized uint IDs.
export function parseFormatSubscription(
  name: unknown,
  what: unknown,
  format: unknown,
): FormatSubscription | TmuxInvalidCommandError {
  const parsedName = parseSubscriptionName(name);
  if (parsedName instanceof TmuxInvalidCommandError) return parsedName;
  if (typeof what !== "string")
    return new TmuxInvalidCommandError(
      "refresh-client -B",
      "subscription what must be a string",
    );
  if (
    what !== "" &&
    what !== "%*" &&
    what !== "@*" &&
    parseSigilId("%", what) === undefined &&
    parseSigilId("@", what) === undefined
  )
    return new TmuxInvalidCommandError(
      what,
      "subscription what must be empty, %*, @*, or a pane (%N) or window (@N) ID in the unsigned 32-bit range",
    );
  if (typeof format !== "string")
    return new TmuxInvalidCommandError(
      "refresh-client -B",
      "subscription format must be a string",
    );
  if (format.includes("\0"))
    return new TmuxInvalidCommandError(
      format,
      "subscription format must hold no NUL",
    );
  return [parsedName, what, format] as const as FormatSubscription;
}

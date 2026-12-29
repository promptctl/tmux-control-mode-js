declare const commandLine: unique symbol;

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

// [LAW:parse-dont-validate] tmux splits -B at the first two colons. Named
// subscription APIs also require one nonempty word. Raw commands can name
// subscriptions with spaces, which the notification parser preserves.
export function invalidSubscriptionName(
  name: string,
): TmuxInvalidCommandError | undefined {
  if (name === "" || /[:\s\0]/.test(name))
    return new TmuxInvalidCommandError(
      name,
      "subscription name must be non-empty with no ':', whitespace or NUL",
    );
}

// [LAW:single-enforcer] tmux splits the unquoted argument at the first
// two colons, so the target cannot contain a colon and the format can.
// Quoting carries a newline in either field. A NUL ends the command line.
export function invalidSubscription(
  name: string,
  what: string,
  format: string,
): TmuxInvalidCommandError | undefined {
  const nameError = invalidSubscriptionName(name);
  if (nameError) return nameError;
  if (/[:\0]/.test(what))
    return new TmuxInvalidCommandError(
      what,
      "subscription what must hold no ':' or NUL",
    );
  if (format.includes("\0"))
    return new TmuxInvalidCommandError(
      format,
      "subscription format must hold no NUL",
    );
}

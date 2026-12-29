// tests/unit/_helpers/wire.ts
// What tmux writes back for a command line TmuxClient.execute() sent: one
// guard block per command tmux ran for it, then the block of the line's
// sentinel, which ends the line and names its number (SPEC.md §5.6).
//
// [LAW:one-source-of-truth] The sentinel's shape is the encoder's; a fake
// transport answers with these, or it asserts against a wire trace no real
// tmux produces. Guard numbers are opaque to the client.

import {
  parseSentinelWord,
  sentinelWord,
  unknownCommandReply,
} from "../../../src/protocol/encoder.js";
import { serializeMessage } from "../../../src/protocol/serializer.js";
import { CONTROL_FLAGS } from "../../../src/protocol/types.js";

/** One guard block, flags=1: it answers a line this client wrote. Its
 * timestamp is its number, so a test can tell which block numbered a reply. */
export function block(
  commandNumber: number,
  terminator: "end" | "error",
  output: readonly string[] = [],
): string {
  const guard = {
    timestamp: commandNumber,
    commandNumber,
    flags: CONTROL_FLAGS,
  } as const;
  return [
    serializeMessage({ type: "begin", ...guard }),
    ...output,
    serializeMessage({ type: terminator, ...guard }),
    "",
  ].join("\n");
}

function wireSentinel(sent: string) {
  const word = sent.split("\n").at(-2) ?? "";
  const sentinel = parseSentinelWord(word);
  if (sentinel === null) {
    throw new Error(`not a line execute() wrote: ${JSON.stringify(sent)}`);
  }
  return { word, ...sentinel };
}

/** The sentinel execute() appended to `sent`. */
export function sentinelOf(sent: string): string {
  return wireSentinel(sent).word;
}

/** The number execute() gave the line it wrote as `sent`. */
export function lineNumberOf(sent: string): number {
  return wireSentinel(sent).lineNumber;
}

/** The parse error that ends `sent`, optionally carrying a wrong number. */
export function sentinelBlock(
  commandNumber: number,
  sent: string,
  lineNumber?: number,
): string {
  const sentinel = wireSentinel(sent);
  const word =
    lineNumber === undefined
      ? sentinel.word
      : sentinelWord(sentinel.identity, lineNumber);
  return block(commandNumber, "error", [unknownCommandReply(word)]);
}

/** tmux's reply to `sent`, a one-command line that ended with `terminator`:
 * block `commandNumber`, then its sentinel's, numbered next as tmux does. */
export function replyTo(
  sent: string,
  output: readonly string[] = [],
  terminator: "end" | "error" = "end",
  commandNumber = 1,
): string {
  return (
    block(commandNumber, terminator, output) +
    sentinelBlock(commandNumber + 1, sent)
  );
}

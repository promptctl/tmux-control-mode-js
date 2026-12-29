// Readers for library-owned structural reply lines. Raw replies stay intact
// for callers that need their bytes.
import { successfulReply, TmuxReplyFormatError } from "./errors.js";
import { stripTransportCR } from "./protocol/record.js";
import type { CommandResponse } from "./protocol/types.js";

/** Read one structural reply line. Undefined from `parseLine` marks a bad reply. */
export function readSingleReply<T>(
  command: string,
  reply: CommandResponse,
  parseLine: (line: string) => T | undefined,
): T {
  const { output } = successfulReply(reply);
  const result =
    output.length === 1 ? parseLine(stripTransportCR(output[0])) : undefined;
  if (result === undefined) throw new TmuxReplyFormatError(command, output);
  return result;
}

/** Read a list of structural lines from a successful command. */
export function readListReply<T>(
  command: string,
  reply: CommandResponse,
  parseLine: (line: string) => T | undefined,
): T[] {
  return parseListReply(command, successfulReply(reply).output, parseLine);
}

// [LAW:no-silent-failure] Skipping one unreadable line would make the reply
// indistinguishable from a valid list with one fewer item.
export function parseListReply<T>(
  command: string,
  output: readonly string[],
  parseLine: (line: string) => T | undefined,
): T[] {
  return output.map((line) => {
    const item = parseLine(stripTransportCR(line));
    if (item === undefined) throw new TmuxReplyFormatError(command, output);
    return item;
  });
}

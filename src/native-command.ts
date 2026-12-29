import type { Executor } from "./client.js";
import { successfulReply } from "./errors.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import {
  parseCommandLine,
  TmuxInvalidCommandError,
} from "./protocol/command-input.js";
import { requireUnicode, tmuxEscape } from "./protocol/encoder.js";

export type Words = readonly [command: string, ...args: string[]];

// [LAW:single-enforcer] One tmux parse, including for the bridge clients.
// Leave simple words like refresh-client and -A visible to flowReplies.
export function commandLine(command: string | Words): string {
  if (typeof command === "string") {
    requireUnicode("command", command);
    return command;
  }
  if (!Array.isArray(command) || !command[0])
    throw new TypeError("Expected a tmux command");
  return Array.from(command, (word: string) => {
    if (typeof word !== "string")
      throw new TypeError("Expected a string argument");
    requireUnicode("command argument", word);
    return /^[a-zA-Z-]+$/.test(word) ? word : tmuxEscape(word);
  }).join(" ");
}

// [LAW:effects-at-boundaries] Decode text after its framing has been read.
export async function executeLine(client: Executor, line: string) {
  const parsed = parseCommandLine(line);
  if (parsed instanceof TmuxInvalidCommandError) throw parsed;
  return successfulReply(await client.execute(parsed)).output;
}

export async function exec(
  client: Executor,
  command: string | Words,
): Promise<readonly string[]> {
  return (await executeLine(client, commandLine(command))).map(latin1ToText);
}

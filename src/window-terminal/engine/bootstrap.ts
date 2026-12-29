// src/window-terminal/engine/bootstrap.ts
//
// The tmux reads that put a window's facts together on arrival, and the
// grammar of the two subscriptions that keep them current. Command strings in,
// parsed values out; the engine executes.
//
// [LAW:one-source-of-truth] Each format string lives here once, beside the
//   parser of what it produces.
// [LAW:parse-dont-validate] A reply that does not parse throws
//   `TmuxReplyFormatError` carrying the command and the reply; nothing returns
//   a guessed or partial snapshot.

import type { CommandResponse, PaneRecord } from "../../protocol/types.js";
import { successfulReply } from "../../errors.js";
import { readUtf8Field } from "../../protocol/byte-codec.js";
import { escapeFreeTextField, readFreeText } from "../../protocol/free-text.js";
import { recordFields, recordFormat } from "../../protocol/record.js";
import { readListReply, readSingleReply } from "../../reply.js";
import { windowLayoutFields } from "../../protocol/index.js";
import { displayMessageFormat } from "../../protocol/encoder.js";
import {
  paneIdOf,
  parsePaneId,
  parseWindowId,
  windowNumber,
  type PaneId,
  type WindowId,
} from "../ids.js";
import type { PaneMeta, WindowFlags, WindowSnapshot } from "./window-model.js";

/** The windows of the session this control client is attached to. */
export const ATTACHED_WINDOWS_COMMAND = "list-windows -F '#{window_id}'";
/** Every window on the server. */
export const ALL_WINDOWS_COMMAND = "list-windows -a -F '#{window_id}'";

/**
 * Where the window stands for this connection. tmux reports a window's layout
 * only to clients attached to a session holding it (`%layout-change` is
 * session-filtered), so a window elsewhere on the server cannot be followed.
 */
export type Membership = "attached" | "window-unreachable" | "window-closed";

// ids.ts owns canonical terminal IDs and throws at its public boundary.
function readId<T>(parse: (raw: string) => T, raw: string): T | undefined {
  try {
    return parse(raw);
  } catch {
    return undefined;
  }
}

export function parseMembership(
  id: WindowId,
  attached: CommandResponse,
  all: CommandResponse,
): Membership {
  const readWindow = (line: string) => readId(parseWindowId, line);
  if (
    readListReply(ATTACHED_WINDOWS_COMMAND, attached, readWindow).includes(id)
  ) {
    // The full server listing is only needed when the target is elsewhere,
    // but an actual refusal still belongs to the outcome of bootstrap.
    successfulReply(all);
    return "attached";
  }
  return readListReply(ALL_WINDOWS_COMMAND, all, readWindow).includes(id)
    ? "window-unreachable"
    : "window-closed";
}

/** `window_bell_flag`, `window_activity_flag`, `window_silence_flag`, each 0 or 1. */
export const FLAGS_FORMAT =
  "#{window_bell_flag}#{window_activity_flag}#{window_silence_flag}";

export function parseFlags(value: string): WindowFlags | null {
  const m = /^([01])([01])([01])$/.exec(value);
  return m === null
    ? null
    : { bell: m[1] === "1", activity: m[2] === "1", silence: m[3] === "1" };
}

// A process names itself (Linux reads its argv[0]), so its name can hold any
// byte. It travels whole, through the free-text escape, and the view prints
// its control bytes as `?`, as ps(1) does, in both places a command reaches it.
// eslint-disable-next-line no-control-regex -- the control bytes are what it matches
const controlBytes = /[\x01-\x1f\x7f]/g;
const printableCommand = (name: string): string =>
  name.replace(controlBytes, "?");

/**
 * A pane's title, then its current command, empty for a dead pane as in the
 * snapshot. tmux refuses a title holding a control character, so only the
 * command needs the escape.
 */
export const PANE_META_FORMAT = recordFormat([
  "#{pane_title}",
  `#{?pane_dead,,${escapeFreeTextField("#{pane_current_command}")}}`,
]);

export function parsePaneMeta(value: string): PaneMeta | null {
  const fields = recordFields(value, 2);
  if (!fields) return null;
  const title = readUtf8Field(fields[0]);
  const command = readFreeText(fields[1]);
  return title === undefined || command === undefined
    ? null
    : { title, command: printableCommand(command) };
}

const SNAPSHOT_FIELDS = [
  "#{window_layout}",
  "#{window_visible_layout}",
  "#{window_raw_flags}",
  "#{window_name}",
  "#{pane_id}",
  FLAGS_FORMAT,
];

export function snapshotCommand(id: WindowId): string {
  return displayMessageFormat(recordFormat(SNAPSHOT_FIELDS), id);
}

function metaOf(p: PaneRecord): PaneMeta {
  return {
    title: p.title,
    command:
      p.process.state === "running"
        ? printableCommand(p.process.currentCommand)
        : "",
  };
}

/**
 * The window's snapshot from `snapshotCommand`'s reply and `listPanes()`'s
 * records. A window name cannot hold a tab (tmux refuses one), so the reply
 * is one record of the snapshot's fields.
 */
export function parseSnapshot(
  id: WindowId,
  reply: CommandResponse,
  panes: readonly PaneRecord[],
): WindowSnapshot {
  const snapshot = readSingleReply(snapshotCommand(id), reply, (line) => {
    const fields = recordFields(line, SNAPSHOT_FIELDS.length);
    if (!fields) return undefined;
    const [layout, visible, rawFlags, rawName, pane, flagBits] = fields;
    const active = readId(parsePaneId, pane);
    const name = readUtf8Field(rawName);
    const flags = parseFlags(flagBits);
    if (active === undefined || name === undefined || flags === null)
      return undefined;
    return {
      name,
      active,
      flags,
      layout: windowLayoutFields(layout, visible, rawFlags),
    };
  });
  const n = windowNumber(id);
  const meta = new Map<PaneId, PaneMeta>(
    panes
      .filter((p) => p.windowId === n)
      .map((p) => [paneIdOf(p.paneId), metaOf(p)]),
  );
  return { id, ...snapshot, meta };
}

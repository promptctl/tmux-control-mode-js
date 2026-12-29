// src/mock/server.ts
// MockTmuxServer — a protocol-faithful, in-process tmux control-mode endpoint.
//
// It is the parser run backwards behind a transport: it speaks the exact wire
// the real `tmux -C` speaks (via serializeMessage), framing every command the
// client sends in its own `%begin … %end`/`%error` guard block and pushing
// scripted notifications — with NO tmux process, NO child_process, NO
// sockets. Drop it
// into `new TmuxClient(server)` and the whole library runs against a scripted
// scenario; that is both the library's own deterministic integration harness
// and the tutorial ("learn the protocol without installing tmux").
//
// [LAW:decomposition] Two parts, cut clean:
//   - MECHANISM (this class): command numbering, FIFO guard-block framing,
//     serialization, the TmuxTransport surface, delivery ordering. Protocol-
//     universal; knows nothing about any particular session.
//   - POLICY (the injected MockScenario): what a command replies with and what
//     topology greets the client. Per-scenario; knows nothing about framing.
// [LAW:effects-at-boundaries] Pure: no Node deps (TmuxTransport is a type-only
//   import, erased at runtime), no clock unless one is injected. The same build
//   runs in Node tests and the browser tutorial.

import {
  createTransportGate,
  type TmuxTransport,
  type SendResult,
  type TransportClose,
} from "../protocol/transport.js";
import { CONTROL_FLAGS, type TmuxMessage } from "../protocol/types.js";
import { serializeMessage } from "../protocol/serializer.js";
import { unknownCommandReply } from "../protocol/encoder.js";

// ---------------------------------------------------------------------------
// Scenario — the policy seam
// ---------------------------------------------------------------------------

/**
 * The reply a sent command produces, as a discriminated union so the two
 * outcomes (success → `%end`, failure → `%error`) are distinct by construction
 * rather than a boolean a callsite must remember to read.
 * [LAW:types-are-the-program]
 */
export type CommandReply =
  | { readonly kind: "ok"; readonly output?: readonly string[] }
  | { readonly kind: "error"; readonly output?: readonly string[] };

/**
 * A scripted scenario: pure policy the server consults. It never frames,
 * numbers, or serializes — that is the server's job.
 */
export interface MockScenario {
  /**
   * Notifications delivered to the client the moment {@link MockTmuxServer.start}
   * is called — the initial topology a freshly-attached control client would
   * see. Optional; omit for a server that only reacts to commands.
   */
  readonly greeting?: readonly TmuxMessage[];

  /**
   * Reactive reply for one command: one of a line's commands, split where
   * tmux splits them (see {@link MockTmuxServer.sentCommands}). Return
   * `undefined` to accept the default: `{ kind: "ok" }` with no output — which
   * is exactly how real tmux answers the majority of commands. MUST be pure:
   * return the reply as data; do not call {@link MockTmuxServer.emit} from here
   * (that would be an effect mid-decision and could interleave a notification
   * into a guard block). [LAW:effects-at-boundaries]
   */
  respond?(command: string): CommandReply | undefined;
}

/**
 * Construction options. The clock is the one world-effect the server needs (the
 * `%begin`/`%end` timestamp); injecting it keeps the core deterministic — tests
 * get a fixed value, the tutorial passes a real wall clock.
 * [LAW:no-ambient-temporal-coupling]
 */
export interface MockServerOptions {
  /** Seconds-since-epoch source for guard timestamps. Default: `() => 0`. */
  readonly now?: () => number;
}

const DEFAULT_SCENARIO: MockScenario = {};

function messageLine(message: TmuxMessage): string {
  return serializeMessage(message) + "\n";
}

// tmux's answer to a line whose braces do not balance (tmux 3.8a).
const SYNTAX_ERROR: CommandReply = {
  kind: "error",
  output: ["parse error: syntax error"],
};

/**
 * The commands of one line, split where tmux's lexer splits them
 * (cmd-parse.y): at each `;` outside quotes, a `{ … }` block and a backslash
 * escape, up to a comment. Undefined when the line's braces do not balance,
 * which tmux refuses whole. An unclosed quote runs to the end of the line, as
 * in tmux.
 */
// [LAW:one-source-of-truth] tmux's lexer: `;` and `}` end a token outside
//   quotes, `{` opens a block and `#` a comment only where a token starts,
//   and `\` escapes the next character outside single quotes.
function commandsOf(line: string): string[] | undefined {
  const commands: string[] = [];
  let start = 0;
  let end = line.length;
  let depth = 0;
  let quote: "'" | '"' | undefined;
  let tokenStarts = true;
  for (let at = 0; at < end; at += 1) {
    const ch = line[at];
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"') at += 1;
      continue;
    }
    switch (ch) {
      case "\\":
        at += 1;
        tokenStarts = false;
        break;
      case "'":
      case '"':
        quote = ch;
        tokenStarts = false;
        break;
      case "{":
        if (tokenStarts) depth += 1;
        break;
      case "#":
        if (tokenStarts) end = at;
        tokenStarts = false;
        break;
      case "}":
        if (depth === 0) return undefined;
        depth -= 1;
        tokenStarts = true;
        break;
      case ";":
        if (depth === 0) {
          commands.push(line.slice(start, at));
          start = at + 1;
        }
        tokenStarts = true;
        break;
      case " ":
      case "\t":
        tokenStarts = true;
        break;
      default:
        tokenStarts = false;
    }
  }
  if (depth !== 0) return undefined;
  commands.push(line.slice(start, end));
  // tmux skips an empty command: `a ;` runs `a` alone.
  return commands.map((command) => command.trim()).filter((c) => c !== "");
}

// ---------------------------------------------------------------------------
// MockTmuxServer
// ---------------------------------------------------------------------------

export class MockTmuxServer implements TmuxTransport {
  private readonly scenario: MockScenario;
  private readonly now: () => number;

  private readonly gate = createTransportGate();

  // [LAW:single-enforcer] Command numbering lives here only — one monotonic
  // counter, incremented per block, shared by a block's begin and end/error
  // guards. The client correlates by FIFO order, not by this value (SPEC §4);
  // the number is opaque-but-faithful.
  private commandNumber = 0;

  private started = false;

  // The commands the client has sent, in order — for assertions.
  private readonly commandLog: string[] = [];

  constructor(
    scenario: MockScenario = DEFAULT_SCENARIO,
    options?: MockServerOptions,
  ) {
    this.scenario = scenario;
    this.now = options?.now ?? (() => 0);
  }

  // -------------------------------------------------------------------------
  // TmuxTransport surface
  // -------------------------------------------------------------------------

  send(command: string): SendResult {
    const bytes = this.gate.prepare(command);
    if (typeof bytes !== "string") return bytes;
    if (bytes === "\n") {
      this.close();
    } else {
      const newline = bytes.indexOf("\n");
      const replies = this.lineReplies(bytes.slice(0, newline));
      const sentinel = bytes.slice(newline + 1, -1);
      if (sentinel !== "")
        replies.push({
          kind: "error",
          output: [unknownCommandReply(sentinel)],
        });
      // Queue each reply and its sentinel together so a listener can send
      // again without interleaving a new reply into this packet.
      this.gate.data(replies.flatMap((reply) => this.replyBlock(reply)));
    }
    return { ok: true };
  }

  onData(callback: (chunk: string) => void): void {
    this.gate.onData(callback);
  }

  onClose(callback: (end: TransportClose) => void): void {
    this.gate.onClose(callback);
  }

  close(): void {
    this.gate.finish({ kind: "closed" });
  }

  // -------------------------------------------------------------------------
  // Scripting surface — what tests and the tutorial drive
  // -------------------------------------------------------------------------

  /**
   * Begin the session: deliver the scenario's greeting topology. Idempotent —
   * the greeting is delivered at most once, so a double call (or a re-attach)
   * does not double-seed.
   *
   * [LAW:one-source-of-truth] Real tmux answers the command it was started
   * with in one %begin/%end guard pair, flags 0, before any client-issued
   * command's response or any notification (SPEC.md §5) — TmuxClient leaves
   * "connecting" when that block closes. Emitting it here, ahead of the
   * scenario's own greeting notifications, keeps this mock protocol-faithful:
   * without it, a client attached to this server would stay "connecting".
   */
  start(): void {
    if (this.gate.closed || this.started) return;
    this.started = true;
    const number = ++this.commandNumber;
    const timestamp = this.now();
    this.gate.data([
      messageLine({
        type: "begin",
        timestamp,
        commandNumber: number,
        flags: 0,
      }),
      messageLine({ type: "end", timestamp, commandNumber: number, flags: 0 }),
      ...(this.scenario.greeting ?? []).map(messageLine),
    ]);
  }

  /**
   * Push one server-to-client notification, serialized to its exact wire line.
   * Whole-block atomicity (send() enqueues an entire guard block in one call)
   * guarantees this never lands inside a `%begin`/`%end` pair — Block Purity
   * (SPEC_MANIFEST §4.1) holds by construction. [LAW:single-enforcer]
   */
  emit(msg: TmuxMessage): void {
    if (!this.gate.closed) this.gate.data(messageLine(msg));
  }

  /** Convenience for the 90% case: push a `%output` chunk for one pane. */
  emitOutput(paneId: number, data: Uint8Array): void {
    this.emit({ type: "output", paneId, data });
  }

  /**
   * The commands the client has sent, in order: each line but the sentinel
   * lines that end them (SPEC §5.6), split into its commands where tmux
   * splits it — `a ; b` is `a`, then `b` — whether or not tmux would run
   * them. A line tmux cannot parse holds none.
   */
  get sentCommands(): readonly string[] {
    return this.commandLog;
  }

  // -------------------------------------------------------------------------
  // Internal — command framing (the mechanism)
  // -------------------------------------------------------------------------

  private lineReplies(line: string): CommandReply[] {
    const commands = commandsOf(line);
    if (commands === undefined) return [SYNTAX_ERROR];
    this.commandLog.push(...commands);
    const replies: CommandReply[] = [];
    for (const command of commands) {
      const reply = this.commandReply(command);
      replies.push(reply);
      if (reply.kind === "error") break;
    }
    return replies;
  }

  private replyBlock(reply: CommandReply): string[] {
    const number = ++this.commandNumber;
    const timestamp = this.now();

    // [LAW:one-source-of-truth] Guards use the same serializer as notifications.
    const guard = {
      timestamp,
      commandNumber: number,
      flags: CONTROL_FLAGS,
    } as const;
    return [
      messageLine({ type: "begin", ...guard }),
      ...(reply.output ?? []).map((line) => line + "\n"),
      messageLine({ type: reply.kind === "error" ? "error" : "end", ...guard }),
    ];
  }

  private commandReply(command: string): CommandReply {
    // [LAW:no-defensive-null-guards] exception: MockScenario is a public
    // policy seam consumers implement — a trust boundary, same reasoning as
    // TmuxTransport.send()'s own contract-violation guards. A respond() that
    // throws (violating its documented MUST-be-pure contract) must not make
    // this method throw: send() promises SendResult, never a throw.
    try {
      return this.scenario.respond?.(command) ?? { kind: "ok" as const };
    } catch (err) {
      return {
        kind: "error",
        output: [err instanceof Error ? err.message : String(err)],
      };
    }
  }
}

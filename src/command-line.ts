// src/command-line.ts
// A command line TmuxClient wrote, as it takes tmux's answer: execute()'s
// whole at its sentinel, request()'s request by request, where tmux wrote
// each.
//
// [LAW:one-type-per-behavior] The two ways a line is answered are two types
//   behind one interface; the client's correlation state holds either.

import type { DeliveryQueue } from "./delivery-queue.js";
import {
  TransportClosedError,
  type TransportThrewError,
  TmuxCommandError,
  type TmuxInvalidCommandError,
  TmuxUnansweredError,
  type TmuxProtocolError,
  type TransportSendError,
  ambiguousGuardBoundary,
} from "./errors.js";
import { flowReplies, type CommandSequence } from "./protocol/encoder.js";
import type { ReplyBlock } from "./protocol/parser.js";
import { stripTransportCR } from "./protocol/record.js";
import { serializeMessage } from "./protocol/serializer.js";
import {
  CONTROL_FLAGS,
  type BeginMessage,
  type CommandResponse,
} from "./protocol/types.js";

/** tmux's reply to each command of `C`, in order. */
export type Replies<C extends CommandSequence = CommandSequence> = {
  readonly [K in keyof C]: CommandResponse;
};

/** How a command's reply block closed: `%end`, `%error`, or a terminator
 *  the parser could not read. */
export type BlockReply = CommandResponse | TmuxCommandError | TmuxProtocolError;

/** Why a line was never sent, or was cut off. */
export type LineRefusal =
  | TmuxInvalidCommandError
  | TransportSendError
  | TransportThrewError
  | TransportClosedError;

/** What became of one request of a line. */
// [LAW:types-are-the-program] Each outcome says only what tmux's output, or
//   the connection, showed of the request.
export type RequestOutcome<C extends CommandSequence = CommandSequence> =
  /** tmux ran every command, and replied to each. */
  | { readonly kind: "answered"; readonly replies: Replies<C> }
  /**
   * tmux answered with an error that may be this request's: one of its
   * commands failed, or the line's first block was an error, which is also
   * how tmux answers a line it cannot parse, running none of it. Or tmux
   * ended the line before replying to each of this request's commands.
   */
  | {
      readonly kind: "failed";
      readonly error:
        | TmuxCommandError
        | TmuxProtocolError
        | TmuxUnansweredError;
    }
  /**
   * A command of an earlier request failed after the line ran, and tmux runs
   * nothing after a failure: none of this request's commands ran.
   */
  | {
      readonly kind: "not-run";
      readonly failure: TmuxCommandError;
    }
  /** The line was never sent. */
  | {
      readonly kind: "unsent";
      readonly error: Exclude<LineRefusal, TransportClosedError>;
    }
  /** The connection ended before tmux answered. */
  | { readonly kind: "cut-off"; readonly error: TransportClosedError };

/** Commands sent in one line, and what hears what became of them. */
export interface TmuxRequest<C extends CommandSequence = CommandSequence> {
  readonly commands: C;
  settle(outcome: RequestOutcome<C>): void;
}

/** The requests of one line, at least one. */
export type LineRequests = readonly [TmuxRequest, ...TmuxRequest[]];

/** A line written, from when it is numbered until it is answered or refused. */
export interface WrittenLine {
  readonly flow: ReturnType<typeof flowReplies>;
  /** The number its sentinel carries. */
  readonly lineNumber: number;
  readonly sentinelIdentity: string;
  /** One of its command blocks closed: false when it holds no command left,
   *  so no caller sent the command the block answers. */
  take(reply: BlockReply): boolean;
  /** Its sentinel's block closed: tmux wrote all it will for the line. */
  end(sentinel: BeginMessage): void;
  /** tmux wrote something that is not this line's: deliver what is due. */
  deliverDue(): void;
  /** It will never be answered: settle what is not, saying why. */
  refuse(refusal: LineRefusal): void;
}

/** execute()'s line, whose commands the client never counts: its caller
 *  hears every command's output, or the first failure, once the sentinel
 *  says tmux ran all it would. */
export class OpaqueLine implements WrittenLine {
  private readonly responses: CommandResponse[] = [];
  private precedingReply: CommandResponse | undefined;
  // tmux runs nothing after the first command that fails, so it is the
  // line's outcome.
  private failure: TmuxCommandError | TmuxProtocolError | null = null;

  constructor(
    readonly lineNumber: number,
    readonly sentinelIdentity: string,
    private readonly resolve: (response: CommandResponse) => void,
    private readonly reject: (error: unknown) => void,
    readonly flow: ReturnType<typeof flowReplies>,
  ) {}

  take(reply: BlockReply): boolean {
    if (reply instanceof Error) this.failure ??= reply;
    else {
      this.responses.push(reply);
      this.precedingReply = reply;
    }
    return true;
  }

  // [LAW:no-silent-failure] If the next block's body repeats both guards in
  // order, either occurrence can bound the same pair of replies. An opaque
  // answer cannot claim that the first split preserves all of its output.
  checkNextBlock(block: ReplyBlock): TmuxProtocolError | undefined {
    const previous = this.precedingReply;
    this.precedingReply = undefined;
    if (
      previous === undefined ||
      block.output.length < 2 ||
      block.terminator.type === "protocol-error"
    )
      return;

    const end = serializeMessage({
      ...previous,
      type: "end",
      flags: CONTROL_FLAGS,
    });
    const begin = serializeMessage(block.begin);
    const repeatedEnd = block.output.find((row, index) => {
      const next = block.output[index + 1];
      return (
        stripTransportCR(row) === end &&
        next !== undefined &&
        stripTransportCR(next) === begin
      );
    });
    if (repeatedEnd === undefined) return;

    const error = ambiguousGuardBoundary(previous.commandNumber, repeatedEnd, [
      ...previous.output,
      ...block.output,
    ]);
    this.failure ??= error;
    return error;
  }

  // Every command's output, numbered by its first block — by the sentinel's
  // when tmux ran no command for the line.
  end(sentinel: BeginMessage): void {
    if (this.failure !== null) {
      this.reject(this.failure);
      return;
    }
    const first = this.responses[0] ?? sentinel;
    this.resolve({
      commandNumber: first.commandNumber,
      timestamp: first.timestamp,
      output: this.responses.flatMap((response) => response.output),
      success: true,
    });
  }

  deliverDue(): void {
    // Nothing is due before the sentinel: the caller hears the line whole.
  }

  // A failure tmux already wrote explains the line better than its end.
  refuse(refusal: LineRefusal): void {
    // [LAW:no-silent-failure] A complete block proves its effect even
    // when the transport drops before the separate sentinel arrives.
    if (this.failure) this.reject(this.failure);
    else if (refusal instanceof TransportClosedError && this.responses.length)
      this.reject(new TransportClosedError(refusal.reason, this.responses));
    else this.reject(refusal);
  }
}

// An outcome, for delivery to its request.
interface Answer {
  readonly request: TmuxRequest;
  readonly outcome: RequestOutcome;
}

const deliverAnswer = ({ request, outcome }: Answer): void =>
  request.settle(outcome);

/**
 * request()'s line. A request's answer is due at the block of its last
 * command, or of the one that failed. What is due is delivered at the
 * line's last block, or before anything else tmux writes: so a line tmux
 * runs in one pass is answered at one place, however its blocks were
 * chunked, and one a command made wait is answered where tmux wrote each.
 */
// [LAW:one-source-of-truth] tmux's output order alone places an answer: no
//   message waits for one, and none is delivered ahead of what tmux wrote
//   before it.
export class CountedLine implements WrittenLine {
  readonly flow: ReturnType<typeof flowReplies>;
  private blocks = 0;
  // The request the next block answers, and its replies so far.
  private next = 0;
  private replies: (CommandResponse | TmuxProtocolError)[] = [];
  private readonly due: Answer[] = [];

  constructor(
    readonly lineNumber: number,
    readonly sentinelIdentity: string,
    private readonly requests: readonly TmuxRequest[],
    private readonly delivery: DeliveryQueue,
  ) {
    // [LAW:one-source-of-truth] A counted line already knows command
    // boundaries, including flow control after a non-refresh command.
    this.flow = requests
      .flatMap((r) => r.commands.map((c) => flowReplies(c)?.next().value))
      .values();
  }

  take(reply: BlockReply): boolean {
    if (this.next === this.requests.length) return false;
    const request = this.requests[this.next];
    const first = this.blocks === 0;
    this.blocks += 1;
    if (reply instanceof TmuxCommandError) {
      // An error in the first block may be any request's, as tmux's parse
      // error; after it, tmux's run stopped at this request.
      const owner = this.next;
      this.settleRest((at) =>
        first || at === owner
          ? { kind: "failed", error: reply }
          : { kind: "not-run", failure: reply },
      );
    } else {
      this.replies.push(reply);
      if (this.replies.length === request.commands.length) {
        // [LAW:no-silent-failure] A malformed terminator costs its own
        // request a reply. Only a command error says tmux stopped the line.
        const error = this.replies.find((block) => block instanceof Error);
        const outcome: RequestOutcome = error
          ? { kind: "failed", error }
          : { kind: "answered", replies: this.replies as unknown as Replies };
        this.due.push({ request, outcome });
        this.replies = [];
        this.next += 1;
      }
    }
    if (this.next === this.requests.length) this.deliverDue();
    return true;
  }

  // A request still holding a command without a reply fails, and only it:
  // the sentinel bounds what tmux wrote for this line.
  end(): void {
    if (this.next < this.requests.length) {
      const commands = this.requests.reduce(
        (count, request) => count + request.commands.length,
        0,
      );
      const error = new TmuxUnansweredError(
        this.lineNumber,
        this.blocks,
        commands,
      );
      this.settleRest(() => ({ kind: "failed", error }));
    }
    this.deliverDue();
  }

  deliverDue(): void {
    for (const answer of this.due.splice(0)) {
      this.delivery.post(deliverAnswer, answer);
    }
  }

  // What tmux answered stands; the rest hears the refusal.
  refuse(refusal: LineRefusal): void {
    this.settleRest(() =>
      refusal instanceof TransportClosedError
        ? { kind: "cut-off", error: refusal }
        : { kind: "unsent", error: refusal },
    );
    this.deliverDue();
  }

  // Each request not yet settled, from the next on, takes its outcome.
  private settleRest(outcome: (at: number) => RequestOutcome): void {
    for (let at = this.next; at < this.requests.length; at += 1) {
      this.due.push({ request: this.requests[at], outcome: outcome(at) });
    }
    this.next = this.requests.length;
    this.replies = [];
  }
}

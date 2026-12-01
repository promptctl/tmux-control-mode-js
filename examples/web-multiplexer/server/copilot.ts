// examples/web-multiplexer/server/copilot.ts
// The AI co-pilot relay: one copilot request in, one suggestion out.
//
// [LAW:decomposition] Transport-free: `suggest` takes the parsed request as a
//   value and returns the reply as a value, so the HTTP route and the Electron
//   IPC handler answer through the same code.
// [LAW:effects-at-boundaries] The LLM call is injected; `suggest` never
//   touches the network itself.

import {
  LLM_DEADLINE_MS,
  completionReply,
  type ChatMessage,
  type CopilotSuggestRequest,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.js";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";
import { describeError } from "../shared/describe-error.js";

/** One LLM completion. It stops when `signal` aborts. */
export type CompleteChat = (
  messages: readonly ChatMessage[],
  signal: AbortSignal,
) => Promise<string>;

/**
 * Answer one request. Never rejects: an LLM failure, the deadline included,
 * is an `{ ok: false }` reply.
 * [LAW:single-enforcer] The one place the LLM's deadline is kept and a failed
 * reply logged, for both carriers.
 */
export async function suggest(
  request: CopilotSuggestRequest,
  complete: CompleteChat,
  clock: Clock = SYSTEM_CLOCK,
): Promise<CopilotSuggestResponse> {
  // [LAW:one-source-of-truth] The deadline is one fact, the abort: it stops
  //   the call through its signal and ends the race below.
  const controller = new AbortController();
  const aborted = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true },
    ),
  );
  const cancelDeadline = clock.after(LLM_DEADLINE_MS, () =>
    controller.abort(
      new Error(`the LLM did not answer within ${LLM_DEADLINE_MS / 1000}s`),
    ),
  );
  let reply: CopilotSuggestResponse;
  try {
    reply = completionReply(
      await Promise.race([
        complete(request.messages, controller.signal),
        aborted,
      ]),
    );
  } catch (err) {
    reply = { ok: false, error: describeError(err) };
  } finally {
    cancelDeadline();
  }
  if (!reply.ok) console.warn(`[copilot] ${reply.error}`);
  return reply;
}

/**
 * Read a request body, holding at most `maxBytes + 1` of it: enough for the
 * parse to see that a body is over a `maxBytes` limit, without holding the
 * rest. Past that the rest is read and dropped rather than the socket
 * destroyed, because the 413 that reports it goes out on that same socket;
 * the server's `requestTimeout` bounds how long that takes. Rejects if the
 * body's stream fails.
 * [LAW:single-enforcer] It bounds memory and decides nothing: whether the
 * body is too large is `parseCopilotRequest`'s call.
 */
export async function readBoundedBody(
  body: AsyncIterable<Buffer>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let held = 0;
  for await (const chunk of body) {
    const room = maxBytes + 1 - held;
    if (room <= 0) continue;
    const kept = chunk.subarray(0, room);
    chunks.push(kept);
    held += kept.length;
  }
  return Buffer.concat(chunks);
}

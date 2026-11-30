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
  type ChatMessage,
  type CopilotRefusal,
  type CopilotSuggestRequest,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.js";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";

/** One LLM completion. It stops when `signal` aborts. */
export type CompleteChat = (
  messages: readonly ChatMessage[],
  signal: AbortSignal,
) => Promise<string>;

/**
 * Answer one request. Never rejects: an LLM failure, the deadline included,
 * is an `{ ok: false }` reply.
 * [LAW:single-enforcer] The one place the LLM's deadline is kept and its
 * failure logged, for both carriers.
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
  try {
    const content = await Promise.race([
      complete(request.messages, controller.signal),
      aborted,
    ]);
    return { ok: true, content };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn(`[copilot] ${error}`);
    return { ok: false, error };
  } finally {
    cancelDeadline();
  }
}

/** A request body as the HTTP route reads it: its text, or over the cap. */
export type CappedBody =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "refused";
      readonly refusal: Extract<CopilotRefusal, "too-large">;
    };

/**
 * Read a request body, holding at most `maxBytes` of it: the same cap
 * `parseCopilotRequest` keeps, met here before the body is held. Past it the
 * rest is read and dropped rather than the socket destroyed, because the 413
 * that reports it goes out on that same socket; the server's `requestTimeout`
 * bounds how long that takes. Rejects if the body's stream fails.
 */
export async function readCappedBody(
  body: AsyncIterable<Buffer>,
  maxBytes: number,
): Promise<CappedBody> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  }
  return size > maxBytes
    ? { kind: "refused", refusal: "too-large" }
    : { kind: "text", text: Buffer.concat(chunks).toString("utf8") };
}

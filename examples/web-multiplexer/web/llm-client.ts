// examples/web-multiplexer/web/llm-client.ts
// Renderer-side LLM transport — the seam between the co-pilot store and the
// bridge's `/copilot/suggest` endpoint. The store depends on the `LlmClient`
// INTERFACE, never the concrete HTTP class, so its tests inject a fake and run
// with no network. [LAW:effects-at-boundaries] [LAW:locality-or-seam]
//
// [LAW:no-silent-failure] `complete` never throws and never returns an empty
//   success: a network/proxy failure becomes `{ ok: false, error }`, the same
//   discriminated shape the bridge returns for an LLM-side failure. The store
//   renders the error; nothing is swallowed.

import {
  COPILOT_PATH,
  LLM_DEADLINE_MS,
  readCopilotResponse,
  type ChatMessage,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.ts";
import { describeError } from "../shared/describe-error.ts";
import type { DemoIpc } from "./demo-ipc.ts";

export interface LlmClient {
  /** Complete the chat messages, or report a represented error. Never throws. */
  complete(messages: readonly ChatMessage[]): Promise<CopilotSuggestResponse>;
}

/** How long the page waits for the bridge: past the relay's own LLM
 *  deadline, so a reply the relay sends in time is never cut off. */
const BRIDGE_DEADLINE_MS = LLM_DEADLINE_MS + 5_000;

/**
 * The production transport: POST the messages to the bridge, which holds the
 * endpoint + key and performs the actual LLM call. The bridge's typed reply
 * is read on any status; a transport failure (offline, proxy down, no reply
 * in time) and a body that is not JSON are each mapped to `{ ok: false }`
 * naming what happened.
 */
export class HttpLlmClient implements LlmClient {
  constructor(private readonly path: string = COPILOT_PATH) {}

  async complete(
    messages: readonly ChatMessage[],
  ): Promise<CopilotSuggestResponse> {
    try {
      const res = await fetch(this.path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages }),
        signal: AbortSignal.timeout(BRIDGE_DEADLINE_MS),
      });
      return readBridgeReply(res.status, await res.text());
    } catch (err) {
      // The deadline's abort lands here, during the request or its body.
      return { ok: false, error: describeError(err) };
    }
  }
}

/** How much of a body that is not JSON the error shows. */
const BODY_EXCERPT_CHARS = 200;

/**
 * The bridge's reply, from its body's text.
 * [LAW:parse-dont-validate] The text is parsed here, once; what it parses to
 * is read by `readCopilotResponse`, on both carriers.
 */
function readBridgeReply(status: number, text: string): CopilotSuggestResponse {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: `the bridge's HTTP ${status} reply is not JSON: ${JSON.stringify(text.slice(0, BODY_EXCERPT_CHARS))}`,
    };
  }
  return readCopilotResponse(body);
}

/**
 * The Electron transport: the main process holds the endpoint + key and runs
 * the same relay as the bridge. An IPC failure is mapped to `{ ok: false }`.
 */
export class IpcLlmClient implements LlmClient {
  constructor(private readonly ipc: DemoIpc) {}

  complete(messages: readonly ChatMessage[]): Promise<CopilotSuggestResponse> {
    return this.ipc.copilotSuggest(messages).catch((err: unknown) => ({
      ok: false,
      error: describeError(err),
    }));
  }
}

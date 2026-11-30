// examples/web-multiplexer/shared/copilot-frame.ts
// Pure wire contract for the AI co-pilot channel (HTTP POST `/copilot/suggest`).
//
// The co-pilot is the FIRST demo with an outbound effect to a third party (an
// LLM) rather than to tmux. The browser must not hold the LLM endpoint or key,
// so the network call lives in the Node bridge; this module is the request /
// response shape that crosses between them.
//
// The cut: the browser builds the chat `messages` (pure, in web/copilot-engine)
// and parses the reply (pure, same engine); the bridge does ONLY the network
// effect and returns the raw completion. So this frame carries chat messages one
// way and a completion (or a represented error) the other — it knows nothing of
// "suggestions". [LAW:effects-at-boundaries] [LAW:decomposition]
//
// [LAW:effects-at-boundaries] Pure: string/shape math only, zero IO, zero Node
//   deps. Imported by both the Node bridge (parse inbound, build response) and
//   the browser transport (build request, read response).
// [LAW:no-silent-failure] The response is a discriminated union — an `ok`
//   completion or an `error` string. The LLM being unreachable is a value the
//   UI renders, never a faked suggestion or a swallowed throw.
// [LAW:no-mode-explosion] One request shape (OpenAI-compatible chat messages),
//   not a per-provider matrix. Any OpenAI-compatible endpoint (Ollama, OpenAI,
//   LM Studio, vLLM) is reachable by configuring the bridge, not by adding a
//   variant here.

/** The HTTP path the browser POSTs a suggestion request to (proxied to the bridge). */
export const COPILOT_PATH = "/copilot/suggest";

/**
 * One chat message in the OpenAI-compatible `/v1/chat/completions` shape. The
 * browser's pure engine produces these; the bridge relays them to the LLM
 * verbatim. `assistant` is accepted for completeness though the co-pilot only
 * ever sends `system` + `user`.
 */
export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

/** Browser → bridge: the chat messages to complete. */
export interface CopilotSuggestRequest {
  readonly messages: readonly ChatMessage[];
}

/**
 * Bridge → browser: the raw model completion, or a represented error. The
 * browser parses `content` into suggestions with the same pure engine that
 * built the request. [LAW:no-silent-failure] failure is `{ ok: false }`, never
 * an empty `content` masquerading as a successful-but-empty reply.
 */
export type CopilotSuggestResponse =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly error: string };

/** How long the relay gives the LLM before it answers `{ ok: false }`. A local
 *  model's first token can take seconds; a hung endpoint must not hold the
 *  request open forever. */
export const LLM_DEADLINE_MS = 30_000;

/** The largest request the relay takes, in UTF-8 bytes. A copilot request is
 *  a short chat transcript; anything near this size is not one. */
export const COPILOT_MAX_REQUEST_BYTES = 64 * 1024;

/** Why the relay answered a request without asking the LLM. */
export type CopilotRefusal = "too-large" | "malformed";

/** A request body as the relay reads it: chat messages, or its refusal. */
export type ParsedCopilotRequest =
  | { readonly kind: "request"; readonly request: CopilotSuggestRequest }
  | { readonly kind: "refused"; readonly refusal: CopilotRefusal };

// [LAW:one-source-of-truth] Each refusal reads the same on every carrier.
const REFUSAL_TEXT: Record<CopilotRefusal, string> = {
  "too-large": "copilot request too large",
  malformed: "malformed copilot request",
};

/** The reply to a refused request. */
export function refusalResponse(
  refusal: CopilotRefusal,
): CopilotSuggestResponse {
  return { ok: false, error: REFUSAL_TEXT[refusal] };
}

/**
 * Parse an untrusted request body, as text, into chat messages or a refusal.
 * [LAW:single-enforcer] the relay's ONE trust boundary for copilot input, on
 * either carrier — a non-conforming body is refused here, never read past.
 */
export function parseCopilotRequest(text: string): ParsedCopilotRequest {
  if (new TextEncoder().encode(text).length > COPILOT_MAX_REQUEST_BYTES) {
    return { kind: "refused", refusal: "too-large" };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return MALFORMED;
  }
  if (typeof body !== "object" || body === null) return MALFORMED;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return MALFORMED;
  const validated: ChatMessage[] = [];
  for (const m of messages) {
    if (typeof m !== "object" || m === null) return MALFORMED;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      return MALFORMED;
    }
    if (typeof content !== "string") return MALFORMED;
    validated.push({ role, content });
  }
  return { kind: "request", request: { messages: validated } };
}

const MALFORMED: ParsedCopilotRequest = {
  kind: "refused",
  refusal: "malformed",
};

/**
 * Parse the relay's reply, as the page receives it over either carrier.
 * [LAW:parse-dont-validate] An `ok` reply with no completion is not a
 * suggestion, so it reads as the failure it is.
 */
export function readCopilotResponse(body: unknown): CopilotSuggestResponse {
  if (typeof body !== "object" || body === null) return MALFORMED_REPLY;
  const rec = body as Record<string, unknown>;
  if (
    rec.ok === true &&
    typeof rec.content === "string" &&
    rec.content !== ""
  ) {
    return { ok: true, content: rec.content };
  }
  if (rec.ok === false && typeof rec.error === "string") {
    return { ok: false, error: rec.error };
  }
  return MALFORMED_REPLY;
}

const MALFORMED_REPLY: CopilotSuggestResponse = {
  ok: false,
  error: "malformed copilot reply",
};

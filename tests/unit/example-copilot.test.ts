// tests/unit/example-copilot.test.ts
//
// The co-pilot relay: one parse turns a request's text into chat messages or
// a typed refusal on both carriers, the relay gives the LLM a deadline it
// keeps itself, and the page reads an `ok` reply only when it holds a
// completion.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COPILOT_MAX_REQUEST_BYTES,
  LLM_DEADLINE_MS,
  parseCopilotRequest,
  readCopilotResponse,
  refusalResponse,
} from "../../examples/web-multiplexer/shared/copilot-frame.js";
import {
  suggest,
  type CompleteChat,
} from "../../examples/web-multiplexer/server/copilot.js";
import { ManualClock } from "../helpers/manual-clock.js";

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe("parseCopilotRequest", () => {
  it("reads chat messages", () => {
    expect(parseCopilotRequest(JSON.stringify(REQUEST))).toEqual({
      kind: "request",
      request: REQUEST,
    });
  });

  it.each([
    ["text that is not JSON", "{not json"],
    ["a body with no messages", "{}"],
    ["an empty transcript", '{"messages":[]}'],
    [
      "a role the endpoint does not take",
      '{"messages":[{"role":"tool","content":"x"}]}',
    ],
    ["a message with no text", '{"messages":[{"role":"user"}]}'],
  ])("refuses %s as malformed", (_what, text) => {
    expect(parseCopilotRequest(text)).toEqual({
      kind: "refused",
      refusal: "malformed",
    });
  });

  it("refuses a request over the cap in UTF-8 bytes, not characters", () => {
    // Fits as characters, not as bytes: each "é" is two.
    const content = "é".repeat(COPILOT_MAX_REQUEST_BYTES / 2);
    const text = JSON.stringify({ messages: [{ role: "user", content }] });
    expect(text.length).toBeLessThan(COPILOT_MAX_REQUEST_BYTES + 100);
    expect(parseCopilotRequest(text)).toEqual({
      kind: "refused",
      refusal: "too-large",
    });
  });
});

describe("readCopilotResponse", () => {
  it("reads a completion and a failure", () => {
    expect(readCopilotResponse({ ok: true, content: "ls" })).toEqual({
      ok: true,
      content: "ls",
    });
    expect(readCopilotResponse(refusalResponse("too-large"))).toEqual(
      refusalResponse("too-large"),
    );
  });

  it.each([
    ["an ok reply with no completion", { ok: true, content: "" }],
    ["a body of another shape", { content: "ls" }],
    ["no body", null],
  ])("reads %s as a failure", (_what, body) => {
    expect(readCopilotResponse(body)).toEqual({
      ok: false,
      error: "malformed copilot reply",
    });
  });
});

describe("suggest", () => {
  it("relays the LLM's completion", async () => {
    await expect(
      suggest(REQUEST, () => Promise.resolve("ls -la"), new ManualClock()),
    ).resolves.toEqual({ ok: true, content: "ls -la" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers an LLM failure as a failure, logged once", async () => {
    await expect(
      suggest(
        REQUEST,
        () => Promise.reject(new Error("LLM endpoint returned HTTP 500")),
        new ManualClock(),
      ),
    ).resolves.toEqual({ ok: false, error: "LLM endpoint returned HTTP 500" });
    expect(warn.mock.calls).toEqual([
      ["[copilot] LLM endpoint returned HTTP 500"],
    ]);
  });

  it("gives up on an LLM that never answers at its deadline, and aborts the call", async () => {
    const clock = new ManualClock();
    let signal: AbortSignal | undefined;
    const never: CompleteChat = (_messages, s) => {
      signal = s;
      return new Promise(() => undefined);
    };
    let settled = false;
    const reply = suggest(REQUEST, never, clock).finally(() => {
      settled = true;
    });

    clock.advance(LLM_DEADLINE_MS - 1);
    await Promise.resolve();
    expect([settled, signal?.aborted]).toEqual([false, false]);

    clock.advance(1);
    await expect(reply).resolves.toEqual({
      ok: false,
      error: `the LLM did not answer within ${LLM_DEADLINE_MS / 1000}s`,
    });
    expect(signal?.aborted).toBe(true);
  });

  it("keeps no deadline once the LLM has answered", async () => {
    const clock = new ManualClock();
    await suggest(REQUEST, () => Promise.resolve("ls"), clock);
    expect(clock.pending).toBe(0);
  });
});

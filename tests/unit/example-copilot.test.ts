// tests/unit/example-copilot.test.ts
//
// The co-pilot relay: one parse turns a request's bytes into chat messages or
// a refusal saying why, on both carriers; the HTTP body is read bounded and
// judged by that parse; the relay gives the LLM a deadline it keeps itself;
// and an empty completion is a failure wherever a reply is built or read.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COPILOT_MAX_REQUEST_BYTES,
  LLM_DEADLINE_MS,
  parseCopilotRequest,
  readCopilotResponse,
  refusalResponse,
} from "../../examples/web-multiplexer/shared/copilot-frame.js";
import {
  readBoundedBody,
  suggest,
  type CompleteChat,
} from "../../examples/web-multiplexer/server/copilot.js";
import { ManualClock } from "../../src/chaos/index.js";

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] };

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe("parseCopilotRequest", () => {
  it("reads chat messages from the request's bytes", () => {
    expect(parseCopilotRequest(bytes(JSON.stringify(REQUEST)))).toEqual({
      kind: "request",
      request: REQUEST,
    });
  });

  it.each([
    ["bytes that are not JSON", bytes("{not json"), /^the body is not JSON: /],
    [
      "bytes that are not UTF-8",
      Uint8Array.of(0x7b, 0xff, 0x7d),
      /^the body is not UTF-8$/,
    ],
    ["a body with no messages", bytes("{}"), /`messages`/],
    ["an empty transcript", bytes('{"messages":[]}'), /`messages`/],
    [
      "a role the endpoint does not take",
      bytes('{"messages":[{"role":"tool","content":"x"}]}'),
      /message 0 has no system, user or assistant role/,
    ],
    [
      "a message with no text",
      bytes('{"messages":[{"role":"user"}]}'),
      /message 0 has no text content/,
    ],
    ["a payload that is not bytes", 42, /got number/],
    ["the request as a string", JSON.stringify(REQUEST), /got string/],
  ])("refuses %s as malformed, saying why", (_what, body, why) => {
    const parsed = parseCopilotRequest(body);
    expect(parsed).toMatchObject({ kind: "refused", refusal: "malformed" });
    expect(parsed.kind === "refused" && parsed.detail).toMatch(why);
  });

  it("refuses a request over the limit in bytes, not characters", () => {
    // Fits as characters, not as bytes: each "é" is two.
    const content = "é".repeat(COPILOT_MAX_REQUEST_BYTES / 2);
    const text = JSON.stringify({ messages: [{ role: "user", content }] });
    expect(text.length).toBeLessThan(COPILOT_MAX_REQUEST_BYTES + 100);
    expect(parseCopilotRequest(bytes(text))).toMatchObject({
      kind: "refused",
      refusal: "too-large",
    });
  });

  it("takes a request exactly at the limit", () => {
    const shell = JSON.stringify({ messages: [{ role: "user", content: "" }] });
    const content = "x".repeat(COPILOT_MAX_REQUEST_BYTES - shell.length);
    const body = bytes(
      JSON.stringify({ messages: [{ role: "user", content }] }),
    );
    expect(body.length).toBe(COPILOT_MAX_REQUEST_BYTES);
    expect(parseCopilotRequest(body).kind).toBe("request");
  });
});

describe("readBoundedBody", () => {
  async function* chunks(...parts: string[]): AsyncGenerator<Buffer> {
    for (const part of parts) yield Buffer.from(part);
  }

  it("holds a body within the bound whole", async () => {
    expect(
      Buffer.from(await readBoundedBody(chunks("ab", "cd"), 4)).toString(),
    ).toBe("abcd");
  });

  it("holds one byte past the bound, so the parse sees the body is over it, and reads the rest", async () => {
    let drained = false;
    async function* body(): AsyncGenerator<Buffer> {
      yield Buffer.from("abc");
      yield Buffer.from("defgh");
      drained = true;
    }
    const held = await readBoundedBody(body(), 4);
    expect(Buffer.from(held).toString()).toBe("abcde");
    expect(drained).toBe(true);
  });
});

describe("readCopilotResponse", () => {
  it("reads a completion and a failure", () => {
    expect(readCopilotResponse({ ok: true, content: "ls" })).toEqual({
      ok: true,
      content: "ls",
    });
    const refused = refusalResponse({
      kind: "refused",
      refusal: "too-large",
      detail: "over the limit",
    });
    expect(readCopilotResponse(refused)).toEqual(refused);
  });

  it("reads an ok reply with no completion as the empty completion it is", () => {
    expect(readCopilotResponse({ ok: true, content: "" })).toEqual({
      ok: false,
      error: "the LLM returned an empty completion",
    });
  });

  it.each([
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

  it("answers an empty completion as a failure, logged once", async () => {
    await expect(
      suggest(REQUEST, () => Promise.resolve(""), new ManualClock()),
    ).resolves.toEqual({
      ok: false,
      error: "the LLM returned an empty completion",
    });
    expect(warn.mock.calls).toEqual([
      ["[copilot] the LLM returned an empty completion"],
    ]);
  });

  it("keeps no deadline once the LLM has answered", async () => {
    const clock = new ManualClock();
    await suggest(REQUEST, () => Promise.resolve("ls"), clock);
    expect(clock.pending).toBe(0);
  });
});

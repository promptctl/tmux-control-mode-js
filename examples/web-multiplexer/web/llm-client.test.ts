// examples/web-multiplexer/web/llm-client.test.ts
//
// HttpLlmClient over a stubbed `fetch`: every way the bridge's reply can fail
// reaches the co-pilot as what it is.

import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpLlmClient } from "./llm-client.ts";

function replyWith(reply: Promise<unknown>): void {
  vi.stubGlobal("fetch", () => reply);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HttpLlmClient", () => {
  it("reads the bridge's typed reply on any status", async () => {
    replyWith(
      Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: "no key" }), {
          status: 503,
        }),
      ),
    );

    await expect(new HttpLlmClient().complete([])).resolves.toEqual({
      ok: false,
      error: "no key",
    });
  });

  it("reports a body that is not JSON as that body", async () => {
    replyWith(
      Promise.resolve(new Response("<h1>Bad Gateway</h1>", { status: 502 })),
    );

    await expect(new HttpLlmClient().complete([])).resolves.toEqual({
      ok: false,
      error: `the bridge's HTTP 502 reply is not JSON: "<h1>Bad Gateway</h1>"`,
    });
  });

  it("reports an abort while the body is read as the abort", async () => {
    const aborted = new DOMException("signal timed out", "TimeoutError");
    replyWith(
      Promise.resolve({ status: 200, text: () => Promise.reject(aborted) }),
    );

    await expect(new HttpLlmClient().complete([])).resolves.toEqual({
      ok: false,
      error: "signal timed out",
    });
  });
});

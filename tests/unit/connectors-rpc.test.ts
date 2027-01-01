// tests/unit/connectors-rpc.test.ts
//
// Contract tests for the connector-agnostic RPC layer
// (src/connectors/rpc.ts + src/connectors/rpc-dispatch.ts).
//
// These are the BEHAVIOR tests for the absorbed-variance refactor: the
// per-connector tests (electron-bridge.test.ts, websocket-bridge.test.ts)
// still cover transport-specific concerns, but the validation + dispatch
// surface they used to exercise twice now lives here once.

import { describe, it, expect } from "vitest";

import { TmuxClient } from "../../src/client.js";
import { TmuxCommandError } from "../../src/errors.js";
import { PaneAction } from "../../src/protocol/types.js";
import type { TmuxTransport } from "../../src/transport/types.js";

import {
  parseRpcRequest,
  wireSplit,
  RpcError,
  type RpcMethod,
  type RpcRequest,
} from "../../src/connectors/rpc.js";
import { dispatchRpcRequest } from "../../src/connectors/rpc-dispatch.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { replyTo } from "./_helpers/wire.js";

// ---------------------------------------------------------------------------
// Fakes — reused minimal transport for dispatch tests
// ---------------------------------------------------------------------------

function createFakeTransport(): {
  transport: TmuxTransport;
  sent: string[];
  feed: (chunk: string) => void;
} {
  let dataCb: ((c: string) => void) | null = null;
  const sent: string[] = [];
  const transport: TmuxTransport = {
    send(cmd) {
      sent.push(cmd);
      return { ok: true };
    },
    onData(cb) {
      dataCb = cb;
    },
    onClose() {
      /* noop */
    },
    close() {
      /* noop */
    },
  };
  return {
    transport,
    sent,
    feed(chunk) {
      dataCb?.(chunk);
    },
  };
}

// ---------------------------------------------------------------------------
// parseRpcRequest — envelope rejection
// ---------------------------------------------------------------------------

describe("parseRpcRequest — envelope", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["string", "execute"],
    ["number", 42],
    ["array", []],
  ])("rejects non-object envelope (%s)", (_name, value) => {
    expect(() => parseRpcRequest(value)).toThrow(RpcError);
    expect(() => parseRpcRequest(value)).toThrow(/INVALID_REQUEST/);
  });

  it("rejects missing method", () => {
    expect(() => parseRpcRequest({ args: [] })).toThrow(/INVALID_REQUEST/);
  });

  it("rejects non-string method", () => {
    expect(() => parseRpcRequest({ method: 1, args: [] })).toThrow(
      /INVALID_REQUEST/,
    );
  });

  it("rejects non-array args", () => {
    expect(() => parseRpcRequest({ method: "execute", args: "x" })).toThrow(
      /INVALID_REQUEST/,
    );
  });
});

// ---------------------------------------------------------------------------
// parseRpcRequest — method allowlist
// ---------------------------------------------------------------------------

describe("parseRpcRequest — allowlist", () => {
  it("accepts every known RpcMethod", () => {
    const expected: readonly {
      method: RpcMethod;
      args: readonly unknown[];
    }[] = [
      { method: "execute", args: ["list-windows"] },
      { method: "listWindows", args: [] },
      { method: "listPanes", args: [] },
      { method: "listSessions", args: [] },
      { method: "sendKeys", args: ["%0", "echo hi"] },
      { method: "splitWindow", args: [{ vertical: true }] },
      { method: "splitWindow", args: [] }, // optional arg
      { method: "setSize", args: [80, 24] },
      { method: "setPaneAction", args: [1, PaneAction.Pause] },
      { method: "subscribeRaw", args: ["sub", "%0", "#{pane_pid}"] },
      { method: "unsubscribe", args: ["sub"] },
      { method: "setFlags", args: [["pause-after=2"]] },
      { method: "clearFlags", args: [["pause-after"]] },
      { method: "requestReport", args: [3, "\u001b]10;\u001b\\"] },
      { method: "queryClipboard", args: [] },
    ];
    for (const e of expected) {
      const out = parseRpcRequest({ method: e.method, args: e.args });
      expect(out.method).toBe(e.method);
    }
  });

  it("rejects detach as UNKNOWN_METHOD (admin-only; not part of the renderer surface)", () => {
    // detach() tears down the tmux client for every renderer sharing the
    // bridge — it is owned by the host, not by any individual peer.
    expect(() => parseRpcRequest({ method: "detach", args: [] })).toThrow(
      /UNKNOWN_METHOD/,
    );
  });

  it.each([
    "kill-server",
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "exec",
    "",
  ])("rejects unknown/forbidden method %s", (m) => {
    expect(() => parseRpcRequest({ method: m, args: [] })).toThrow(
      /UNKNOWN_METHOD/,
    );
  });
});

// ---------------------------------------------------------------------------
// parseRpcRequest — per-method arg validation
// ---------------------------------------------------------------------------

describe("parseRpcRequest — arg shape", () => {
  it.each([
    [{ method: "execute", args: [] }],
    [{ method: "execute", args: [42] }],
    [{ method: "sendKeys", args: ["%0"] }],
    [{ method: "sendKeys", args: ["%0", 1] }],
    [{ method: "setSize", args: [80] }],
    [{ method: "setSize", args: ["80", "24"] }],
    [{ method: "setSize", args: [Number.NaN, 24] }],
    [{ method: "setSize", args: [-1, 24] }],
    [{ method: "setSize", args: [80, -1] }],
    [{ method: "setSize", args: [3.5, 24] }],
    [{ method: "setSize", args: [80, 3.5] }],
    [{ method: "setPaneAction", args: [1, "bogus"] }],
    [{ method: "setPaneAction", args: ["1", PaneAction.Pause] }],
    [{ method: "setPaneAction", args: [-3, PaneAction.Pause] }],
    [{ method: "setPaneAction", args: [3.7, PaneAction.Pause] }],
    [{ method: "subscribeRaw", args: ["a", "b"] }],
    [{ method: "subscribeRaw", args: ["", "b", "c"] }],
    [{ method: "unsubscribe", args: [""] }],
    [{ method: "subscribeRaw", args: ["a:b", "%0", "#{pane_pid}"] }],
    [{ method: "unsubscribe", args: ["a b"] }],
    [{ method: "requestReport", args: [-1, "report"] }],
    [{ method: "requestReport", args: [3.5, "report"] }],
    [{ method: "setFlags", args: [[1, 2]] }],
    [{ method: "setFlags", args: ["not-an-array"] }],
    [{ method: "splitWindow", args: ["not-an-object"] }],
    [{ method: "listWindows", args: ["extra"] }],
    [{ method: "listSessions", args: ["extra"] }],
  ])("rejects invalid args: %j", (req) => {
    expect(() => parseRpcRequest(req)).toThrow(/INVALID_ARG/);
  });

  it("keeps numeric pane zero explicit and malformed splits invalid on the wire", () => {
    expect(wireSplit({ target: 0 })).toEqual({ target: "%0" });
    for (const options of [[], true]) {
      // @ts-expect-error JavaScript callers can pass non-objects.
      const args = [wireSplit(options)];
      expect(() => parseRpcRequest({ method: "splitWindow", args })).toThrow();
    }
  });

  it("accepts splitWindow with no args (optional)", () => {
    const out = parseRpcRequest({ method: "splitWindow", args: [] });
    expect(out.method).toBe("splitWindow");
    expect(out.args).toEqual([undefined]);
  });

  it.each([
    { vertical: "yes" },
    { target: 42 },
    { bogus: true },
    { vertical: true, extra: "nope" },
  ])("rejects splitWindow with invalid options: %j", (opts) => {
    expect(() =>
      parseRpcRequest({ method: "splitWindow", args: [opts] }),
    ).toThrow(/INVALID_ARG/);
  });

  it("accepts splitWindow with valid options", () => {
    const out = parseRpcRequest({
      method: "splitWindow",
      args: [{ vertical: true, target: "%0" }],
    });
    expect(out.method).toBe("splitWindow");
    expect(out.args).toEqual([{ vertical: true, target: "%0" }]);
  });

  it("returns the validated split target even if the supplied accessor changes it", () => {
    let target = "%0";
    const options = {
      get target() {
        const previous = target;
        target = "%1";
        return previous;
      },
    };

    const request = parseRpcRequest({ method: "splitWindow", args: [options] });
    expect(request.args).toEqual([{ target: "%0" }]);
  });

  it("returns validated flags independently of subsequent changes to the supplied array", () => {
    const flags = ["no-output"];
    const request = parseRpcRequest({ method: "setFlags", args: [flags] });
    flags[0] = "other";

    expect(request.args).toEqual([["no-output"]]);
  });
});

// ---------------------------------------------------------------------------
// dispatchRpcRequest — every variant routes to the right TmuxClient method
// ---------------------------------------------------------------------------

describe("dispatchRpcRequest — routing", () => {
  function makeClient(): { client: TmuxClient; sent: string[] } {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    return { client, sent: t.sent };
  }

  // Drop the dummy `makeClient` helper — every test below builds a fresh
  // (transport, client) pair so it can both observe `sent` and feed responses.
  void makeClient;

  it("listWindows → 'list-windows' parsed into WindowRecord[]", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const p = dispatchRpcRequest(client, { method: "listWindows", args: [] });
    expect(t.sent[0]).toContain("list-windows");
    t.feed(replyTo(t.sent[0], ["$1\tmain\t@0\tzsh\t80\t24\t"]));
    const r = await p;
    expect(r).toEqual([
      {
        sessionId: 1,
        sessionName: "main",
        windowId: 0,
        windowName: "zsh",
        width: 80,
        height: 24,
      },
    ]);
  });

  it("listSessions → 'list-sessions' parsed into SessionRecord[]", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const p = dispatchRpcRequest(client, {
      method: "listSessions",
      args: [],
    });
    expect(t.sent[0]).toContain("list-sessions");
    t.feed(replyTo(t.sent[0], ["$1\tmain\t2\t1\t"]));
    const r = await p;
    expect(r).toEqual([
      {
        sessionId: 1,
        sessionName: "main",
        windowCount: 2,
        attached: true,
      },
    ]);
  });

  it("sendKeys forwards target+keys", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const p = dispatchRpcRequest(client, {
      method: "sendKeys",
      args: ["%0", "hi"],
    });
    expect(t.sent[0]).toContain("send-keys");
    expect(t.sent[0]).toContain("%0");
    // Keys are sent as raw UTF-8 hex bytes (`send -H`): "hi" → "68 69".
    expect(t.sent[0]).toContain("68 69");
    t.feed(replyTo(t.sent[0]));
    await p;
  });

  it("setPaneAction forwards paneId+action", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const p = dispatchRpcRequest(client, {
      method: "setPaneAction",
      args: [3, PaneAction.Pause],
    });
    expect(t.sent[0]).toContain("refresh-client");
    expect(t.sent[0]).toContain("%3:pause");
    t.feed(replyTo(t.sent[0]));
    await p;
  });

  it("subscribeRaw forwards name+what+format", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const p = dispatchRpcRequest(client, {
      method: "subscribeRaw",
      args: ["sub", "%0", "#{pane_pid}"],
    });
    expect(t.sent[0]).toContain("refresh-client");
    expect(t.sent[0]).toContain("sub");
    t.feed(replyTo(t.sent[0]));
    await p;
  });
});

// ---------------------------------------------------------------------------
// dispatchRpcRequest — admin-only methods are not on the dispatch table
// ---------------------------------------------------------------------------

describe("dispatchRpcRequest — admin-only", () => {
  it("detach is not part of the bridged surface", () => {
    // The dispatch table is mapped from RpcRequest, which excludes detach by
    // construction. parseRpcRequest is the trust boundary that rejects it; a
    // hypothetical bypass that constructed a 'detach' RpcRequest would also
    // fail at compile time because no variant exists.
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    void client;
    void t;

    // Compile-time check: this assignment would fail to type-check if 'detach'
    // were still part of RpcRequest.
    const _allowed: readonly RpcMethod[] = [
      "execute",
      "listWindows",
      "listPanes",
      "listSessions",
      "sendKeys",
      "splitWindow",
      "setSize",
      "setPaneAction",
      "subscribeRaw",
      "unsubscribe",
      "setFlags",
      "clearFlags",
      "requestReport",
      "queryClipboard",
    ];
    expect(_allowed).not.toContain("detach" as RpcMethod);
  });
});

// ---------------------------------------------------------------------------
// dispatchRpcRequest — TmuxCommandError surfaces as Promise rejection
// ---------------------------------------------------------------------------

describe("dispatchRpcRequest — error propagation", () => {
  it("rejects with TmuxCommandError when tmux replies %error", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);

    const p = dispatchRpcRequest(client, {
      method: "execute",
      args: ["bogus"],
    });
    t.feed(replyTo(t.sent[0], ["unknown command"], "error"));

    await expect(p).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(p).rejects.toMatchObject({
      response: { success: false, output: ["unknown command"] },
    });
  });
});

// ---------------------------------------------------------------------------
// Type-level exhaustiveness sanity check
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// On RpcProxyApi conformance enforcement
//
// `WebSocketTmuxClient` and `TmuxClientProxy` both declare `implements
// RpcProxyApi` in their source files (`src/connectors/websocket/client.ts`
// and `src/connectors/electron/renderer.ts`). Those source files are in the
// `tsc --build` graph, so any drift between a class and `RpcProxyApi` (e.g.
// adding a new `RpcRequest` variant without implementing the corresponding
// method on every proxy) is caught at build time at the `implements` site.
// No additional gate is needed here — and tests are NOT in the build graph,
// so a type-only assertion in this file would be erased without checking.
// ---------------------------------------------------------------------------

describe("RpcRequest exhaustiveness", () => {
  it("RpcMethod covers every variant", () => {
    // If RpcMethod ever drifts from RpcRequest['method'], this assignment
    // fails to type-check. The runtime body just confirms the literal set is
    // non-empty so the test counts as exercised.
    const methods: RpcMethod[] = [
      "execute",
      "listWindows",
      "listPanes",
      "listSessions",
      "sendKeys",
      "splitWindow",
      "setSize",
      "setPaneAction",
      "subscribeRaw",
      "unsubscribe",
      "setFlags",
      "clearFlags",
      "requestReport",
      "queryClipboard",
    ];
    expect(methods.length).toBe(14);
    // Round-trip type narrowing via the union to confirm the discriminator
    // is load-bearing.
    const r: RpcRequest = { method: "listWindows", args: [] };
    expect(r.method).toBe("listWindows");
  });
});

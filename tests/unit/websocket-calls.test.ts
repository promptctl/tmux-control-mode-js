import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { TmuxClient } from "../../src/client.js";
import {
  parseClientFrame,
  parseServerFrame,
} from "../../src/connectors/websocket/protocol.js";
import {
  createWebSocketBridge,
  type AuthorizeResult,
  type BridgeObservabilityEvent,
  type WebSocketBridgeOptions,
} from "../../src/connectors/websocket/server.js";
import { refreshClientPaneAction } from "../../src/protocol/encoder.js";
import { PaneAction } from "../../src/protocol/types.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import {
  commandOf,
  createFakeTransport,
  createFakeWs,
  readJsonFrames,
  type FakeWs,
} from "./_helpers/websocket-peer.js";
import { replyTo } from "./_helpers/wire.js";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

async function openPeer(
  options: Omit<
    WebSocketBridgeOptions<undefined>,
    "authenticate" | "createClient"
  > = {},
) {
  const tmux = createFakeTransport();
  const client = new TmuxClient(tmux.transport);
  tmux.feed(STARTUP_GREETING);
  const events: BridgeObservabilityEvent<undefined>[] = [];
  const bridge = createWebSocketBridge({
    ...options,
    createClient: () => client,
    heartbeatIntervalMs: 0,
    onEvent(event) {
      events.push(event);
      options.onEvent?.(event);
    },
  });
  const ws = createFakeWs();
  const closed = bridge.handleConnection(ws);
  onTestFinished(async () => {
    ws.fireClose();
    await closed;
    client.close();
  });
  ws.feedClient({ k: "hello" });
  await nextTurn();
  expect(readJsonFrames(ws).map((frame) => frame.k)).toEqual(["welcome"]);
  return { bridge, events, ws, tmux, closed };
}

function execute(ws: FakeWs, id: string, command: string): void {
  ws.feedClient({ k: "call", id, method: "execute", args: [command] });
}

function results(ws: FakeWs) {
  return readJsonFrames(ws).filter((frame) => frame.k === "result");
}

function failure(id: string, code: string) {
  return expect.objectContaining({
    k: "result",
    id,
    ok: false,
    error: expect.objectContaining({ code }),
  });
}

it("expires approval and accepts the same id while the expired approval is still held", async () => {
  const approval = deferred<AuthorizeResult>();
  const entered = deferred<undefined>();
  const { ws, tmux } = await openPeer({
    requestTimeoutMs: 25,
    maxInflight: 1,
    authorize: ({ args }) => {
      if (args[0] !== "display-message old") return { allow: true };
      entered.resolve(undefined);
      return approval.promise;
    },
  });

  execute(ws, "entry", "display-message old");
  await entered.promise;
  await vi.advanceTimersByTimeAsync(25);
  expect(results(ws)).toEqual([failure("entry", "BRIDGE_TIMEOUT")]);

  execute(ws, "entry", "display-message new");
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message new"]);
  approval.resolve({ allow: true });
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message new"]);
  expect(results(ws)).toEqual([failure("entry", "BRIDGE_TIMEOUT")]);

  tmux.feed(replyTo(tmux.sent[0], ["new"]));
  await nextTurn();
  expect(results(ws)).toEqual([
    failure("entry", "BRIDGE_TIMEOUT"),
    expect.objectContaining({
      id: "entry",
      ok: true,
      response: expect.objectContaining({ output: ["new"] }),
    }),
  ]);
});

it("shares one deadline across approval and execution and ignores the expired reply after id reuse", async () => {
  const approval = deferred<AuthorizeResult>();
  const entered = deferred<undefined>();
  const { ws, tmux } = await openPeer({
    requestTimeoutMs: 25,
    maxInflight: 1,
    authorize: ({ args }) => {
      if (args[0] !== "display-message old") return { allow: true };
      entered.resolve(undefined);
      return approval.promise;
    },
  });

  execute(ws, "entry", "display-message old");
  await entered.promise;
  await vi.advanceTimersByTimeAsync(20);
  expect(tmux.sent).toEqual([]);
  approval.resolve({ allow: true });
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message old"]);

  await vi.advanceTimersByTimeAsync(4);
  expect(results(ws)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(results(ws)).toEqual([failure("entry", "BRIDGE_TIMEOUT")]);
  execute(ws, "entry", "display-message new");
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual([
    "display-message old",
    "display-message new",
  ]);
  tmux.feed(replyTo(tmux.sent[0], ["old"], "end", 1));
  await nextTurn();
  expect(results(ws)).toEqual([failure("entry", "BRIDGE_TIMEOUT")]);

  tmux.feed(replyTo(tmux.sent[1], ["new"], "end", 3));
  await nextTurn();
  expect(results(ws)).toEqual([
    failure("entry", "BRIDGE_TIMEOUT"),
    expect.objectContaining({
      id: "entry",
      ok: true,
      response: expect.objectContaining({ output: ["new"] }),
    }),
  ]);
});

it("retires a pending approval and refuses new work on bye before the socket closes", async () => {
  const approval = deferred<AuthorizeResult>();
  const entered = deferred<undefined>();
  const authorized: unknown[] = [];
  const { ws, tmux, events } = await openPeer({
    authorize: ({ args }) => {
      authorized.push(args[0]);
      entered.resolve(undefined);
      return approval.promise;
    },
  });

  execute(ws, "waiting", "display-message held");
  await entered.promise;
  ws.feedClient({ k: "bye" });
  expect(ws.closeCalls).toEqual([{ code: 1000, reason: "bye" }]);
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: "result",
      id: "waiting",
      code: "BRIDGE_CLOSED",
      sent: false,
    }),
  );

  execute(ws, "after-bye", "display-message late");
  approval.resolve({ allow: true });
  await nextTurn();
  expect(authorized).toEqual(["display-message held"]);
  expect(tmux.sent).toEqual([]);
  expect(results(ws)).toEqual([]);
});

it.each(["running", "draining"] as const)(
  "closes on a duplicate pending id while %s without a second dispatch or result",
  async (phase) => {
    const approval = deferred<AuthorizeResult>();
    const entered = deferred<undefined>();
    const { bridge, ws, tmux, events } = await openPeer({
      maxInflight: 1,
      authorize: () => {
        entered.resolve(undefined);
        return approval.promise;
      },
    });
    execute(ws, "shared", "display-message first");
    await entered.promise;
    const shutdown = phase === "draining" ? bridge.shutdown() : undefined;

    execute(ws, "shared", "display-message duplicate");
    expect(ws.closeCalls).toEqual([
      { code: 1002, reason: expect.stringContaining("shared") },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "protocol-error",
        message: expect.stringContaining("shared"),
      }),
    );
    expect(readJsonFrames(ws).filter((frame) => frame.k === "error")).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ code: "BRIDGE_PROTOCOL_ERROR" }),
      }),
    ]);

    approval.resolve({ allow: true });
    await nextTurn();
    expect(tmux.sent).toEqual([]);
    expect(results(ws)).toEqual([]);
    ws.fireClose(1002);
    await shutdown;
  },
);

it("replies to malformed call arguments without closing and accepts the following call", async () => {
  const { ws, tmux, events } = await openPeer();
  const raw = JSON.stringify({
    k: "call",
    id: "bad",
    method: "execute",
    args: { command: "display-message unreachable" },
  });
  expect(() => parseClientFrame(raw)).toThrow("call.args must be an array");

  ws.feedTextPayload(raw);
  // The fake does not register a call supplied as raw text.
  const response = ws.outbound
    .filter((frame): frame is string => typeof frame === "string")
    .map(parseServerFrame)
    .at(-1);
  expect(response).toMatchObject({
    k: "result",
    id: "bad",
    raw: failure("bad", "BRIDGE_INVALID_ARG"),
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: "result",
      id: "bad",
      code: "BRIDGE_INVALID_ARG",
      sent: true,
    }),
  );

  execute(ws, "good", "display-message reachable");
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message reachable"]);
  tmux.feed(replyTo(tmux.sent[0], ["reachable"]));
  await nextTurn();
  expect(
    ws.outbound
      .filter((frame): frame is string => typeof frame === "string")
      .map(parseServerFrame)
      .at(-1),
  ).toMatchObject({
    k: "result",
    id: "good",
    raw: { ok: true, response: { output: ["reachable"] } },
  });
  expect(ws.closeCalls).toEqual([]);
});

it("closes with 1007 on bad UTF-8 even when replacement decoding would yield valid JSON", async () => {
  const { ws, tmux, events } = await openPeer();
  const raw = new TextEncoder().encode(
    '{"k":"call","id":"x","method":"execute","args":["display-message x"]}',
  );
  raw[raw.lastIndexOf("x".charCodeAt(0))] = 0xff;

  ws.feedTextPayload(raw);
  await nextTurn();
  expect(ws.closeCalls).toEqual([{ code: 1007, reason: expect.any(String) }]);
  expect(readJsonFrames(ws).map((frame) => frame.k)).toEqual([
    "welcome",
    "error",
  ]);
  expect(events).toContainEqual(
    expect.objectContaining({ kind: "protocol-error" }),
  );
  expect(tmux.sent).toEqual([]);
});

it("uses the same capacity slot during approval and execution, apart from the rate window", async () => {
  const approval = deferred<AuthorizeResult>();
  const entered = deferred<undefined>();
  const authorized: unknown[] = [];
  const { ws, tmux, events } = await openPeer({
    maxInflight: 1,
    rateLimit: { maxCalls: 1, windowMs: 1_000 },
    authorize: ({ args }) => {
      authorized.push(args[0]);
      entered.resolve(undefined);
      return approval.promise;
    },
  });
  execute(ws, "first", "display-message first");
  await entered.promise;
  execute(ws, "during-approval", "display-message during-approval");
  await nextTurn();
  expect(results(ws)).toEqual([
    failure("during-approval", "BRIDGE_INFLIGHT_LIMIT"),
  ]);
  const approvalRefusal = expect.objectContaining({
    kind: "result",
    id: "during-approval",
    code: "BRIDGE_INFLIGHT_LIMIT",
    sent: true,
  });
  expect(events).toContainEqual(approvalRefusal);
  expect(authorized).toEqual(["display-message first"]);
  expect(tmux.sent).toEqual([]);

  approval.resolve({ allow: true });
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message first"]);
  execute(ws, "during-execution", "display-message during-execution");

  tmux.feed(replyTo(tmux.sent[0]));
  await nextTurn();
  execute(ws, "rate", "display-message rate");

  expect(results(ws)).toEqual([
    failure("during-approval", "BRIDGE_INFLIGHT_LIMIT"),
    failure("during-execution", "BRIDGE_INFLIGHT_LIMIT"),
    expect.objectContaining({ id: "first", ok: true }),
    failure("rate", "BRIDGE_RATE_LIMITED"),
  ]);
  expect(events.filter((event) => event.kind === "result")).toEqual([
    approvalRefusal,
    expect.objectContaining({
      id: "during-execution",
      code: "BRIDGE_INFLIGHT_LIMIT",
      sent: true,
    }),
    expect.objectContaining({ id: "first", ok: true, sent: true }),
    expect.objectContaining({
      id: "rate",
      code: "BRIDGE_RATE_LIMITED",
      sent: true,
    }),
  ]);
  expect(authorized).toEqual(["display-message first"]);
  expect(tmux.sent.map(commandOf)).toEqual(["display-message first"]);
});

it("reports invalid decisions and thrown values as host faults and explicit denials as denials", async () => {
  const { ws, tmux, events } = await openPeer({
    authorize: ({ args }) => {
      if (args[0] === "display-message undefined")
        return undefined as unknown as AuthorizeResult;
      if (args[0] === "display-message malformed")
        return { allow: true, args: "invalid" } as unknown as AuthorizeResult;
      if (args[0] === "display-message thrown")
        throw new Error("policy failed");
      return { allow: false, reason: "policy refused" };
    },
  });
  for (const id of ["undefined", "malformed", "thrown", "denied"]) {
    execute(ws, id, `display-message ${id}`);
  }
  await nextTurn();

  expect(results(ws)).toEqual([
    failure("undefined", "BRIDGE_INTERNAL"),
    failure("malformed", "BRIDGE_INTERNAL"),
    failure("thrown", "BRIDGE_INTERNAL"),
    failure("denied", "BRIDGE_COMMAND_DENIED"),
  ]);
  expect(events.filter((event) => event.kind === "result")).toEqual([
    expect.objectContaining({ id: "undefined", code: "BRIDGE_INTERNAL" }),
    expect.objectContaining({ id: "malformed", code: "BRIDGE_INTERNAL" }),
    expect.objectContaining({
      id: "thrown",
      code: "BRIDGE_INTERNAL",
      message: expect.stringContaining("policy failed"),
    }),
    expect.objectContaining({
      id: "denied",
      code: "BRIDGE_COMMAND_DENIED",
      message: "policy refused",
    }),
  ]);
  expect(tmux.sent).toEqual([]);
  expect(ws.closeCalls).toEqual([]);
});

it("invokes a class-based authorization policy with its own receiver", async () => {
  const tmux = createFakeTransport();
  const client = new TmuxClient(tmux.transport);
  tmux.feed(STARTUP_GREETING);
  class Policy {
    readonly #command = "display-message approved";

    createClient() {
      return client;
    }

    authorize({
      args,
    }: {
      readonly args: readonly unknown[];
    }): AuthorizeResult {
      return args[0] === this.#command
        ? { allow: true }
        : { allow: false, reason: "different command" };
    }
  }
  const ws = createFakeWs();
  const closed = createWebSocketBridge(new Policy()).handleConnection(ws);
  onTestFinished(async () => {
    ws.fireClose();
    await closed;
    client.close();
  });
  ws.feedClient({ k: "hello" });
  await nextTurn();

  execute(ws, "authorized", "display-message approved");
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual(["display-message approved"]);
  tmux.feed(replyTo(tmux.sent[0]));
  await nextTurn();
  expect(results(ws)).toEqual([
    expect.objectContaining({ id: "authorized", ok: true }),
  ]);
});

it("starts an authorized pane command while another pane's Pause holds its Continue", async () => {
  const approval = deferred<AuthorizeResult>();
  const entered = deferred<undefined>();
  const { ws, tmux } = await openPeer({
    authorize: ({ args }) => {
      if (args[0] !== 7 || args[1] !== PaneAction.Pause) return { allow: true };
      entered.resolve(undefined);
      return approval.promise;
    },
  });
  const setPaneAction = (id: string, paneId: number, action: PaneAction) => {
    ws.feedClient({
      k: "call",
      id,
      method: "setPaneAction",
      args: [paneId, action],
    });
  };
  setPaneAction("pause", 7, PaneAction.Pause);
  await entered.promise;
  setPaneAction("resume", 7, PaneAction.Continue);
  setPaneAction("other", 9, PaneAction.Pause);
  await nextTurn();

  const other = refreshClientPaneAction(9, PaneAction.Pause);
  expect(tmux.sent.map(commandOf)).toEqual([other]);
  tmux.feed(replyTo(tmux.sent[0]));
  await nextTurn();
  expect(results(ws)).toEqual([
    expect.objectContaining({ id: "other", ok: true }),
  ]);

  approval.resolve({ allow: true });
  await nextTurn();
  expect(tmux.sent.map(commandOf)).toEqual([
    other,
    refreshClientPaneAction(7, PaneAction.Pause),
    refreshClientPaneAction(7, PaneAction.Continue),
  ]);
  tmux.feed(replyTo(tmux.sent[1], [], "end", 3));
  tmux.feed(replyTo(tmux.sent[2], [], "end", 5));
  await nextTurn();
  expect(results(ws)).toEqual([
    expect.objectContaining({ id: "other", ok: true }),
    expect.objectContaining({ id: "pause", ok: true }),
    expect.objectContaining({ id: "resume", ok: true }),
  ]);
});

it("refuses a call delivered synchronously by the shutdown observer", async () => {
  const { bridge, ws, tmux } = await openPeer({
    onEvent: (event) => {
      if (event.kind === "shutdown-requested") {
        execute(ws, "late", "display-message late");
      }
    },
  });

  const shutdown = bridge.shutdown();
  await nextTurn();
  expect(results(ws)).toEqual([failure("late", "BRIDGE_CLOSED")]);
  expect(tmux.sent).toEqual([]);

  ws.fireClose();
  await shutdown;
});

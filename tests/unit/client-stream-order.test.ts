// tests/unit/client-stream-order.test.ts
// Where TmuxClient puts a line's answer among what tmux writes, and the
// batches a consumer can wrap — tmux-reactive-51u.9sy.

import { describe, expect, it, vi } from "vitest";

import { TmuxClient, type LineOutcome } from "../../src/client.js";
import {
  TmuxCommandError,
  TransportClosedError,
  TransportSendError,
} from "../../src/errors.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import {
  displayMessageServerPid,
  displayMessageVersion,
} from "../../src/protocol/encoder.js";
import type { SendResult, TmuxTransport } from "../../src/transport/types.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { block, lineNumberOf, sentinelBlock } from "./_helpers/wire.js";

const VERSION = displayMessageVersion();
const PID = displayMessageServerPid();

// tmux's notice that window @1 is renamed `name`, and a report of `name`.
const renamed = (name: string) => `%window-renamed @1 ${name}\n`;
const reported = (name: string) =>
  `%subscription-changed ${name} - - - - : value\n`;

interface FakeTransport extends TmuxTransport {
  // What the client wrote, one entry per command line.
  readonly sent: string[];
  // What the next send returns, or throws.
  next: (() => SendResult) | undefined;
  feed(chunk: string): void;
  triggerClose(reason?: string): void;
}

function createFakeTransport(): FakeTransport {
  const dataCallbacks: ((chunk: string) => void)[] = [];
  const closeCallbacks: ((reason?: string) => void)[] = [];
  const t: FakeTransport = {
    sent: [],
    next: undefined,
    send(command: string) {
      const next = t.next;
      t.next = undefined;
      if (next !== undefined) return next();
      t.sent.push(command);
      return { ok: true } as const;
    },
    onData: (cb) => void dataCallbacks.push(cb),
    onClose: (cb) => void closeCallbacks.push(cb),
    close: () => {},
    feed: (chunk) => dataCallbacks.forEach((cb) => cb(chunk)),
    triggerClose: (reason) => closeCallbacks.forEach((cb) => cb(reason)),
  };
  return t;
}

// A ready client whose listeners log what they hear, in the order heard.
function ready() {
  const t = createFakeTransport();
  const client = new TmuxClient(t);
  t.feed(STARTUP_GREETING);
  const heard: string[] = [];
  client.on("window-renamed", (ev) => heard.push(`renamed ${ev.name}`));
  client.on("subscription-changed", (ev) => heard.push(`report ${ev.name}`));
  const outcomes: LineOutcome[] = [];
  // A request whose outcome is logged where it is heard.
  const request = (...commands: [string, ...string[]]) =>
    client.request(
      commands as unknown as Parameters<TmuxClient["request"]>[0],
      (outcome) => {
        outcomes.push(outcome);
        heard.push(outcome.kind);
      },
    );
  const sentLine = () => {
    const line = t.sent.at(-1);
    if (line === undefined) throw new Error("nothing was sent");
    return lineNumberOf(line);
  };
  return { t, client, heard, outcomes, request, sentLine };
}

describe("TmuxClient.request — a line's answer, where tmux wrote it", () => {
  it("answers a line at its last command's reply, after what tmux wrote before it and before what tmux wrote after", () => {
    const { t, heard, outcomes, request, sentLine } = ready();
    request(VERSION, PID);
    expect(t.sent.at(-1)?.split("\n")[0]).toBe(`${VERSION} ; ${PID}`);
    t.feed(
      block(1, "end", ["3.8"]) +
        renamed("between") +
        block(2, "end", ["4000"]) +
        reported("after"),
    );
    expect(heard).toEqual(["renamed between", "answered", "report after"]);
    expect(outcomes[0]).toMatchObject({
      kind: "answered",
      response: { commandNumber: 1, output: ["3.8", "4000"] },
    });

    // The line's end, read later, confirms the answer and adds nothing.
    t.feed(sentinelBlock(3, sentLine()));
    expect(outcomes).toHaveLength(1);
  });

  it("answers a line at its first failure, as tmux runs nothing after it", () => {
    const { t, heard, outcomes, request, sentLine } = ready();
    request(VERSION, PID);
    t.feed(block(1, "error", ["unknown option"]) + renamed("after"));
    expect(heard).toEqual(["failed", "renamed after"]);
    expect(outcomes[0]).toMatchObject({ kind: "failed" });
    const failed = outcomes[0] as { readonly error: unknown };
    expect(failed.error).toBeInstanceOf(TmuxCommandError);
    expect(failed.error).toMatchObject({ message: "unknown option" });

    t.feed(sentinelBlock(2, sentLine()));
    expect(outcomes).toHaveLength(1);
  });

  it("ends the connection when tmux replies to a line more often than it has commands", () => {
    const { t, client, outcomes, request, sentLine } = ready();
    const exits = vi.fn();
    client.on("exit", exits);
    request(VERSION);
    const line = sentLine();
    t.feed(block(1, "end", ["3.8"]) + block(2, "end", ["extra"]));

    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["answered"]);
    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: `tmux's replies to command line ${line} do not match its 1 commands`,
    });
    expect(client.connectionState).toEqual({
      status: "closed",
      reason: "transport-error",
    });
  });

  it("ends the connection when tmux ends a line before replying to all its commands", () => {
    const { t, client, outcomes, request, sentLine } = ready();
    const exits = vi.fn();
    client.on("exit", exits);
    request(VERSION, PID);
    const line = sentLine();
    t.feed(block(1, "end", ["3.8"]) + sentinelBlock(2, line));

    expect(exits).toHaveBeenCalledWith({
      type: "exit",
      reason: `tmux's replies to command line ${line} do not match its 2 commands`,
    });
    // The connection's end cut the line off: tmux never answered it.
    expect(outcomes).toEqual([
      { kind: "cut-off", error: expect.any(TransportClosedError) },
    ]);
  });

  it("settles a line its transport refused, or threw on, as unsent, and answers the next line as its own", () => {
    const { t, outcomes, request, sentLine } = ready();
    t.next = () => ({ ok: false, reason: "write failed", closing: false });
    request(VERSION);
    const boom = new Error("boom");
    t.next = () => {
      throw boom;
    };
    request(VERSION);
    expect(outcomes).toEqual([
      { kind: "unsent", error: expect.any(TransportSendError) },
      { kind: "unsent", error: boom },
    ]);

    request(PID);
    t.feed(block(1, "end", ["4000"]) + sentinelBlock(2, sentLine()));
    expect(outcomes[2]).toMatchObject({
      kind: "answered",
      response: { output: ["4000"] },
    });
  });

  it("cuts off each line the connection's end left unanswered, once, and leaves one it answered", () => {
    const { t, outcomes, request } = ready();
    request(VERSION);
    t.feed(block(1, "end", ["3.8"]));
    request(VERSION, PID);
    t.feed(block(2, "end", ["3.8"]));
    request(PID);
    t.next = () => ({ ok: false, reason: "closing", closing: true });
    request(PID);
    t.triggerClose("EOF");
    request(VERSION);

    expect(outcomes).toEqual([
      expect.objectContaining({ kind: "answered" }),
      ...Array.from({ length: 4 }, () => ({
        kind: "cut-off",
        error: expect.any(TransportClosedError),
      })),
    ]);
  });

  it("settles execute() only at its line's end, hearing all tmux wrote while it waited", async () => {
    const { t, client, heard, sentLine } = ready();
    let settled = false;
    const waited = client.execute("wait-for done").then((response) => {
      settled = true;
      return response;
    });
    const line = sentLine();
    // tmux replies to `wait-for` at once, and reads the line's end only once
    // another client signals the channel.
    t.feed(block(1, "end"));
    t.feed(renamed("waiting"));
    t.feed(reported("waiting"));
    await Promise.resolve();
    expect(heard).toEqual(["renamed waiting", "report waiting"]);
    expect(settled).toBe(false);

    t.feed(sentinelBlock(2, line));
    await expect(waited).resolves.toMatchObject({ commandNumber: 1 });
  });

  it("answers a line inside a synchronous transport's send, and the next line with its own reply", () => {
    const tmux = new MockTmuxServer({
      respond: (command) =>
        command === VERSION
          ? { kind: "ok", output: ["3.8"] }
          : command === PID
            ? { kind: "ok", output: ["4000"] }
            : undefined,
    });
    const client = new TmuxClient(tmux);
    tmux.start();
    const outcomes: LineOutcome[] = [];
    client.request([VERSION, PID], (outcome) => outcomes.push(outcome));
    expect(outcomes).toHaveLength(1);
    client.request([PID], (outcome) => outcomes.push(outcome));
    expect(outcomes).toEqual([
      expect.objectContaining({
        kind: "answered",
        response: expect.objectContaining({ output: ["3.8", "4000"] }),
      }),
      expect.objectContaining({
        kind: "answered",
        response: expect.objectContaining({ output: ["4000"] }),
      }),
    ]);
  });
});

describe("TmuxClient.wrapBatches", () => {
  it("hears every message of one read inside one outermost call of each wrapper, and stops once removed", () => {
    const { t, client, heard } = ready();
    let reads = 0;
    let depth = 0;
    const unwrap = client.wrapBatches((run) => {
      if (depth === 0) reads += 1;
      depth += 1;
      try {
        run();
      } finally {
        depth -= 1;
      }
    });
    const readOf: number[] = [];
    client.on("window-renamed", () => readOf.push(reads));

    t.feed(renamed("a") + renamed("b"));
    t.feed(renamed("c"));
    expect(readOf).toEqual([1, 1, 2]);

    unwrap();
    t.feed(renamed("d"));
    expect(reads).toBe(2);
    expect(heard).toHaveLength(4);
  });
});

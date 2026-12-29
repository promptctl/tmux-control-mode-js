// tests/unit/client-request.test.ts
// TmuxClient.request: each request of a line hears one outcome, where tmux
// wrote it — tmux-audit-a2h.9aj.

import { describe, expect, it } from "vitest";

import { TmuxClient } from "../../src/client.js";
import type { RequestOutcome, TmuxRequest } from "../../src/command-line.js";
import {
  TmuxCommandError,
  TmuxInvalidCommandError,
  TmuxProtocolError,
  TransportSendError,
  TransportThrewError,
  TmuxUnansweredError,
} from "../../src/errors.js";
import type {
  CommandSequence,
  TmuxCommand,
} from "../../src/protocol/encoder.js";
import { serializeMessage } from "../../src/protocol/serializer.js";
import type {
  SendResult,
  TmuxTransport,
  TransportClose,
} from "../../src/transport/types.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import {
  block,
  lineNumberOf,
  sentinelBlock,
  sentinelOf,
} from "./_helpers/wire.js";

const command = (text: string): TmuxCommand => text as TmuxCommand;

interface FakeTransport extends TmuxTransport {
  // Each line the client wrote, with its sentinel line.
  readonly sent: string[];
  // What `send` does with a line: accept it unless this says otherwise.
  answer: (line: string) => SendResult;
  feed(...chunks: string[]): void;
  triggerClose(end?: TransportClose): void;
}

function createFakeTransport(): FakeTransport {
  const dataCallbacks: ((chunk: string) => void)[] = [];
  const closeCallbacks: ((end: TransportClose) => void)[] = [];
  const transport: FakeTransport = {
    sent: [],
    answer: () => ({ ok: true }),
    send(line: string) {
      transport.sent.push(line);
      return transport.answer(line);
    },
    onData(cb): void {
      dataCallbacks.push(cb);
    },
    onClose(cb): void {
      closeCallbacks.push(cb);
    },
    close(): void {},
    feed(...chunks): void {
      for (const chunk of chunks) dataCallbacks.forEach((cb) => cb(chunk));
    },
    triggerClose(end: TransportClose = { kind: "closed" }): void {
      closeCallbacks.forEach((cb) => cb(end));
    },
  };
  return transport;
}

// A ready client over a fake transport, and a log of what it delivered:
// each outcome by its request's name, each event, and each batch.
function connected() {
  const transport = createFakeTransport();
  const client = new TmuxClient(transport);
  transport.feed(STARTUP_GREETING);
  const log: string[] = [];
  const outcomes = new Map<string, RequestOutcome[]>();
  // [LAW:behavior-not-structure] Observe which callbacks ran together.
  //   Reply guards may have batches of their own with no listener here.
  const batches: string[][] = [];
  client.wrapBatches((run) => {
    const start = log.length;
    run();
    if (log.length > start) batches.push(log.slice(start));
  });
  client.on("window-renamed", (ev) => log.push(`renamed ${ev.name}`));
  client.on("exit", () => log.push("exit"));
  const request = (name: string, ...texts: string[]): TmuxRequest => ({
    commands: texts.map(command) as unknown as CommandSequence,
    settle: (outcome) => {
      log.push(`${name} ${outcome.kind}`);
      outcomes.set(name, [...(outcomes.get(name) ?? []), outcome]);
    },
  });
  const line = () => transport.sent.at(-1) ?? "";
  return { transport, client, log, batches, outcomes, request, line };
}

const renamed = (name: string): string =>
  `${serializeMessage({ type: "window-renamed", windowId: 1, name })}\n`;

describe("TmuxClient.request", () => {
  it("settles a closing refusal immediately while an accepted request keeps its reply", () => {
    const { transport, client, request, outcomes, line } = connected();
    client.request([request("first", "cmd-a")]);
    const accepted = line();
    transport.answer = () => ({
      ok: false,
      closing: true,
      reason: "write failed",
    });
    client.request([request("second", "cmd-b")]);
    expect(outcomes.get("second")).toEqual([
      {
        kind: "cut-off",
        error: expect.objectContaining({ reason: "write failed" }),
      },
    ]);
    transport.feed(block(1, "end", ["A"]), sentinelBlock(2, accepted));
    transport.triggerClose({
      kind: "error",
      operation: "write",
      cause: new Error("pipe ended"),
    });
    expect(outcomes.get("first")).toMatchObject([
      { kind: "answered", replies: [{ output: ["A"] }] },
    ]);
    expect(outcomes.get("second")).toHaveLength(1);
  });
  it("writes every request's commands as one line, followed by its sentinel", () => {
    const { transport, client, request, line } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b", "cmd-c")]);
    expect(transport.sent).toEqual([
      `cmd-a ; cmd-b ; cmd-c\n${sentinelOf(line())}\n`,
    ]);
    expect(lineNumberOf(line())).toBe(1);
  });

  it("answers a line's requests together at its last block, however its blocks were chunked", () => {
    const { transport, client, batches, outcomes, request, line } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b", "cmd-c")]);

    transport.feed(block(1, "end", ["A"]), block(2, "end", ["B"]));
    expect(batches).toEqual([]);
    transport.feed(block(3, "end", ["C"]));
    expect(batches).toEqual([["a answered", "b answered"]]);
    transport.feed(sentinelBlock(4, line()));

    expect(outcomes.get("b")).toEqual([
      {
        kind: "answered",
        replies: [
          { commandNumber: 2, timestamp: 2, output: ["B"], success: true },
          { commandNumber: 3, timestamp: 3, output: ["C"], success: true },
        ],
      },
    ]);
    expect(client.connectionState.status).toBe("ready");
  });

  it("delivers what tmux writes between two requests' blocks after the answers due before it and before the rest", () => {
    const { transport, client, batches, request, line } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b")]);
    transport.feed(
      block(1, "end") + renamed("between") + block(2, "end"),
      sentinelBlock(3, line()),
    );
    expect(batches).toEqual([
      ["a answered"],
      ["renamed between"],
      ["b answered"],
    ]);
  });

  it("keeps delivery order inside a synchronous send, including plain diagnostics", () => {
    const { transport, client, request, log } = connected();
    client.on("unguarded-line", (event) => log.push(event.line));
    transport.answer = (sent) => {
      transport.feed(
        block(1, "end") +
          "diagnostic\n" +
          block(2, "end") +
          sentinelBlock(3, sent),
      );
      return { ok: true };
    };
    client.request([request("a", "a"), request("b", "b")]);
    expect(log).toEqual(["a answered", "diagnostic", "b answered"]);
  });

  it("uses the requests it sent if the caller reuses the array", () => {
    const { transport, client, request, line, batches } = connected();
    const requests: [TmuxRequest, TmuxRequest] = [
      request("a", "a"),
      request("b", "b"),
    ];
    client.request(requests);
    requests.pop();
    transport.feed(
      block(1, "end") + block(2, "end") + sentinelBlock(3, line()),
    );
    expect(batches).toEqual([["a answered", "b answered"]]);
  });

  it("finishes a listener before parsing its synchronous reply and subsequent output", () => {
    const { client, transport, log } = connected();
    transport.answer = (sent) => {
      transport.feed(
        block(1, "end") + "%output %1 hello\n" + sentinelBlock(2, sent),
      );
      transport.triggerClose();
      return { ok: true };
    };
    client.on("window-renamed", () => {
      client.request([
        {
          commands: [command("a")],
          settle: () => {
            client.attachBytesSink({
              write: ({ data }) => log.push(new TextDecoder().decode(data)),
              end: () => log.push("end"),
            });
          },
        },
      ]);
      log.push("listened");
    });
    transport.feed(renamed("first"));
    expect(log).toEqual(["renamed first", "listened", "hello", "exit", "end"]);
  });

  it("routes output to a sink attached by an earlier answer in the chunk", () => {
    const { transport, client, request, log, line } = connected();
    client.request([
      {
        commands: [command("a")],
        settle: () => {
          client.attachBytesSink({
            write: ({ data }) => log.push(new TextDecoder().decode(data)),
            end: () => log.push("end"),
          });
        },
      },
      request("b", "b"),
    ]);
    transport.feed(
      block(1, "end") +
        "%output %1 hello\n" +
        block(2, "end") +
        sentinelBlock(3, line()),
    );
    expect(log).toEqual(["hello", "b answered"]);
  });

  it("a damaged terminator does not say the following command never ran", () => {
    const { transport, client, request, outcomes, line } = connected();
    client.request([
      request("a", "a"),
      request("b", "b1", "b2"),
      request("c", "c"),
    ]);
    transport.feed(
      block(1, "end") +
        "%begin 2 2 1\n%end 2 2 0\n" +
        block(3, "end") +
        block(4, "end", ["sent"]) +
        sentinelBlock(5, line()),
    );
    expect(outcomes.get("b")).toEqual([
      { kind: "failed", error: expect.any(TmuxProtocolError) },
    ]);
    expect(outcomes.get("c")).toMatchObject([
      { kind: "answered", replies: [{ output: ["sent"] }] },
    ]);
  });

  it("places flow changes after earlier answers in a mixed command line", () => {
    const { transport, client, log, batches, request, line } = connected();
    client.on("output-disabled", (event) => log.push("off " + event.paneId));
    client.request([
      request("read", "display-message -p hello"),
      request("off", "refresh-client -A '%2:off'"),
      request("last", "display-message -p bye"),
    ]);
    transport.feed(
      block(1, "end", ["hello"]) +
        block(2, "end") +
        block(3, "end", ["bye"]) +
        sentinelBlock(4, line()),
    );
    expect(batches).toEqual([
      ["read answered", "off answered", "off 2"],
      ["last answered"],
    ]);
  });

  it("answers a failure to the request it stopped, and the requests after it as not run", () => {
    const { transport, client, outcomes, request, line } = connected();
    client.request([
      request("a", "cmd-a"),
      request("b", "cmd-b", "cmd-c"),
      request("d", "cmd-d"),
    ]);
    transport.feed(
      block(1, "end"),
      block(2, "end"),
      block(3, "error", ["no such thing"]),
      sentinelBlock(4, line()),
    );
    expect(outcomes.get("a")?.[0]?.kind).toBe("answered");
    const failed = outcomes.get("b")?.[0];
    expect(failed).toMatchObject({ kind: "failed" });
    const error = failed?.kind === "failed" ? failed.error : undefined;
    expect(error).toBeInstanceOf(TmuxCommandError);
    expect(error?.message).toBe("no such thing");
    expect(outcomes.get("d")).toEqual([{ kind: "not-run", failure: error }]);
  });

  it("answers an error in the line's first block, which a parse error of any request writes, as every request's failure", () => {
    const { transport, client, outcomes, request, line } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b -Z")]);
    transport.feed(
      block(1, "error", ["parse error: command cmd-b: unknown flag -Z"]),
      sentinelBlock(2, line()),
    );
    expect(outcomes.get("a")?.[0]?.kind).toBe("failed");
    expect(outcomes.get("b")?.[0]?.kind).toBe("failed");
  });

  it("announces a block beyond the line's commands as unsolicited, and keeps the connection", () => {
    const { transport, client, outcomes, request, line } = connected();
    const unsolicited: string[][] = [];
    client.on("unsolicited-response", (ev) =>
      unsolicited.push([...ev.response.output]),
    );
    client.request([request("a", "cmd-a")]);
    const extra = line();
    transport.feed(
      block(1, "end", ["A"]),
      block(2, "end", ["surplus"]),
      sentinelBlock(3, extra),
    );
    expect(outcomes.get("a")?.map((o) => o.kind)).toEqual(["answered"]);
    expect(unsolicited).toEqual([["surplus"]]);
    client.request([request("b", "cmd-b")]);
    transport.feed(block(4, "end"), sentinelBlock(5, line()));
    expect(outcomes.get("b")?.map((o) => o.kind)).toEqual(["answered"]);
    expect(client.connectionState.status).toBe("ready");
  });

  it("fails the requests a sentinel ends unanswered, and answers the next line as usual", () => {
    const { transport, client, outcomes, request, line } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b", "cmd-c")]);
    const short = line();
    transport.feed(block(1, "end"), sentinelBlock(2, short));
    expect(outcomes.get("a")?.map((o) => o.kind)).toEqual(["answered"]);
    const [b] = outcomes.get("b") ?? [];
    expect(b?.kind).toBe("failed");
    expect(b?.kind === "failed" && b.error).toMatchObject({
      constructor: TmuxUnansweredError,
      lineNumber: lineNumberOf(short),
      replies: 1,
      commands: 3,
    });
    client.request([request("c", "cmd-d")]);
    transport.feed(block(3, "end"), sentinelBlock(4, line()));
    expect(outcomes.get("c")?.map((o) => o.kind)).toEqual(["answered"]);
    expect(client.connectionState.status).toBe("ready");
  });

  it("delivers the answers due at the close with it, ahead of the requests it cuts off", () => {
    const { transport, client, batches, request } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd-b")]);
    transport.feed(block(1, "end"));
    expect(batches).toEqual([]);
    transport.triggerClose();
    expect(batches).toEqual([["a answered", "exit", "b cut-off"]]);
  });

  it("answers every request of a line the transport refused as unsent", () => {
    const { transport, client, outcomes, request } = connected();
    transport.answer = () => ({ ok: false, reason: "busy", closing: false });
    client.request([request("a", "cmd-a"), request("b", "cmd-b")]);
    for (const name of ["a", "b"]) {
      const [outcome] = outcomes.get(name) ?? [];
      expect(outcome?.kind).toBe("unsent");
      expect(outcome?.kind === "unsent" && outcome.error).toBeInstanceOf(
        TransportSendError,
      );
    }
  });

  it("answers a line whose transport threw as unsent, with what it threw", () => {
    const { transport, client, outcomes, request } = connected();
    const boom = new Error("boom");
    transport.answer = () => {
      throw boom;
    };
    expect(() => client.request([request("a", "cmd-a")])).not.toThrow();
    const [outcome] = outcomes.get("a") ?? [];
    expect(outcome?.kind === "unsent" && outcome.error).toBeInstanceOf(
      TransportThrewError,
    );
    expect(outcome?.kind === "unsent" && outcome.error.cause).toBe(boom);
  });

  it("answers a line it would not send as unsent, sending nothing", () => {
    const { transport, client, outcomes, request } = connected();
    client.request([request("a", "cmd-a"), request("b", "cmd\0b")]);
    expect(transport.sent).toEqual([]);
    for (const name of ["a", "b"]) {
      const [outcome] = outcomes.get(name) ?? [];
      expect(outcome?.kind === "unsent" && outcome.error).toBeInstanceOf(
        TmuxInvalidCommandError,
      );
    }
  });

  it("answers each request once when a transport answers the line and then refuses it", () => {
    const { transport, client, outcomes, request } = connected();
    transport.answer = (sent) => {
      transport.feed(block(1, "end"), sentinelBlock(2, sent));
      return { ok: false, reason: "busy", closing: false };
    };
    client.request([request("a", "cmd-a")]);
    expect(outcomes.get("a")?.map((o) => o.kind)).toEqual(["answered"]);
  });
});

describe("TmuxClient.wrapBatches", () => {
  it("batches each notification's listeners together across and within reads", () => {
    const { transport, client, log, batches } = connected();
    client.on("window-renamed", (ev) => log.push(`also ${ev.name}`));
    const first = renamed("one");
    transport.feed(first.slice(0, -1));
    expect(batches).toEqual([]);
    transport.feed(first.slice(-1) + renamed("two") + renamed("one"));
    expect(batches).toEqual([
      ["renamed one", "also one"],
      ["renamed two", "also two"],
      ["renamed one", "also one"],
    ]);
  });

  it("stops wrapping once its registration is removed", () => {
    const { transport, client } = connected();
    let calls = 0;
    const unwrap = client.wrapBatches((run) => {
      calls += 1;
      run();
    });
    transport.feed(renamed("one"));
    unwrap();
    transport.feed(renamed("two"));
    expect(calls).toBe(1);
  });
});

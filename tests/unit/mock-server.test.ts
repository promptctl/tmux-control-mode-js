// tests/unit/mock-server.test.ts
// MockTmuxServer drives a REAL TmuxClient with no tmux process. This is the
// library's own integration harness: if the client parses, correlates, routes
// bytes, and surfaces events correctly against the mock's protocol-faithful
// wire, it does so against real tmux too (the wire is the same — guaranteed by
// the serializer↔parser round-trip in protocol-serializer.test.ts).
//
// [LAW:verifiable-goals] Deterministic, tmux-free, runs in the unit tier.

import { describe, it, expect } from "vitest";
import { MockTmuxServer } from "../../src/mock/index.js";
import type { MockScenario } from "../../src/mock/index.js";
import { TmuxClient } from "../../src/client.js";
import { TmuxCommandError } from "../../src/errors.js";
import { serverScope } from "../../src/pane-output.js";
import type { BytesSink, ChunkPayload } from "../../src/pane-output.js";
import type { EmitterMessage } from "../../src/emitter.js";
import type { TmuxRequest } from "../../src/command-line.js";
import type { TmuxCommand } from "../../src/protocol/encoder.js";
import type {
  SendResult,
  TransportClose,
} from "../../src/protocol/transport.js";
import { captureHostErrors } from "./_helpers/host-errors.js";

// Collect every emitted event off the wildcard channel.
function collectEvents(client: TmuxClient): EmitterMessage[] {
  const events: EmitterMessage[] = [];
  client.on("*", (ev) => events.push(ev));
  return events;
}

describe("MockTmuxServer drives a real TmuxClient", () => {
  it("delivers the greeting topology as parsed events", () => {
    const scenario: MockScenario = {
      greeting: [
        { type: "session-changed", sessionId: 1, name: "main" },
        { type: "sessions-changed" },
        { type: "window-add", windowId: 2 },
      ],
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    const events = collectEvents(client);

    server.start();

    expect(events).toEqual(
      expect.arrayContaining([
        { type: "session-changed", sessionId: 1, name: "main" },
        { type: "sessions-changed" },
        { type: "window-add", windowId: 2 },
      ]),
    );
  });

  it("frames a command's scripted output in a %begin/%end block and resolves it", async () => {
    const scenario: MockScenario = {
      respond(command) {
        if (command.startsWith("list-windows")) {
          return { kind: "ok", output: ["@1 main", "@2 editor"] };
        }
        return undefined; // default ok, no output
      },
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    server.start();

    const response = await client.execute("list-windows");
    expect(response.success).toBe(true);
    expect(response.output).toEqual(["@1 main", "@2 editor"]);
    expect(server.sentCommands).toContain("list-windows");
  });

  it("a default reply is an empty successful block (real tmux's common case)", async () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();

    const response = await client.execute("kill-pane -t %3");
    expect(response.success).toBe(true);
    expect(response.output).toEqual([]);
  });

  it("an error reply rejects with TmuxCommandError carrying the block's output", async () => {
    const scenario: MockScenario = {
      respond(command) {
        if (command.startsWith("kill-pane")) {
          return { kind: "error", output: ["can't find pane %99"] };
        }
        return undefined;
      },
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    server.start();

    await expect(client.execute("kill-pane -t %99")).rejects.toBeInstanceOf(
      TmuxCommandError,
    );
  });

  it("a respond() that throws (contract violation) keeps send() total — no throw, an error guard block instead", async () => {
    const boom = new Error("scenario bug");
    const scenario: MockScenario = {
      respond() {
        throw boom;
      },
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    server.start();

    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TmuxCommandError,
    );
  });

  it("correlates concurrent commands in FIFO order (each gets its own response)", async () => {
    const scenario: MockScenario = {
      respond: (command) => ({ kind: "ok", output: [`echo:${command}`] }),
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    server.start();

    const [a, b, c] = await Promise.all([
      client.execute("alpha"),
      client.execute("beta"),
      client.execute("gamma"),
    ]);
    expect(a.output).toEqual(["echo:alpha"]);
    expect(b.output).toEqual(["echo:beta"]);
    expect(c.output).toEqual(["echo:gamma"]);
  });

  it("lets the scenario answer an application command shaped like a sentinel", async () => {
    const command = "tmux-control-mode-js-sentinel-demo-2";
    const diagnostic = "scenario rejected the application command";
    const server = new MockTmuxServer({
      respond: (text) =>
        text === command
          ? { kind: "error", output: [diagnostic] }
          : { kind: "ok", output: [text] },
    });
    const client = new TmuxClient(server);
    server.start();

    await expect(client.execute("first")).resolves.toMatchObject({
      output: ["first"],
      success: true,
    });
    const rejected = client.execute(command);
    await expect(rejected).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(rejected).rejects.toMatchObject({
      response: { output: [diagnostic], success: false },
    });
    await expect(client.execute("last")).resolves.toMatchObject({
      output: ["last"],
      success: true,
    });
    expect(server.sentCommands).toEqual(["first", command, "last"]);
  });

  it("routes an emitted %output to an attached bytes sink", () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();

    const received: ChunkPayload[] = [];
    const sink: BytesSink = {
      write: (msg) =>
        received.push({ paneId: msg.paneId, data: msg.data.slice() }),
      end: () => {},
    };
    client.attachBytesSink(sink, { scope: serverScope });

    server.emitOutput(5, new Uint8Array([104, 105, 0x1b])); // "hi" + ESC

    expect(received).toHaveLength(1);
    expect(received[0].paneId).toBe(5);
    expect(received[0].data).toEqual(new Uint8Array([104, 105, 0x1b]));
  });

  it("a notification emitted mid-session surfaces as an event", () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    const events = collectEvents(client);
    server.start();

    server.emit({ type: "window-renamed", windowId: 2, name: "renamed" });

    expect(events).toContainEqual({
      type: "window-renamed",
      windowId: 2,
      name: "renamed",
    });
  });
});

// Each split is tmux 3.8a's, for a line of the same shape.
describe("MockTmuxServer splits a line into commands where tmux does", () => {
  // A mock that answers each command with its own text.
  function echoing(respond?: MockScenario["respond"]) {
    const server = new MockTmuxServer({
      respond: (command) =>
        respond?.(command) ?? { kind: "ok", output: [command] },
    });
    const client = new TmuxClient(server);
    server.start();
    return { server, client };
  }

  it.each([
    ["a #comment ; b", ["a"]],
    ["a#x ; b", ["a#x", "b"]],
    ["display-message -p 'a;b' ; c", ["display-message -p 'a;b'", "c"]],
    ['display-message -p "a\\";b" ; c', ['display-message -p "a\\";b"', "c"]],
    ["display-message -p a\\;b ; c", ["display-message -p a\\;b", "c"]],
    ["if-shell true { x ; y } ; z", ["if-shell true { x ; y }", "z"]],
    ["display-message -p a{b ; c", ["display-message -p a{b", "c"]],
    ["a ;", ["a"]],
  ])(
    "answers %j as %j, each command with its own block",
    async (line, commands) => {
      const { server, client } = echoing();
      const response = await client.execute(line);
      expect(server.sentCommands).toEqual(commands);
      expect(response.output).toEqual(commands);
    },
  );

  it("runs no command after the first that fails, though it lists them", () => {
    const { server, client } = echoing((command) =>
      command === "nosuch" ? { kind: "error", output: ["no"] } : undefined,
    );
    const outcomes: string[] = [];
    const request = (text: string): TmuxRequest => ({
      commands: [text as TmuxCommand],
      settle: (outcome) => outcomes.push(`${text} ${outcome.kind}`),
    });
    client.request([request("a"), request("nosuch"), request("c")]);
    expect(outcomes).toEqual(["a answered", "nosuch failed", "c not-run"]);
    expect(server.sentCommands).toEqual(["a", "nosuch", "c"]);
    // A reply to `c` would be one more than the line holds.
    expect(client.connectionState.status).toBe("ready");
  });

  it.each(["display-message -p a }", "if-shell true { a"])(
    "refuses %j, whose braces do not balance, whole with tmux's syntax error",
    async (line) => {
      const { server, client } = echoing();
      await expect(client.execute(line)).rejects.toThrow(
        "parse error: syntax error",
      );
      expect(server.sentCommands).toEqual([]);
    },
  );
});

describe("MockTmuxServer transport", () => {
  it("gives buffered startup and final data to the first reader before reporting close", () => {
    const server = new MockTmuxServer();
    const chunks: string[] = [];
    const closes: { end: TransportClose; wire: string }[] = [];
    const recordClose = (end: TransportClose) =>
      closes.push({ end, wire: chunks.join("") });

    server.onClose(recordClose);
    server.start();
    server.emit({ type: "window-add", windowId: 7 });
    expect(server.send("\n")).toEqual({ ok: true });
    server.onClose(recordClose);
    expect(closes).toEqual([]);

    server.onData((chunk) => chunks.push(chunk));
    server.onData(() => chunks.push("unexpected replay"));
    server.close();
    server.emit({ type: "window-add", windowId: 8 });
    expect(server.send("list-windows")).toMatchObject({
      ok: false,
      closing: true,
    });
    expect(server.sentCommands).toEqual([]);
    expect(chunks.join("")).toBe("%begin 0 1 0\n%end 0 1 0\n%window-add @7\n");
    expect(closes).toEqual([
      { end: { kind: "closed" }, wire: chunks.join("") },
      { end: { kind: "closed" }, wire: chunks.join("") },
    ]);
  });

  it("notifies a close-only subscriber and replays the outcome to a late subscriber", async () => {
    const server = new MockTmuxServer();
    const closes: TransportClose[] = [];
    const lateChunks: string[] = [];
    server.start();
    server.onClose((end) => closes.push(end));
    server.close();

    await Promise.resolve();
    expect(closes).toEqual([{ kind: "closed" }]);
    server.onClose((end) => closes.push(end));
    server.onData((chunk) => lateChunks.push(chunk));
    expect(closes).toEqual([{ kind: "closed" }, { kind: "closed" }]);
    expect(lateChunks).toEqual([]);
  });

  it("keeps the reply and correlation marker ahead of a reentrant write even when the reader throws", () => {
    const server = new MockTmuxServer({
      respond: (command) => ({ kind: "ok", output: [command] }),
    });
    server.start();
    const chunks: string[] = [];
    const fault = new Error("reader");
    const marker = "tmux-control-mode-js-sentinel-fixture-1";
    let nested: SendResult | undefined;
    server.onData((chunk) => {
      if (chunk !== "list-windows\n") return;
      nested = server.send("list-sessions");
      throw fault;
    });
    server.onData((chunk) => chunks.push(chunk));

    const errors = captureHostErrors(() => {
      expect(server.send(`list-windows\n${marker}\n`)).toEqual({ ok: true });
    });

    expect(nested).toEqual({ ok: true });
    expect(errors).toEqual([fault]);
    expect(chunks.join("")).toBe(
      "%begin 0 2 1\nlist-windows\n%end 0 2 1\n" +
        `%begin 0 3 1\nparse error: unknown command: ${marker}\n%error 0 3 1\n` +
        "%begin 0 4 1\nlist-sessions\n%end 0 4 1\n",
    );
    expect(server.sentCommands).toEqual(["list-windows", "list-sessions"]);
  });
});

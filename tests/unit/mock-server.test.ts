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
import { TmuxCommandError, TransportClosedError } from "../../src/errors.js";
import { serverScope } from "../../src/pane-output.js";
import type { BytesSink, ChunkPayload } from "../../src/pane-output.js";
import type { EmitterMessage } from "../../src/emitter.js";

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

  it("answers each command of a line with its own block, and runs none after the first that fails", async () => {
    const scenario: MockScenario = {
      respond: (command) =>
        command === "fail"
          ? { kind: "error", output: ["no such command"] }
          : { kind: "ok", output: [`echo:${command}`] },
    };
    const server = new MockTmuxServer(scenario);
    const client = new TmuxClient(server);
    server.start();
    const collected = collectEvents(client);
    const blocks = () =>
      collected.filter((event) => event.type === "begin").length;

    const both = await client.execute("alpha ; beta");
    expect(both.output).toEqual(["echo:alpha", "echo:beta"]);
    expect(blocks()).toBe(2);

    await expect(client.execute("gamma ; fail ; delta")).rejects.toThrow(
      "no such command",
    );
    expect(blocks()).toBe(4);
    expect(server.sentCommands).toEqual(["alpha", "beta", "gamma", "fail"]);
  });

  it("splits a line where tmux's lexer does: at no ';' quoted, braced or escaped, and at none between spaces alone", async () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();

    await client.execute(
      `display -p 'a;b' ; display -p "c\\";d" ; if 1 { display x ; display y } ; send-keys \\; ;  ; list-windows`,
    );
    expect(server.sentCommands).toEqual([
      "display -p 'a;b'",
      'display -p "c\\";d"',
      "if 1 { display x ; display y }",
      "send-keys \\;",
      "list-windows",
    ]);
  });

  it("answers a line whose braces do not balance with tmux's parse error, and runs none of it", async () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();

    await expect(client.execute("display x ; } ; display y")).rejects.toThrow(
      "parse error: syntax error",
    );
    await expect(client.execute("display { x")).rejects.toThrow(
      "parse error: syntax error",
    );
    expect(server.sentCommands).toEqual([]);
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

  it("a bare-newline detach ends the connection (transport close)", () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    const events = collectEvents(client);
    server.start();

    expect(client.detach()).toEqual({ ok: true }); // sends "\n"

    expect(events.some((e) => e.type === "exit")).toBe(true);
    expect(client.connectionState.status).toBe("closed");

    // A second detach is refused by the now-closed transport — the result
    // makes that observable instead of silently doing nothing.
    expect(client.detach()).toEqual({
      ok: false,
      reason: "transport closed",
      closing: true,
    });
  });

  it("a detach batched with a trailing command does not process the trailing command", () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();

    // One send() call carrying a bare-newline detach followed by another
    // command — the detach must end the batch, not just the connection.
    server.send("\nlist-windows\n");

    expect(server.sentCommands).not.toContain("list-windows");
    expect(client.connectionState.status).toBe("closed");
  });

  it("refuses sends after close with a typed result (no throw, no delivery)", () => {
    const server = new MockTmuxServer();
    new TmuxClient(server);
    server.start();
    server.close();

    expect(server.send("list-windows\n")).toEqual({
      ok: false,
      reason: "transport closed",
      closing: true,
    });
    expect(server.sentCommands).not.toContain("list-windows");
  });

  it("execute after transport close rejects with TransportClosedError instead of hanging", async () => {
    const server = new MockTmuxServer();
    const client = new TmuxClient(server);
    server.start();
    server.close();

    // Before the seam carried send failure, this promise never settled — the
    // entry sat in the FIFO waiting for a %begin that could never arrive.
    await expect(client.execute("list-windows")).rejects.toBeInstanceOf(
      TransportClosedError,
    );
    await expect(client.execute("list-windows")).rejects.toThrow(
      /transport closed/,
    );
  });
});

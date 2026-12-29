import { describe, it, expect } from "vitest";
import { attachLineSink, type LineEvent } from "../../src/line-sink.js";
import { DeliveryQueue } from "../../src/delivery-queue.js";
import {
  paneScope,
  windowScope,
  type ChunkPayload,
} from "../../src/pane-output.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import { TopologyRouter } from "../../src/topology-router.js";
import { captureHostErrors } from "./_helpers/host-errors.js";

function newRouter() {
  return new TopologyRouter(new DeliveryQueue(), () => {});
}

function out(paneId: number, bytes: number[] | Uint8Array): ChunkPayload {
  return {
    paneId,
    data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
  };
}

// Delay only the command reply. The real router chooses who gets each byte.
function holdListing() {
  let answer!: (response: CommandResponse) => void;
  let requested!: () => void;
  const sent = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const reply = new Promise<CommandResponse>((resolve) => {
    answer = resolve;
  });
  const commands: string[] = [];
  return {
    commands,
    sent,
    run(command: string) {
      commands.push(command);
      requested();
      return reply;
    },
    async release(...output: string[]) {
      answer({ output, success: true, commandNumber: 1, timestamp: 0 });
      await reply;
    },
  };
}

describe("attachLineSink (unit)", () => {
  it("delivers later lines and pane tails after callback failures and discards the interrupted tail", () => {
    const client = newRouter();
    const firstFailure = new Error("first line failed");
    const gapFailure = new Error("gap failed");
    const tailFailure = new Error("first final tail failed");
    const seen: (LineEvent | number | undefined)[] = [];
    const write = (paneId: number, text: string) =>
      client.dispatchBytes(out(paneId, Buffer.from(text)));
    const stop = attachLineSink(
      client,
      (event) => {
        seen.push(event);
        if (event.line === "first") throw firstFailure;
        if (event.paneId === 2) throw tailFailure;
      },
      {
        onGap(paneId) {
          seen.push(paneId);
          throw gapFailure;
        },
      },
    );

    const errors = captureHostErrors(() => {
      write(1, "first\nsecond\ninterrupted ");
      write(2, "first tail");
      write(3, "second tail");
      client.handleNotification({ type: "output-disabled", paneId: 1 });
      client.handleNotification({ type: "output-enabled", paneId: 1 });
      write(1, "resumed\n");
      client.onTransportClose();
      stop();
    });

    expect(seen).toEqual([
      { paneId: 1, line: "first" },
      { paneId: 1, line: "second" },
      1,
      { paneId: 1, line: "resumed" },
      { paneId: 2, line: "first tail" },
      { paneId: 3, line: "second tail" },
    ]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toBe(firstFailure);
    expect(errors[1]).toBe(gapFailure);
    expect(errors[2]).toBe(tailFailure);
  });

  it("reports breaks between lines and within a character", () => {
    const c = newRouter();
    const log: (string | number | undefined)[] = [];
    const stop = attachLineSink(c, (e) => log.push(e.line), {
      onGap: (id) => log.push(id),
    });
    c.dispatchBytes(out(1, Buffer.from("first\nbefore\n")));
    c.handleNotification({ type: "output-disabled", paneId: 1 });
    c.handleNotification({ type: "output-enabled", paneId: 1 });
    c.dispatchBytes(out(1, Buffer.from("suffix\nnext\npartial\xc3", "latin1")));
    c.dispatchBytes(out(2, Buffer.from("intact")));
    c.handleNotification({ type: "output-disabled", paneId: 1 });
    c.handleNotification({ type: "output-enabled", paneId: 1 });
    c.dispatchBytes(out(1, [0xa9, 10]));
    c.dispatchBytes(out(2, Buffer.from(" line\n")));
    c.handleNotification({ type: "output-disabled" });
    stop();
    expect(log).toEqual([
      "first",
      "before",
      1,
      "suffix",
      "next",
      1,
      "�",
      "intact line",
      undefined,
    ]);
  });
  it("delivers each reader's first observed suffix on attachment and after a gap", () => {
    const c = newRouter();
    const early: string[] = [];
    const late: string[] = [];
    const write = (id: number, s: string) =>
      c.dispatchBytes(out(id, Buffer.from(s)));
    const stopEarly = attachLineSink(c, (e) => early.push(e.line));
    write(1, "REA");
    const stopLate = attachLineSink(c, (e) => late.push(e.line));
    write(1, "DY\nint");
    write(2, "suffix\nother");
    write(1, "act\r\nprefix");
    c.handleNotification({ type: "output-disabled", paneId: 1 });
    c.handleNotification({ type: "output-enabled", paneId: 1 });
    write(1, "READY\nfresh\n");
    write(2, " pane\n");
    c.handleNotification({ type: "output-disabled" });
    write(2, "unknown\nok\ntail");
    expect(early).toEqual([
      "READY",
      "suffix",
      "intact",
      "READY",
      "fresh",
      "other pane",
      "unknown",
      "ok",
    ]);
    expect(late).toEqual([
      "DY",
      "suffix",
      "intact",
      "READY",
      "fresh",
      "other pane",
      "unknown",
      "ok",
    ]);
    stopEarly();
    stopLate();
    expect(early.at(-1)).toBe("tail");
    expect(late.at(-1)).toBe("tail");
  });
  it("LINE-10: emits one event per LF-terminated line, no trailing newline", () => {
    const client = newRouter();
    const events: { line: string; paneId: number }[] = [];
    attachLineSink(client, (e) => events.push({ ...e }), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("line one\nline two\n")));

    expect(events).toEqual([
      { line: "line one", paneId: 1 },
      { line: "line two", paneId: 1 },
    ]);
  });

  // LINE-11: cross-chunk line (split mid-line across two %output chunks)
  it("LINE-11: joins a line split across two chunks", () => {
    const client = newRouter();
    const events: { line: string; paneId: number }[] = [];
    attachLineSink(client, (e) => events.push({ ...e }), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("hello, ")));
    expect(events).toEqual([]); // no newline yet
    client.dispatchBytes(out(1, Buffer.from("world\n")));

    expect(events).toEqual([{ line: "hello, world", paneId: 1 }]);
  });

  // LINE-12: cross-chunk UTF-8 (4-byte emoji split across two chunks)
  it("LINE-12: streaming decoder joins a multi-byte UTF-8 sequence across chunks", () => {
    const client = newRouter();
    const events: { line: string; paneId: number }[] = [];
    attachLineSink(client, (e) => events.push({ ...e }), {
      scope: paneScope(1),
    });

    // U+1F4A9 PILE OF POO encodes as F0 9F 92 A9. Split the 4 bytes between
    // two chunks; a non-streaming decoder would emit U+FFFD on each side.
    const emoji = new TextEncoder().encode("\u{1F4A9}");
    expect(emoji.length).toBe(4);
    client.dispatchBytes(out(1, emoji.slice(0, 2)));
    client.dispatchBytes(out(1, emoji.slice(2)));
    client.dispatchBytes(out(1, Buffer.from("\n")));

    expect(events).toEqual([{ line: "\u{1F4A9}", paneId: 1 }]);
  });

  // LINE-15: cross-pane scope — paneId carried through dispatch
  it("LINE-15: serverScope receives lines tagged with their paneId", () => {
    const client = newRouter();
    const events: { line: string; paneId: number }[] = [];
    attachLineSink(client, (e) => events.push({ ...e }));

    client.dispatchBytes(out(1, Buffer.from("from-one\n")));
    client.dispatchBytes(out(2, Buffer.from("from-two\n")));

    expect(events).toEqual([
      { line: "from-one", paneId: 1 },
      { line: "from-two", paneId: 2 },
    ]);
  });

  // LINE-15b: separate decoders per pane (no cross-contamination)
  it("LINE-15b: per-pane decoders don't bleed UTF-8 state across panes", () => {
    const client = newRouter();
    const events: { line: string; paneId: number }[] = [];
    attachLineSink(client, (e) => events.push({ ...e }));

    // Pane 1 receives the first half of an emoji and never the rest. Pane 2
    // is unaffected — its own decoder is independent.
    const emoji = new TextEncoder().encode("\u{1F4A9}");
    client.dispatchBytes(out(1, emoji.slice(0, 2))); // pending in pane 1's decoder
    client.dispatchBytes(out(2, Buffer.from("clean\n"))); // pane 2's own decoder

    expect(events).toEqual([{ line: "clean", paneId: 2 }]);
  });

  // LINE-16: buffered tail flush on detach
  it("LINE-16: flushes a partial trailing line through the detaching consumer", () => {
    const client = newRouter();
    const events: string[] = [];
    const dispose = attachLineSink(client, (e) => events.push(e.line), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("partial")));
    expect(events).toEqual([]);
    dispose();

    expect(events).toEqual(["partial"]);
  });

  // LINE-17: no flush when buffer is empty
  it("LINE-17: no extra event when the buffer is empty on detach", () => {
    const client = newRouter();
    const events: string[] = [];
    const dispose = attachLineSink(client, (e) => events.push(e.line), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("\ncomplete\n")));
    expect(events).toEqual(["", "complete"]);
    dispose();

    expect(events).toEqual(["", "complete"]);
  });

  // LINE-18: detach during dispatch — snapshot protects co-consumers
  it("LINE-18: a consumer disposing inside its handler doesn't starve siblings", () => {
    const client = newRouter();
    const aLines: string[] = [];
    const bLines: string[] = [];

    let disposeA: () => void = () => undefined;
    disposeA = attachLineSink(
      client,
      (e) => {
        aLines.push(e.line);
        disposeA();
      },
      { scope: paneScope(1) },
    );
    attachLineSink(client, (e) => bLines.push(e.line), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("shared\n")));

    expect(aLines).toEqual(["shared"]);
    expect(bLines).toEqual(["shared"]);
  });

  // CRLF stripping — TTY output is \r\n
  it("strips a trailing CR so CRLF-terminated lines arrive bare", () => {
    const client = newRouter();
    const events: string[] = [];
    attachLineSink(client, (e) => events.push(e.line), {
      scope: paneScope(1),
    });

    client.dispatchBytes(out(1, Buffer.from("crlf\r\n")));
    expect(events).toEqual(["crlf"]);
  });
});

describe("independent reader histories", () => {
  it("starts a late pane reader inside a line and UTF-8 sequence", () => {
    const client = newRouter();
    const first: string[] = [];
    const late: string[] = [];
    const scope = paneScope(1);
    const stopFirst = attachLineSink(client, ({ line }) => first.push(line), {
      scope,
    });
    client.dispatchBytes(out(1, [...Buffer.from("prefix "), 0xc3]));

    const stopLate = attachLineSink(client, ({ line }) => late.push(line), {
      scope,
    });
    client.dispatchBytes(out(1, [0xa9, 0x0a, ...Buffer.from("tail")]));
    expect(first).toEqual(["prefix é"]);
    expect(late).toEqual(["�"]);

    stopFirst();
    expect(first).toEqual(["prefix é", "tail"]);
    expect(late).toEqual(["�"]);
    client.dispatchBytes(out(1, Buffer.from(" continued\nnext")));
    stopLate();
    stopFirst();
    stopLate();
    expect(first).toEqual(["prefix é", "tail"]);
    expect(late).toEqual(["�", "tail continued", "next"]);
  });

  it("replays only the bytes that arrived after each window reader attached", async () => {
    const client = newRouter();
    const listing = holdListing();
    const early: string[] = [];
    const late: string[] = [];
    const live: string[] = [];
    const scope = windowScope(3);
    attachLineSink(client, ({ line }) => live.push(line));
    const stopEarly = attachLineSink(client, ({ line }) => early.push(line), {
      scope,
    });
    client.onTransportReady(listing.run);
    client.dispatchBytes(out(1, [...Buffer.from("prefix "), 0xc3]));

    const stopLate = attachLineSink(client, ({ line }) => late.push(line), {
      scope,
    });
    client.dispatchBytes(
      out(1, [0xa9, 0x0d, 0x0d, 0x0a, ...Buffer.from("tail\r")]),
    );
    expect(early).toEqual([]);
    expect(late).toEqual([]);
    expect(live).toEqual(["prefix é\r"]);

    await listing.release("%1 @3 $2 0\r\r");

    expect(early).toEqual(["prefix é\r"]);
    expect(late).toEqual(["�\r"]);
    expect(live).toEqual(["prefix é\r"]);
    stopEarly();
    stopLate();
    client.onTransportClose();
    expect(early).toEqual(["prefix é\r", "tail\r"]);
    expect(late).toEqual(["�\r", "tail\r"]);
    expect(live).toEqual(["prefix é\r", "tail\r"]);
  });

  it("ends a missing pane after a delayed listing and keeps the other histories", async () => {
    const client = newRouter();
    const listing = holdListing();
    const lines: LineEvent[] = [];
    const gaps: (number | undefined)[] = [];
    const write = (paneId: number, line: string) =>
      client.dispatchBytes(out(paneId, Buffer.from(line)));
    const stop = attachLineSink(
      client,
      (event) => {
        lines.push(event);
        if (event.paneId === 1) write(2, " line\n");
      },
      { onGap: (paneId) => gaps.push(paneId) },
    );
    client.onTransportReady(listing.run);
    client.dispatchBytes(out(1, [...Buffer.from("last "), 0xc3]));
    write(3, "move");
    write(4, "an");
    expect(listing.commands).toEqual([]);

    client.handleNotification({ type: "window-close", windowId: 2 });
    await listing.sent;
    expect(listing.commands).toEqual([
      expect.stringContaining("list-panes -a "),
    ]);
    write(2, "new");
    write(4, "other");
    expect(lines).toEqual([]);

    // Pane 3 survives in another window. Pane 4 proved it still exists
    // after the listing was requested. Pane 2 arrived after that request.
    await listing.release("%3 @9 $1 0");

    expect(lines).toEqual([
      { paneId: 1, line: "last �" },
      { paneId: 2, line: "new line" },
    ]);
    write(3, "d\n");
    write(4, " pane\n");
    stop();
    expect(lines).toEqual([
      { paneId: 1, line: "last �" },
      { paneId: 2, line: "new line" },
      { paneId: 3, line: "moved" },
      { paneId: 4, line: "another pane" },
    ]);
    expect(gaps).toEqual([]);
  });

  it("stops the current and queued chunks on self-disposal and flushes an earlier pane tail", () => {
    const delivery = new DeliveryQueue();
    const client = new TopologyRouter(delivery, () => {});
    const stopped: LineEvent[] = [];
    const active: LineEvent[] = [];
    const stop = attachLineSink(client, (event) => {
      stopped.push(event);
      if (event.paneId === 1) stop();
    });
    const stopActive = attachLineSink(client, (event) => active.push(event));
    client.dispatchBytes(out(2, Buffer.from("accepted tail")));
    delivery.step(() => {
      client.dispatchBytes(out(1, Buffer.from("first\nsecond\nunread tail")));
      client.dispatchBytes(out(1, Buffer.from(" completed\n")));
    });
    stopActive();

    expect(stopped).toEqual([
      { paneId: 1, line: "first" },
      { paneId: 2, line: "accepted tail" },
    ]);
    expect(active).toEqual([
      { paneId: 1, line: "first" },
      { paneId: 1, line: "second" },
      { paneId: 1, line: "unread tail completed" },
      { paneId: 2, line: "accepted tail" },
    ]);
  });
});

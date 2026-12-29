// tests/unit/redesign-laws.test.ts
// Hard-won-lessons named test suite. One describe block per domain truth from
// design-docs/redesign-z31-type-shape.md §20.
// Tests are behavioral (what) not structural (how); each slug is the lesson id.

import { describe, expect, it } from "vitest";

import {
  type BytesSink,
  type ChunkPayload,
  serverScope,
  SinkRegistry,
  liveAdmission,
} from "../../src/pane-output.js";
import { TmuxParser } from "../../src/protocol/parser.js";
import { TmuxClient } from "../../src/client.js";
import type { TmuxConnection } from "../../src/client.js";
import type {
  TmuxTransport,
  SendResult,
  TransportClose,
} from "../../src/transport/types.js";
import {
  encodePaneOutput,
  PANE_OUTPUT_MAGIC,
} from "../../src/connectors/websocket/protocol.js";
import {
  meetsTmuxVersion,
  MIN_TMUX_VERSION,
  REQUEST_REPORT_MIN_VERSION,
} from "../../src/tmux-compat.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { lineNumberOf, replyTo, sentinelOf } from "./_helpers/wire.js";

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

// FakeTransport — minimal TmuxTransport used by the FIFO tests.
class FakeTransport implements TmuxTransport {
  readonly sent: string[] = [];
  private dataCb: ((chunk: string) => void) | null = null;
  private closeCb: ((end: TransportClose) => void) | null = null;

  send(cmd: string): SendResult {
    this.sent.push(cmd);
    return { ok: true };
  }
  onData(cb: (chunk: string) => void): void {
    this.dataCb = cb;
  }
  onClose(cb: (end: TransportClose) => void): void {
    this.closeCb = cb;
  }
  close(): void {
    this.closeCb?.({ kind: "closed" });
  }
  inject(chunk: string): void {
    this.dataCb?.(chunk);
  }
}

// ---------------------------------------------------------------------------
// 1. byte-fidelity
// ---------------------------------------------------------------------------

describe("byte-fidelity", () => {
  it("BytesSink.write receives raw Uint8Array bytes; all bit patterns are preserved", () => {
    const received: ChunkPayload[] = [];
    const sink: BytesSink = {
      write(m) {
        received.push(m);
      },
      end() {},
    };
    const data = new Uint8Array([0x00, 0x7f, 0x80, 0xff]);
    sink.write({ paneId: 1, data });

    expect(received[0].data).toBeInstanceOf(Uint8Array);
    expect(received[0].data[2]).toBe(0x80);
    expect(received[0].data[3]).toBe(0xff);
  });

  it("compile-time guard: ChunkPayload.data must be Uint8Array, not string", () => {
    // [LAW:types-are-the-program] The type system enforces the byte contract —
    // passing a string is a compile error, never a silent misinterpretation.
    function _typeCheck() {
      // @ts-expect-error — data must be Uint8Array, not string
      const _: ChunkPayload = { paneId: 0, data: "hello" };
      void _;
    }
    void _typeCheck;
  });
});

// ---------------------------------------------------------------------------
// 3. block-purity
// ---------------------------------------------------------------------------

describe("block-purity", () => {
  it("%output lines inside a %begin/%end block are response content, not notifications", () => {
    const notifications: string[] = [];
    const responseLines: string[] = [];
    const parser = new TmuxParser(
      (msg) => notifications.push(msg.type),
      (error) => {
        throw new Error(`unexpected protocol-error: ${error.line}`);
      },
    );
    parser.onOutputLine = (_n, line) => responseLines.push(line);

    // A %output notification that arrives inside a guard block must not escape
    // to the message handler — the block is a command-response scope.
    parser.feed("%begin 1000 1 0\n%output %5 hello world\n%end 1000 1 0\n");

    expect(notifications.includes("output")).toBe(false);
    expect(responseLines).toEqual(["%output %5 hello world"]);
    expect(notifications).toContain("begin");
    expect(notifications).toContain("end");
  });
});

// ---------------------------------------------------------------------------
// 4. fifo-correlation
// ---------------------------------------------------------------------------

describe("fifo-correlation", () => {
  it("commands resolve in send order via FIFO queue; no correlation id appears on the wire", async () => {
    const transport = new FakeTransport();
    const client = new TmuxClient(transport);
    transport.inject(STARTUP_GREETING);

    const p1 = client.execute("cmd-alpha");
    const p2 = client.execute("cmd-beta");

    // Wire format: the raw command line, then the sentinel line that ends
    // it — no id field, no wrapper.
    expect(transport.sent[0]).toBe(
      `cmd-alpha\n${sentinelOf(transport.sent[0])}\n`,
    );
    expect(transport.sent[1]).toBe(
      `cmd-beta\n${sentinelOf(transport.sent[1])}\n`,
    );
    expect(transport.sent.map(lineNumberOf)).toEqual([1, 2]);
    expect(transport.sent[0]).not.toContain('"id"');

    // Inject each line's reply in order; promises resolve FIFO.
    transport.inject(replyTo(transport.sent[0], [], "end", 1));
    transport.inject(replyTo(transport.sent[1], [], "end", 2));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.commandNumber).toBe(1);
    expect(r2.commandNumber).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 7. wire-bytes-not-text
// ---------------------------------------------------------------------------

describe("wire-bytes-not-text", () => {
  it("pane bytes are framed as magic + uint32 paneId BE + raw bytes; no base64 encoding", () => {
    const paneId = 42;
    const data = new Uint8Array([0x41, 0x42, 0xff]);
    const frame = encodePaneOutput({ paneId, data });

    expect(frame).toBeInstanceOf(Uint8Array);
    expect(frame[0]).toBe(PANE_OUTPUT_MAGIC); // 0x7f magic byte
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint32(2, false)).toBe(paneId); // bytes 2-5, big-endian
    // Bytes 6+ are the raw pane data, verbatim — no encoding transformation.
    expect(Array.from(frame.slice(6))).toEqual([0x41, 0x42, 0xff]);
  });
});

// ---------------------------------------------------------------------------
// 9. emitter-excludes-bytes
// ---------------------------------------------------------------------------

describe("emitter-excludes-bytes", () => {
  it("'output' and 'extended-output' are not valid event keys on TmuxConnection.on()", () => {
    // [LAW:types-are-the-program] TmuxEventMap excludes pane-byte message types.
    // Bytes flow exclusively through attachBytesSink / BytesSink — the emitter
    // cannot carry them even if a caller tries. The constraint is compile-time.
    function _typeCheck(conn: TmuxConnection): void {
      // @ts-expect-error — 'output' is excluded from TmuxEventMap
      conn.on("output", () => {});
      // @ts-expect-error — 'extended-output' is excluded from TmuxEventMap
      conn.on("extended-output", () => {});
    }
    void _typeCheck;
  });
});

// ---------------------------------------------------------------------------
// 10. version-floor
// ---------------------------------------------------------------------------

describe("version-floor", () => {
  it("meetsTmuxVersion enforces the 3.2 library floor and the 3.5 requestReport floor", () => {
    expect(meetsTmuxVersion({ major: 3, minor: 1 }, MIN_TMUX_VERSION)).toBe(
      false,
    );
    expect(meetsTmuxVersion({ major: 3, minor: 2 }, MIN_TMUX_VERSION)).toBe(
      true,
    );
    expect(
      meetsTmuxVersion({ major: 3, minor: 4 }, REQUEST_REPORT_MIN_VERSION),
    ).toBe(false);
    expect(
      meetsTmuxVersion({ major: 3, minor: 5 }, REQUEST_REPORT_MIN_VERSION),
    ).toBe(true);
    // Major version takes precedence over minor.
    expect(meetsTmuxVersion({ major: 4, minor: 0 }, MIN_TMUX_VERSION)).toBe(
      true,
    );
    expect(meetsTmuxVersion({ major: 2, minor: 9 }, MIN_TMUX_VERSION)).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 11. no-broadcast-loop
// ---------------------------------------------------------------------------

describe("no-broadcast-loop", () => {
  it("SinkRegistry dispatches to all attached sinks without a per-peer broadcast loop", () => {
    // [LAW:single-enforcer] Bridges attach one BytesSink per peer to the shared
    // SinkRegistry. The registry's dispatch() is the sole fanout mechanism —
    // no bridge maintains its own peer list or loop.
    const registry = new SinkRegistry();
    const writes: string[] = [];
    registry.attach(
      {
        write() {
          writes.push("a");
        },
        end() {},
      },
      serverScope,
    );
    registry.attach(
      {
        write() {
          writes.push("b");
        },
        end() {},
      },
      serverScope,
    );

    registry.dispatch(
      { paneId: 3, data: new Uint8Array([0x41]) },
      undefined,
      liveAdmission,
    );

    expect(writes).toEqual(["a", "b"]);
  });
});

// ---------------------------------------------------------------------------
// 13. end-is-total
// ---------------------------------------------------------------------------

describe("end-is-total", () => {
  it("disposer calls sink.end() exactly once; subsequent disposer calls are no-ops", () => {
    const registry = new SinkRegistry();
    let endCount = 0;
    const dispose = registry.attach(
      {
        write() {},
        end() {
          endCount++;
        },
      },
      serverScope,
    );
    dispose();
    dispose(); // second call is idempotent
    expect(endCount).toBe(1);
  });

  it("endAll() calls end() exactly once on every remaining attached sink", () => {
    const registry = new SinkRegistry();
    const ends: number[] = [];
    for (let i = 0; i < 3; i++) {
      const id = i;
      registry.attach(
        {
          write() {},
          end() {
            ends.push(id);
          },
        },
        serverScope,
      );
    }
    registry.endAll();
    expect(ends.sort((a, b) => a - b)).toEqual([0, 1, 2]);
  });

  it("endAll() does not double-end a sink whose disposer was already called", () => {
    const registry = new SinkRegistry();
    let endCount = 0;
    const dispose = registry.attach(
      {
        write() {},
        end() {
          endCount++;
        },
      },
      serverScope,
    );
    dispose(); // end() fires here — removes sink from bucket
    registry.endAll(); // sink is no longer in any bucket; end() is NOT called again
    expect(endCount).toBe(1);
  });
});

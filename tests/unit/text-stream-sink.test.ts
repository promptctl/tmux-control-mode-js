// tests/unit/text-stream-sink.test.ts
// Behavior-level tests for createTextStreamSink — the streaming UTF-8
// decoder sink. Tests assert the contract: chunk-boundary multi-byte
// sequences decode correctly, each factory call produces an independent
// decoder, and end() flushes any held tail.
//
// [LAW:behavior-not-structure] These tests assert what the contract
// promises (correct streaming decode, per-instance state isolation,
// terminal flush behavior), not how the decoder is wired internally.

import { describe, expect, it } from "vitest";

import { TopologyRouter } from "../../src/topology-router.js";
import { DeliveryQueue } from "../../src/delivery-queue.js";
import { paneScope } from "../../src/pane-output.js";
import { createTextStreamSink } from "../../src/sinks/text-stream.js";
import type { PaneOutputMessage } from "../../src/protocol/types.js";

function msg(data: Uint8Array, paneId = 0): PaneOutputMessage {
  return { type: "output", paneId, data };
}

describe("createTextStreamSink", () => {
  it("resets a forwarded decoder before final flush without calling cancelled listeners", () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => {});
    const text: string[] = [];
    router.attachBytesSink(
      {
        write() {},
        gap() {
          stop();
        },
        end() {},
      },
      { scope: paneScope(0) },
    );
    const sink = createTextStreamSink((chunk) => text.push(chunk));
    const stop = router.attachBytesSink(
      {
        ...sink,
        end: () => sink.end(),
        gap() {
          text.push("cancelled");
        },
      },
      { scope: paneScope(0) },
    );
    router.dispatchBytes(msg(new Uint8Array([0xc3])));
    router.handleNotification({ type: "pause", paneId: 0 });
    expect(text).toEqual(["", ""]);
  });

  it("decodes a multi-byte UTF-8 sequence split across chunks", () => {
    // 'é' is U+00E9 → UTF-8 [0xC3, 0xA9]. A non-streaming decoder per
    // chunk emits '�' for each half; the streaming decoder carries
    // the leading byte across the call and resolves on the second.
    const emissions: string[] = [];
    const sink = createTextStreamSink((text) => emissions.push(text));

    sink.write(msg(new Uint8Array([0xc3])));
    sink.write(msg(new Uint8Array([0xa9])));

    expect(emissions).toEqual(["", "é"]);
  });

  it("cannot finish a UTF-8 character across a pause, while another pane can", () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => {});
    const seen = [[], []] as string[][];
    for (const [id, texts] of seen.entries()) {
      router.attachBytesSink(
        createTextStreamSink((text) => texts.push(text)),
        { scope: paneScope(id) },
      );
      router.dispatchBytes(msg(Uint8Array.of(0xc3), id));
    }
    router.handleNotification({ type: "pause", paneId: 0 });
    router.handleNotification({ type: "continue", paneId: 0 });
    for (const id of seen.keys())
      router.dispatchBytes(msg(Uint8Array.of(0xa9), id));
    expect(seen).toEqual([
      ["", "�"],
      ["", "é"],
    ]);
  });

  it("keeps independent characters in one server reader and flushes only uninterrupted tails", () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => {});
    const seen: string[] = [];
    const stop = router.attachBytesSink(
      createTextStreamSink((text) => seen.push(text)),
    );

    router.dispatchBytes(msg(Uint8Array.of(0xc3), 1));
    router.dispatchBytes(msg(Uint8Array.of(0xe2), 2));
    router.dispatchBytes(msg(Uint8Array.of(0xa9), 1));
    router.dispatchBytes(msg(Uint8Array.of(0x82, 0xac), 2));
    expect(seen).toEqual(["", "", "é", "€"]);

    router.dispatchBytes(msg(Uint8Array.of(0xc3), 1));
    router.dispatchBytes(msg(Uint8Array.of(0xc3), 2));
    router.handleNotification({ type: "pause", paneId: 1 });
    stop();
    stop();
    expect(seen).toEqual(["", "", "é", "€", "", "", "�"]);
  });

  it("treats each factory call as an independent decoder", () => {
    // Each sink gets one half of what would be a valid multi-byte
    // sequence if they shared a decoder. With independent decoders,
    // sink A holds [0xC3] in stream state and sink B sees [0xA9] as
    // an orphan continuation byte — replacement character immediately.
    const a: string[] = [];
    const b: string[] = [];
    const sinkA = createTextStreamSink((text) => a.push(text));
    const sinkB = createTextStreamSink((text) => b.push(text));

    sinkA.write(msg(new Uint8Array([0xc3])));
    sinkB.write(msg(new Uint8Array([0xa9])));

    expect(a).toEqual([""]);
    expect(b).toEqual(["�"]);

    sinkA.end?.();
    sinkB.end?.();

    expect(a).toEqual(["", "�"]);
    expect(b).toEqual(["�", ""]);
  });

  it("flushes a trailing partial multi-byte sequence on end()", () => {
    const emissions: string[] = [];
    const sink = createTextStreamSink((text) => emissions.push(text));

    sink.write(msg(new Uint8Array([0xc3]))); // leading byte of 'é', no completion
    sink.end?.();

    expect(emissions).toEqual(["", "�"]);
  });
});

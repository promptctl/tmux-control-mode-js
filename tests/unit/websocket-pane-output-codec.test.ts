// tests/unit/websocket-pane-output-codec.test.ts
// The pane-output binary frame codec (`encodePaneOutput` / `decodePaneOutput`).
//
// What the contract promises:
//   - The encoder and decoder accept exactly the same frame set: every chunk
//     the encoder writes decodes back to the same paneId and bytes, and every
//     frame the encoder cannot write is rejected with BridgeProtocolError.
//
// [LAW:one-source-of-truth] The round trip proves every frame the encoder
//   writes is read back; the flags-byte sweep proves the decoder reads nothing
//   more. A decoder variant with no encoder fails the sweep.

import { describe, expect, it } from "vitest";

import {
  BridgeProtocolError,
  decodePaneOutput,
  encodePaneOutput,
} from "../../src/connectors/websocket/protocol.js";

describe("pane-output frame codec", () => {
  it.each([
    { name: "typical bytes", paneId: 42, data: [0x00, 0x7f, 0x80, 0xff] },
    { name: "empty data", paneId: 1, data: [] },
    { name: "paneId 0", paneId: 0, data: [0x61] },
    { name: "max uint32 paneId", paneId: 0xffffffff, data: [0x61] },
  ])("round-trips $name", ({ paneId, data }) => {
    const decoded = decodePaneOutput(
      encodePaneOutput({ paneId, data: new Uint8Array(data) }),
    );
    expect(decoded).toEqual({
      type: "output",
      paneId,
      data: new Uint8Array(data),
    });
  });

  it.each([-1, 0x100000000])(
    "refuses to encode invalid pane ID %s",
    (paneId) => {
      expect(() =>
        encodePaneOutput({ paneId, data: new Uint8Array() }),
      ).toThrow(RangeError);
    },
  );

  it.each([0, 1536, Number.MAX_SAFE_INTEGER])(
    "round-trips extended age %s without changing the pane bytes",
    (age) => {
      const data = new Uint8Array([0, 0x7f, 0xff]);
      const encoded = encodePaneOutput({ paneId: 7, data, age });
      expect(decodePaneOutput(encoded)).toEqual({
        type: "extended-output",
        paneId: 7,
        data,
        age,
      });
    },
  );

  it.each([-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "refuses to encode invalid age %s",
    (age) => {
      expect(() =>
        encodePaneOutput({ paneId: 7, data: new Uint8Array(), age }),
      ).toThrow(RangeError);
    },
  );

  it("rejects an extended frame whose age is outside tmux's numeric range", () => {
    const frame = encodePaneOutput({
      paneId: 7,
      data: new Uint8Array(),
      age: Number.MAX_SAFE_INTEGER,
    });
    new DataView(frame.buffer).setBigUint64(
      6,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    );
    expect(() => decodePaneOutput(frame)).toThrow(BridgeProtocolError);
  });

  it("rejects reserved flag bits even when the rest is a valid extended frame", () => {
    const frame = encodePaneOutput({
      paneId: 1,
      data: new Uint8Array([0x61]),
      age: 0,
    });
    for (let flags = 2; flags <= 0xff; flags++) {
      frame[1] = flags;
      expect(() => decodePaneOutput(frame)).toThrow(BridgeProtocolError);
    }
  });

  it.each([undefined, 0])(
    "rejects the frame (age %s) if shorter than its header",
    (age) => {
      const frame = encodePaneOutput({
        paneId: 1,
        data: new Uint8Array(),
        age,
      });
      expect(() => decodePaneOutput(frame.subarray(0, -1))).toThrow(
        BridgeProtocolError,
      );
    },
  );

  it("rejects a frame with the wrong magic byte", () => {
    const frame = encodePaneOutput({ paneId: 1, data: new Uint8Array() });
    frame[0] = 0x7e;
    expect(() => decodePaneOutput(frame)).toThrow(BridgeProtocolError);
  });
});

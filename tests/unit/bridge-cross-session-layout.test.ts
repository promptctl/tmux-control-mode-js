// tests/unit/bridge-cross-session-layout.test.ts
// The bridge's per-peer cross-session layout coverage: the shared client holds
// one relay reference per enabled peer, and event routing follows that set.

import { describe, it, expect, vi } from "vitest";

import { TmuxClient } from "../../src/client.js";
import { TmuxCommandError } from "../../src/errors.js";
import type { BridgeError } from "../../src/connectors/errors.js";
import { deferred } from "../helpers/deferred.js";
import type { TmuxTransport } from "../../src/transport/types.js";
import {
  createBridgeConnection,
  type BridgeConnection,
} from "../../src/connectors/bridge-connection.js";
import type { Peer } from "../../src/connectors/bridge-peer.js";
import { dispatchBridgeRequest } from "../../src/connectors/bridge-dispatch.js";
import { parseRpcRequest, RpcError } from "../../src/connectors/rpc.js";
import {
  releaseCrossSessionLayout,
  type CrossSessionLayoutChangeMessage,
} from "../../src/cross-session-layout.js";
import type { EmitterMessage } from "../../src/emitter.js";
import { windowLayoutFields } from "../../src/protocol/layout.js";

function makeBridge(forwardsLifecycle = false) {
  const releaseError = deferred<BridgeError>();
  const transport: TmuxTransport = {
    send: () => ({ ok: true }),
    onData() {},
    onClose() {},
    close() {},
  };
  const client = new TmuxClient(transport);
  const enable = vi
    .spyOn(client, "enableCrossSessionLayoutChange")
    .mockResolvedValue(undefined);
  const disable = vi
    .spyOn(client, "disableCrossSessionLayoutChange")
    .mockResolvedValue(undefined);
  const release = vi
    .spyOn(client, releaseCrossSessionLayout)
    .mockResolvedValue(undefined);
  const bridge = createBridgeConnection({
    client,
    forwardsLifecycle,
    reportResumeFailure: () => undefined,
    reportCoverageReleaseFailure: releaseError.resolve,
  });
  return {
    client,
    bridge,
    enable,
    disable,
    release,
    releaseError: releaseError.promise,
  };
}

function delivers(
  bridge: BridgeConnection,
  peer: Peer,
  msg: EmitterMessage,
): boolean {
  return bridge.deliversTo(peer, bridge.routeEvent(msg));
}

const change: CrossSessionLayoutChangeMessage = {
  type: "cross-session-layout-change",
  sessionId: 1,
  windowId: 7,
  ...windowLayoutFields("b25d,80x24,0,0,0", "b25d,80x24,0,0,0", "*"),
};

const relayFrame: EmitterMessage = {
  type: "subscription-changed",
  name: "ttcmjs-cross-session-layout",
  sessionId: 1,
  windowId: 0,
  windowIndex: 0,
  paneId: 0,
  value: "1:@7,",
} as EmitterMessage;

describe("BridgeConnection — cross-session layout coverage", () => {
  it("holds one client reference per peer with enables outstanding, counted per call", async () => {
    const { bridge, enable, disable } = makeBridge();
    const a = bridge.registerPeer();
    const b = bridge.registerPeer();
    await bridge.enableCrossSessionLayoutForPeer(a);
    await bridge.enableCrossSessionLayoutForPeer(a);
    await bridge.enableCrossSessionLayoutForPeer(b);
    expect(enable).toHaveBeenCalledTimes(2);

    // Like TmuxClient: two enables need two disables.
    await bridge.disableCrossSessionLayoutForPeer(a);
    expect(disable).not.toHaveBeenCalled();
    expect(delivers(bridge, a, change)).toBe(true);
    await bridge.disableCrossSessionLayoutForPeer(a);
    expect(disable).toHaveBeenCalledTimes(1);
    expect(delivers(bridge, a, change)).toBe(false);
    // A surplus disable is a no-op.
    await bridge.disableCrossSessionLayoutForPeer(a);
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it("routes lifecycle events only on transports that forward them, reply-stream reports on every transport, and topology-error nowhere", () => {
    const lifecycle = [
      { type: "reconnected" },
      { type: "connection-state", state: { status: "ready" } },
    ] as EmitterMessage[];
    const replyStream = [
      {
        type: "protocol-error",
        kind: "terminator",
        commandNumber: 3,
        line: "%end 1",
      },
      {
        type: "unsolicited-response",
        response: { commandNumber: 4, timestamp: 1, output: [], success: true },
      },
    ] as EmitterMessage[];
    const topology: EmitterMessage = {
      type: "topology-error",
      error: Object.assign(new Error("bootstrap failed"), {
        kind: "bootstrap" as const,
      }),
    };
    for (const forwards of [false, true]) {
      const { bridge } = makeBridge(forwards);
      const peer = bridge.registerPeer();
      for (const msg of lifecycle)
        expect(delivers(bridge, peer, msg)).toBe(forwards);
      for (const msg of replyStream)
        expect(delivers(bridge, peer, msg)).toBe(true);
      expect(delivers(bridge, peer, topology)).toBe(false);
    }
  });

  it("routes decoded events only to enabled peers and the relay's raw frames to none", async () => {
    const { bridge } = makeBridge();
    const on = bridge.registerPeer();
    const off = bridge.registerPeer();
    await bridge.enableCrossSessionLayoutForPeer(on);

    expect(delivers(bridge, on, change)).toBe(true);
    expect(delivers(bridge, off, change)).toBe(false);
    expect(delivers(bridge, on, relayFrame)).toBe(false);
    expect(delivers(bridge, off, relayFrame)).toBe(false);
    const ordinary = { ...relayFrame, name: "mine" } as EmitterMessage;
    expect(delivers(bridge, off, ordinary)).toBe(true);

    await bridge.disableCrossSessionLayoutForPeer(on);
    expect(delivers(bridge, on, change)).toBe(false);
  });

  it("enable/disable over RPC route through the peer's ledger and answer null", async () => {
    const { client, bridge, enable, disable } = makeBridge();
    const peer = bridge.registerPeer();
    const call = (method: string) =>
      dispatchBridgeRequest(
        bridge,
        client,
        peer,
        parseRpcRequest({ method, args: [] }),
      );
    expect(await call("enableCrossSessionLayoutChange")).toEqual({
      kind: "ok",
      response: null,
    });
    expect(delivers(bridge, peer, change)).toBe(true);
    expect(await call("disableCrossSessionLayoutChange")).toEqual({
      kind: "ok",
      response: null,
    });
    expect(enable).toHaveBeenCalledTimes(1);
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it("a peer cannot subscribe or unsubscribe the relay's reserved name", () => {
    for (const req of [
      {
        method: "subscribeRaw",
        args: ["ttcmjs-cross-session-layout", "", "#{x}"],
      },
      { method: "unsubscribe", args: ["ttcmjs-cross-session-layout"] },
    ]) {
      expect(() => parseRpcRequest(req)).toThrow(RpcError);
      expect(() => parseRpcRequest(req)).toThrow(/reserved/);
    }
  });

  it("routes the first report while enable is pending and stops routing at departure", async () => {
    const { bridge, enable, release } = makeBridge();
    const peer = bridge.registerPeer();
    const other = bridge.registerPeer();
    const started = deferred<undefined>();
    const finish = deferred<undefined>();
    const released = deferred<undefined>();
    enable.mockImplementationOnce(() => {
      started.resolve(undefined);
      return finish.promise;
    });
    release.mockImplementationOnce(async () => released.resolve(undefined));
    const enabling = expect(
      bridge.enableCrossSessionLayoutForPeer(peer),
    ).rejects.toMatchObject({ code: "BRIDGE_CLOSED" });

    await started.promise;
    const firstReport = {
      type: "cross-session-layout-uncovered",
      windowIds: [],
    } as const;
    expect(delivers(bridge, peer, firstReport)).toBe(true);
    expect(delivers(bridge, other, firstReport)).toBe(false);
    bridge.removePeer(peer);
    expect(delivers(bridge, peer, firstReport)).toBe(false);
    expect(release).not.toHaveBeenCalled();
    await expect(
      bridge.enableCrossSessionLayoutForPeer(peer),
    ).rejects.toMatchObject({ code: "BRIDGE_CLOSED" });

    finish.resolve(undefined);
    await Promise.all([enabling, released.promise]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("applies a disable after a failed enable before a later acquire", async () => {
    const { bridge, enable, disable } = makeBridge();
    const peer = bridge.registerPeer();
    const started = deferred<undefined>();
    const finish = deferred<undefined>();
    enable.mockImplementationOnce(() => {
      started.resolve(undefined);
      return finish.promise;
    });

    const first = expect(
      bridge.enableCrossSessionLayoutForPeer(peer),
    ).rejects.toThrow("refused");
    await started.promise;
    const pairedDisable = bridge.disableCrossSessionLayoutForPeer(peer);
    const next = bridge.enableCrossSessionLayoutForPeer(peer);
    finish.reject(new Error("refused"));
    await Promise.all([first, pairedDisable, next]);

    expect(enable).toHaveBeenCalledTimes(2);
    expect(disable).not.toHaveBeenCalled();
    expect(delivers(bridge, peer, change)).toBe(true);
    await bridge.disableCrossSessionLayoutForPeer(peer);
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it("keeps coverage after an explicit disable is refused and retries that release", async () => {
    const { bridge, disable } = makeBridge();
    const peer = bridge.registerPeer();
    await bridge.enableCrossSessionLayoutForPeer(peer);
    disable.mockRejectedValueOnce(new Error("tmux refused"));

    await expect(bridge.disableCrossSessionLayoutForPeer(peer)).rejects.toThrow(
      "tmux refused",
    );
    expect(delivers(bridge, peer, change)).toBe(true);
    await bridge.disableCrossSessionLayoutForPeer(peer);
    expect(disable).toHaveBeenCalledTimes(2);
    expect(delivers(bridge, peer, change)).toBe(false);
  });

  it("reports a refused departure without affecting surviving peers", async () => {
    const { bridge, release, releaseError } = makeBridge();
    const departed = bridge.registerPeer();
    const other = bridge.registerPeer();
    await bridge.enableCrossSessionLayoutForPeer(departed);
    await bridge.enableCrossSessionLayoutForPeer(other);
    release.mockRejectedValueOnce(
      new TmuxCommandError({
        success: false,
        commandNumber: 1,
        timestamp: 1,
        output: ["refused cleanup"],
      }),
    );

    bridge.removePeer(departed);
    expect(delivers(bridge, departed, change)).toBe(false);
    expect(delivers(bridge, other, change)).toBe(true);
    expect((await releaseError).toPayload()).toMatchObject({
      code: "TMUX_ERROR",
      message: expect.stringContaining("refused cleanup"),
    });
    expect(release).toHaveBeenCalledTimes(1);
  });
});

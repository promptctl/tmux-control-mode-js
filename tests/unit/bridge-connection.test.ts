// tests/unit/bridge-connection.test.ts
// Unit tests for the shared BridgeConnection helper that pin behavior both
// transports rely on. The helper is shared between electron/main.ts and
// websocket/server.ts, so any race here surfaces in both bridges — testing
// it directly (without a transport in front) keeps assertion shape tight.

import { describe, it, expect } from "vitest";

import { TmuxClient } from "../../src/client.js";
import type { TmuxTransport } from "../../src/transport/types.js";
import {
  createBridgeConnection,
  type ResumeFailure,
} from "../../src/connectors/bridge-connection.js";
import { BridgeError } from "../../src/connectors/errors.js";
import { dispatchBridgeRequest } from "../../src/connectors/bridge-dispatch.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { replyTo, sentinelBlock } from "./_helpers/wire.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeTransport {
  readonly transport: TmuxTransport;
  readonly sent: string[];
  feed(chunk: string): void;
}

function createFakeTransport(): FakeTransport {
  let dataCb: ((chunk: string) => void) | null = null;
  let closeCb: ((reason?: string) => void) | null = null;
  const sent: string[] = [];
  const transport: TmuxTransport = {
    send(cmd) {
      sent.push(cmd);
      return { ok: true };
    },
    onData(cb) {
      dataCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    close() {
      closeCb?.("closed");
    },
  };
  return {
    transport,
    sent,
    feed(chunk) {
      dataCb?.(chunk);
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("BridgeConnection — peer lifecycle", () => {
  it("closes admission, routing and existing size handles when disposed", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: true,
      reportResumeFailure: () => {},
      reportCoverageReleaseFailure: () => {},
    });
    const peer = bridge.registerPeer();
    const other = bridge.registerPeer();
    const sizes = bridge.sizeOf(peer);
    const route = bridge.routeEvent({ type: "reconnected" });
    expect(bridge.deliversTo(peer, route)).toBe(true);

    const { dispose } = bridge;
    dispose();
    dispose();
    bridge.removePeer(peer);

    expect(bridge.deliversTo(peer, route)).toBe(false);
    expect(bridge.deliversTo(other, route)).toBe(false);
    expect(() => bridge.registerPeer()).toThrow(BridgeError);
    expect(() => bridge.sizeOf(peer)).toThrow(BridgeError);
    await expect(sizes.setSize(80, 24)).rejects.toMatchObject({
      code: "BRIDGE_CLOSED",
    });
    await expect(
      bridge.subscribeForPeer(peer, "focus", "", "#{pane_id}"),
    ).rejects.toMatchObject({ code: "BRIDGE_CLOSED" });
    expect(
      await dispatchBridgeRequest(bridge, client, other, {
        method: "execute",
        args: ["display-message -p live"],
      }),
    ).toMatchObject({
      kind: "bridge-error",
      error: { code: "BRIDGE_CLOSED" },
    });
    bridge.accountOutput(other, 1, 1_000_000);
    expect(t.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Resume (Continue) failure handling — kwv.2
//
// Regression guard for the strand where maybeResume deleted the pane from the
// ledger BEFORE the Continue settled and swallowed every rejection: a transient
// failure on a LIVE pane left it paused in tmux forever while the ledger said
// resumed, with no retry and no signal. The fix makes the ledger transition
// follow the outcome, retries once without more output, and surfaces the
// failure — while keeping the genuinely-moot connection-gone case quiet.
// ---------------------------------------------------------------------------

const pauseCount = (t: FakeTransport, paneId: number): number =>
  t.sent.filter((c) => c.includes(`%${paneId}:pause`)).length;
const continueCount = (t: FakeTransport, paneId: number): number =>
  t.sent.filter((c) => c.includes(`%${paneId}:continue`)).length;

describe("BridgeConnection — resume (Continue) failure", () => {
  it("reports a live-pane Continue rejection and retries without further traffic", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const failures: ResumeFailure[] = [];
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      reportResumeFailure: (f) => failures.push(f),
      reportCoverageReleaseFailure: () => {},
    });
    const peer = bridge.registerPeer();

    // Cross the high watermark → one Pause (execute #1). Settle it cleanly.
    bridge.accountOutput(peer, 2, 150);
    expect(pauseCount(t, 2)).toBe(1);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // Drop below low → one Continue (execute #2). Reject it as a tmux %error:
    // tmux is alive and refused — the pane is still paused.
    bridge.ackOutput(peer, 2, 150);
    expect(continueCount(t, 2)).toBe(1);
    t.feed(replyTo(t.sent[1], ["no current target"], "error", 2));
    await flush();

    // The failure is surfaced, not swallowed.
    expect(failures).toHaveLength(1);
    expect(failures[0].paneId).toBe(2);
    expect(failures[0].error).toBeInstanceOf(BridgeError);
    expect(failures[0].error.code).toBe("TMUX_ERROR");

    // Nothing has sent or acknowledged more output since Continue failed.
    expect(continueCount(t, 2)).toBe(2);
    t.feed(replyTo(t.sent[2], [], "end", 3));
    await flush();

    // Ledger cleared: re-crossing high now fires a genuinely new Pause.
    bridge.accountOutput(peer, 2, 150);
    expect(pauseCount(t, 2)).toBe(2);
  });

  it("a corrupted Continue terminator surfaces as BRIDGE_PROTOCOL_ERROR and keeps the pane paused", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const failures: ResumeFailure[] = [];
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      reportResumeFailure: (f) => failures.push(f),
      reportCoverageReleaseFailure: () => {},
    });
    const peer = bridge.registerPeer();

    bridge.accountOutput(peer, 2, 150);
    expect(pauseCount(t, 2)).toBe(1);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // Continue (execute #2). Corrupt its %end terminator — only 2 of the 3
    // required fields (SPEC §5) — so the client rejects with TmuxProtocolError.
    // tmux's framing was unparseable, not merely negative: the pane's real
    // flow-control state is unknown, so this is a surface-and-retry case.
    bridge.ackOutput(peer, 2, 150);
    expect(continueCount(t, 2)).toBe(1);
    t.feed("%begin 2 2 1\n");
    t.feed("%end 2 2\n");
    t.feed(sentinelBlock(3, t.sent[1]));
    await flush();

    expect(failures).toHaveLength(1);
    expect(failures[0].paneId).toBe(2);
    expect(failures[0].error).toBeInstanceOf(BridgeError);
    expect(failures[0].error.code).toBe("BRIDGE_PROTOCOL_ERROR");

    expect(pauseCount(t, 2)).toBe(1);
    expect(continueCount(t, 2)).toBe(2);
  });

  it("does not double-send Continue while one is already in flight", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      reportResumeFailure: () => {},
      reportCoverageReleaseFailure: () => {},
    });
    const peer = bridge.registerPeer();

    bridge.accountOutput(peer, 2, 150);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // First ack fires Continue. A second sub-low ack while it is still in
    // flight must NOT fire a second Continue.
    bridge.ackOutput(peer, 2, 150);
    expect(continueCount(t, 2)).toBe(1);
    // Re-enter the resume path (account a little, ack it back below low) while
    // the first Continue is still in flight — the in-flight guard must block a
    // second send.
    bridge.accountOutput(peer, 2, 10);
    bridge.ackOutput(peer, 2, 10);
    expect(continueCount(t, 2)).toBe(1);
  });

  it("a connection-gone Continue rejection is not reported (moot cleanup, stays quiet)", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const failures: ResumeFailure[] = [];
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      reportResumeFailure: (f) => failures.push(f),
      reportCoverageReleaseFailure: () => {},
    });
    const peer = bridge.registerPeer();

    bridge.accountOutput(peer, 2, 150);
    t.feed(replyTo(t.sent[0], [], "end", 1));
    await flush();

    // Continue is in flight (execute #2). Close the transport → it rejects
    // with TransportClosedError: the connection is gone, so a stuck pane is
    // moot. This must stay quiet — reporting a resume failure on a dead
    // connection would be a false alarm.
    bridge.ackOutput(peer, 2, 150);
    expect(continueCount(t, 2)).toBe(1);
    t.transport.close();
    await flush();

    expect(failures).toHaveLength(0);
  });
});

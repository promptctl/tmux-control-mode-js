// tests/unit/bridge-connection.test.ts
// Unit tests for the shared BridgeConnection helper that pin behavior both
// transports rely on. The helper is shared between electron/main.ts and
// websocket/server.ts, so any race here surfaces in both bridges — testing
// it directly (without a transport in front) keeps assertion shape tight.

import { describe, it, expect } from "vitest";

import { TmuxClient } from "../../src/client.js";
import type {
  TmuxTransport,
  TransportClose,
} from "../../src/transport/types.js";
import {
  createBridgeConnection,
  type ResumeFailure,
} from "../../src/connectors/bridge-connection.js";
import { BridgeError } from "../../src/connectors/errors.js";
import { dispatchBridgeRequest } from "../../src/connectors/bridge-dispatch.js";
import { parseRpcRequest } from "../../src/connectors/rpc.js";
import { paneScope, serverScope } from "../../src/pane-output.js";
import {
  listPaneTopology,
  refreshClientPaneAction,
} from "../../src/protocol/encoder.js";
import { PaneAction } from "../../src/protocol/types.js";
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
  let closeCb: ((end: TransportClose) => void) | null = null;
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
      closeCb?.({ kind: "closed" });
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
      dispatchBridgeRequest(
        bridge,
        client,
        peer,
        parseRpcRequest({
          method: "subscribeRaw",
          args: ["focus", "", "#{pane_id}"],
        }),
      ),
    ).resolves.toMatchObject({
      kind: "bridge-error",
      error: { code: "BRIDGE_CLOSED" },
    });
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

describe("BridgeConnection — automatic pane flow", () => {
  it("retires pressure for a missing pane and keeps pressure on moved and newer panes", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport);
    t.feed(STARTUP_GREETING);
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 3,
      outputLowWatermark: 1,
      reportResumeFailure: () => undefined,
      reportCoverageReleaseFailure: () => undefined,
    });
    const peer = bridge.registerPeer();
    const detach = client.attachBytesSink({
      write: ({ paneId, data }) =>
        bridge.accountOutput(peer, paneId, data.length),
      end: () => undefined,
    });

    t.feed("%output %7 abc\n%output %8 abc\n%output %9 a\n");
    expect(pauseCount(t, 7)).toBe(1);
    expect(pauseCount(t, 8)).toBe(1);
    t.feed(replyTo(t.sent[0], ["%pause %7"]));
    t.feed(replyTo(t.sent[1], ["%pause %8"]));
    await flush();

    t.feed("%window-close @2\n");
    await flush();
    expect(t.sent[2]).toContain(listPaneTopology());
    t.feed("%output %9 bc\n");
    expect(pauseCount(t, 9)).toBe(1);
    t.feed(replyTo(t.sent[2], ["%8 @3 $0 0"]));
    t.feed(replyTo(t.sent[3], ["%pause %9"]));
    await flush();

    for (const paneId of [7, 8, 9]) bridge.ackOutput(peer, paneId, 3);
    expect(continueCount(t, 7)).toBe(0);
    expect(continueCount(t, 8)).toBe(1);
    expect(continueCount(t, 9)).toBe(1);
    client.close();
    detach();
    bridge.dispose();
  });

  it("keeps an unplaced pane paused after its only forwarder detaches during a pending Pause", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport, { idlePaneSuppression: true });
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 3,
      outputLowWatermark: 1,
      reportResumeFailure: () => undefined,
      reportCoverageReleaseFailure: () => undefined,
    });
    const peer = bridge.registerPeer();
    const detach = client.attachBytesSink(
      {
        write: ({ paneId, data }) =>
          bridge.accountOutput(peer, paneId, data.length),
        end: () => undefined,
      },
      { scope: serverScope },
    );
    t.feed(STARTUP_GREETING);
    expect(t.sent[0]).toContain(listPaneTopology());

    t.feed("%output %5 hello\n");
    expect(pauseCount(t, 5)).toBe(1);
    detach();
    bridge.dispose();
    t.feed(replyTo(t.sent[0], ["%7 @2 $0 0"]));
    t.feed(replyTo(t.sent[1], ["%pause %5"]));
    await flush();
    expect(pauseCount(t, 5)).toBe(1);
    expect(continueCount(t, 5)).toBe(0);

    const chunks: string[] = [];
    const stop = client.attachBytesSink(
      {
        write: ({ data }) => chunks.push(new TextDecoder().decode(data)),
        end: () => undefined,
      },
      { scope: paneScope(5) },
    );
    expect(continueCount(t, 5)).toBe(1);
    t.feed("%continue %5\n%output %5 resumed\n");
    expect(chunks).toEqual(["resumed"]);
    client.close();
    stop();
  });

  it("keeps an idle pane paused after the peer drains and honors a refill during resume", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport, { idlePaneSuppression: true });
    const sink = { write: () => undefined, end: () => undefined };
    const scope = paneScope(7);
    const detach = client.attachBytesSink(sink, { scope });
    const failures: Error[] = [];
    client.on("topology-error", ({ error }) => failures.push(error));
    t.feed(STARTUP_GREETING);
    expect(t.sent[0]).toContain(listPaneTopology());
    t.feed(replyTo(t.sent[0], ["%7 @2 $0 0"]));
    const bridge = createBridgeConnection({
      client,
      forwardsLifecycle: false,
      outputHighWatermark: 100,
      outputLowWatermark: 25,
      reportResumeFailure: () => undefined,
      reportCoverageReleaseFailure: () => undefined,
    });
    const peer = bridge.registerPeer();
    expect(t.sent).toHaveLength(1);

    bridge.accountOutput(peer, 7, 100);
    expect(pauseCount(t, 7)).toBe(1);
    detach();
    bridge.ackOutput(peer, 7, 100);
    t.feed(replyTo(t.sent[1], ["%pause %7"]));
    await flush();
    expect(pauseCount(t, 7)).toBe(1);
    expect(continueCount(t, 7)).toBe(0);

    const stop = client.attachBytesSink(sink, { scope });
    expect(continueCount(t, 7)).toBe(1);
    bridge.accountOutput(peer, 7, 100);
    t.feed(replyTo(t.sent[2], ["resume denied"], "error"));
    await flush();
    expect(failures).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("resume denied"),
      }),
    ]);
    expect(continueCount(t, 7)).toBe(1);
    expect(pauseCount(t, 7)).toBe(1);

    bridge.ackOutput(peer, 7, 100);
    expect(continueCount(t, 7)).toBe(2);
    t.feed(replyTo(t.sent[3], ["%continue %7"]));
    await flush();
    bridge.dispose();
    client.close();
    stop();
  });

  it("preserves an explicit pause when a reader attaches to a different pane", async () => {
    const t = createFakeTransport();
    const client = new TmuxClient(t.transport, { idlePaneSuppression: true });
    const sink = { write: () => undefined, end: () => undefined };
    const stop = client.attachBytesSink(sink, { scope: paneScope(7) });
    t.feed(STARTUP_GREETING);
    t.feed(replyTo(t.sent[0], ["%7 @2 $0 0"]));
    expect(t.sent).toHaveLength(1);

    const explicit = client.execute(
      refreshClientPaneAction(7, PaneAction.Pause),
    );
    t.feed(replyTo(t.sent[1], ["%pause %7"]));
    await explicit;
    const stopOther = client.attachBytesSink(sink, { scope: paneScope(8) });
    expect(t.sent).toHaveLength(2);
    expect(continueCount(t, 7)).toBe(0);

    client.close();
    stopOther();
    stop();
  });
});

describe("BridgeConnection — resume (Continue) failure", () => {
  it.each(["end", "error"] as const)(
    "discards a late Continue %s while the client drains",
    async (terminator) => {
      const t = createFakeTransport();
      const client = new TmuxClient(t.transport);
      t.feed(STARTUP_GREETING);
      const failures: ResumeFailure[] = [];
      const bridge = createBridgeConnection({
        client,
        forwardsLifecycle: false,
        outputHighWatermark: 3,
        outputLowWatermark: 1,
        reportResumeFailure: (failure) => failures.push(failure),
        reportCoverageReleaseFailure: () => undefined,
      });
      const peer = bridge.registerPeer();

      bridge.accountOutput(peer, 7, 3);
      t.feed(replyTo(t.sent[0], ["%pause %7"]));
      await flush();
      bridge.ackOutput(peer, 7, 3);
      expect(continueCount(t, 7)).toBe(1);
      if (terminator === "end") bridge.accountOutput(peer, 7, 3);

      t.feed("%exit disconnected\n");
      expect(client.connectionState.status).toBe("closing");
      t.feed(
        replyTo(
          t.sent[1],
          terminator === "error" ? ["no current target"] : ["%continue %7"],
          terminator,
        ),
      );
      await flush();
      expect(client.connectionState.status).toBe("closing");
      expect(failures).toEqual([]);
      expect(t.sent).toHaveLength(2);
      t.transport.close();
      bridge.dispose();
    },
  );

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

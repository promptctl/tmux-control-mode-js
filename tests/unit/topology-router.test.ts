// tests/unit/topology-router.test.ts
// Unit tests for TopologyRouter — the shared substrate component.
//
// Tests are derived from the type-shape design's promises, not from any
// implementation detail. Each test names the behavior it asserts.

import { describe, expect, it } from "vitest";

import { TmuxClient } from "../../src/client.js";
import { attachLineSink } from "../../src/line-sink.js";
import { DeliveryQueue } from "../../src/delivery-queue.js";
import { HELD_BYTES_LIMIT, TopologyRouter } from "../../src/topology-router.js";
import type { TopologyRouterOptions } from "../../src/topology-router.js";
import type {
  BytesSink,
  ChunkPayload,
  PaneScope,
} from "../../src/pane-output.js";
import { windowScope, sessionScope, paneScope } from "../../src/pane-output.js";
import type { TopologyError } from "../../src/connection-state.js";
import { listPaneTopology } from "../../src/protocol/encoder.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  TmuxCommandError,
  TmuxReplyFormatError,
  TransportSendError,
} from "../../src/errors.js";
import type { TmuxTransport } from "../../src/transport/types.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { replyTo } from "./_helpers/wire.js";
import { BridgeError } from "../../src/connectors/errors.js";
import { windowLayoutFields } from "../../src/protocol/layout.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeChunk(paneId: number, data?: Uint8Array): ChunkPayload {
  return { paneId, data: data ?? new Uint8Array([paneId]) };
}

function makeOkResponse(lines: string[] = []): CommandResponse {
  return { commandNumber: 1, timestamp: 0, output: lines, success: true };
}

function makeRefusedResponse(lines: string[] = []): CommandResponse {
  return { ...makeOkResponse(lines), success: false };
}

function makeSink(): BytesSink & {
  chunks: ChunkPayload[];
  ended: number;
} {
  const sink = {
    chunks: [] as ChunkPayload[],
    ended: 0,
    write(msg: ChunkPayload) {
      sink.chunks.push(msg);
    },
    end() {
      sink.ended++;
    },
  };
  return sink;
}

const fullListing = listPaneTopology();
const windowListing = (windowId: number) => listPaneTopology({ windowId });
const paneListing = (paneId: number) => listPaneTopology({ paneId });

// A runCommand that always resolves immediately with empty output.
const noop: (cmd: string) => Promise<CommandResponse> = () =>
  Promise.resolve(makeOkResponse());

// Most tests do not exercise bootstrap failure — supply a no-op topology-error
// reporter. The failure/recovery suite below builds its own router with a
// capturing reporter.
function newRouter(options?: TopologyRouterOptions): TopologyRouter {
  return new TopologyRouter(new DeliveryQueue(), () => undefined, options);
}

it("reports a refused idle Pause while the native connection can still deliver bytes", async () => {
  const sent: string[] = [];
  let feed: (chunk: string) => void = () => undefined;
  const transport: TmuxTransport = {
    send(line) {
      sent.push(line);
      return line.startsWith("refresh-client -A '%5:pause'")
        ? { ok: false, reason: "writer busy", closing: false }
        : { ok: true };
    },
    onData(callback) {
      feed = callback;
    },
    onClose() {},
    close() {},
  };
  const client = new TmuxClient(transport, { idlePaneSuppression: true });
  const refusal = deferred<TopologyError>();
  client.on("topology-error", ({ error }) => refusal.resolve(error));
  feed(STARTUP_GREETING);
  expect(sent[0].split("\n")[0]).toBe(fullListing);
  feed(replyTo(sent[0], ["%5 @2 $1"]));
  expect(await refusal.promise).toMatchObject({
    kind: "flow",
    action: "pause",
    paneId: 5,
    cause: expect.any(TransportSendError),
  });
  expect(client.connectionState.status).toBe("ready");

  const sink = makeSink();
  client.attachBytesSink(sink, { scope: paneScope(5) });
  feed("%output %5 hello\n");
  expect(sink.chunks.map(({ data }) => new TextDecoder().decode(data))).toEqual(
    ["hello"],
  );
  expect(sent).toHaveLength(2);
  client.close();
});

// ---------------------------------------------------------------------------
// 1. Transport lifecycle
// ---------------------------------------------------------------------------

it.each([1, 2])(
  "routes a held write through both links, first session %i",
  async (first) => {
    const router = newRouter();
    const sinks = [1, 2, 3].map(() => makeSink());
    const stops = sinks.map((sink, i) =>
      router.attachBytesSink(sink, { scope: sessionScope(i + 1) }),
    );
    const direct = makeSink();
    router.attachBytesSink(direct);
    router.attachBytesSink(direct, { scope: windowScope(3) });
    router.attachBytesSink(direct, { scope: paneScope(5) });
    router.onTransportReady(async () =>
      makeOkResponse([first, 3 - first].map((id) => "%5 @3 $" + id + " 0")),
    );
    router.dispatchBytes({ ...makeChunk(5), age: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(sinks.map((s) => s.chunks.length)).toEqual([1, 1, 0]);
    expect(direct.chunks).toHaveLength(3);
    expect(sinks[0].chunks[0].age).toBe(0);
    stops[0]();
    router.dispatchBytes(makeChunk(5));
    expect(sinks.map((s) => s.chunks.length)).toEqual([1, 2, 0]);
    router.onTransportClose();
  },
);

describe("TopologyRouter — transport lifecycle", () => {
  it("marks a gap only on the attachments spanning the lost connection", () => {
    const router = newRouter();
    const events: string[] = [];
    const watch = (name: string) => ({
      write() {},
      gap: () => events.push(name),
      end: () => events.push(`end ${name}`),
    });
    router.onTransportReady(noop);
    router.attachBytesSink(watch("server"));
    router.attachBytesSink(watch("session"), { scope: sessionScope(1) });
    router.attachBytesSink(watch("window"), { scope: windowScope(2) });
    router.attachBytesSink(watch("pane"), { scope: paneScope(3) });
    const dispose = router.attachBytesSink(watch("disposed"));
    router.onTransportLost(noop);
    dispose();
    router.attachBytesSink(watch("new"));
    const next = () => Promise.resolve(makeOkResponse());
    router.onTransportReady(next);
    router.onTransportLost(noop);
    router.onTransportReady(next);
    expect(events.sort()).toEqual([
      "end disposed",
      "pane",
      "server",
      "session",
      "window",
    ]);
    router.onTransportClose();
  });

  it("onTransportReady provides the runCommand and triggers bootstrap when topology-dependent sinks exist", async () => {
    const router = newRouter();
    const calls: string[] = [];
    const run = (cmd: string) => {
      calls.push(cmd);
      return Promise.resolve(makeOkResponse());
    };

    // Attach a session-scoped sink (topology-dependent)
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    expect(calls).toHaveLength(0); // Not ready yet — no bootstrap

    router.onTransportReady(run);
    // Allow the async bootstrap to settle
    await Promise.resolve();
    expect(calls.includes(fullListing)).toBe(true);
  });

  it("onTransportReady does NOT trigger bootstrap when only server-scoped sinks exist", async () => {
    const router = newRouter();
    const calls: string[] = [];
    const run = (cmd: string) => {
      calls.push(cmd);
      return Promise.resolve(makeOkResponse());
    };

    router.attachBytesSink(makeSink()); // default = server scope
    router.onTransportReady(run);
    await Promise.resolve();
    expect(calls).toHaveLength(0);
  });

  it("onTransportClose calls end() on all attached sinks", () => {
    const router = newRouter();
    const a = makeSink();
    const b = makeSink();
    router.attachBytesSink(a);
    router.attachBytesSink(b, { scope: paneScope(1) });

    router.onTransportClose();
    expect(a.ended).toBe(1);
    expect(b.ended).toBe(1);
  });

  it("onTransportClose makes subsequent disposer calls no-ops (end fires exactly once)", () => {
    const router = newRouter();
    const sink = makeSink();
    const dispose = router.attachBytesSink(sink);

    router.onTransportClose();
    dispose(); // already closed — must not fire end() again
    expect(sink.ended).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Sink registration and dispatch
// ---------------------------------------------------------------------------

describe("TopologyRouter — sink registration", () => {
  it("dispatchBytes reaches a server-scoped sink for any paneId", () => {
    const router = newRouter();
    const sink = makeSink();
    router.attachBytesSink(sink); // default scope = server

    const chunk = makeChunk(42);
    router.dispatchBytes(chunk);
    expect(sink.chunks).toHaveLength(1);
    expect(sink.chunks[0]).toBe(chunk);
  });

  it("dispatchBytes reaches a pane-scoped sink only for the matching paneId", () => {
    const router = newRouter();
    const a = makeSink();
    const b = makeSink();
    router.attachBytesSink(a, { scope: paneScope(1) });
    router.attachBytesSink(b, { scope: paneScope(2) });

    router.dispatchBytes(makeChunk(1));
    expect(a.chunks).toHaveLength(1);
    expect(b.chunks).toHaveLength(0);
  });

  it("disposer calls end() exactly once regardless of how many chunks arrived", () => {
    const router = newRouter();
    const sink = makeSink();
    const dispose = router.attachBytesSink(sink);

    router.dispatchBytes(makeChunk(1));
    router.dispatchBytes(makeChunk(1));
    dispose();
    dispose(); // idempotent — must not call end() again
    expect(sink.ended).toBe(1);
  });

  it("attachBytesSink triggers bootstrap for session-scoped sink when transport is already ready", async () => {
    const router = newRouter();
    const calls: string[] = [];
    const run = (cmd: string) => {
      calls.push(cmd);
      return Promise.resolve(makeOkResponse());
    };

    router.onTransportReady(run); // no topology-dependent sinks yet → no bootstrap
    expect(calls).toHaveLength(0);

    router.attachBytesSink(makeSink(), { scope: sessionScope(5) });
    await Promise.resolve();
    expect(calls.includes(fullListing)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Notification routing
// ---------------------------------------------------------------------------

describe("TopologyRouter — handleNotification topology updates", () => {
  it("window-close removes panes in that window from subsequent dispatch", async () => {
    const router = newRouter();
    // Seed topology: pane 1 in window 10, session 100
    const run = () => Promise.resolve(makeOkResponse(["%1 @10 $100"]));

    const windowSink = makeSink();
    router.attachBytesSink(windowSink, { scope: windowScope(10) });
    // Attach first so onTransportReady sees a topology-dependent sink and boots.
    router.onTransportReady(run);
    // One microtask tick lets bootstrap's `await run(...)` resolve and seed().
    await Promise.resolve();

    // Before close: pane 1 is in window 10, so window sink gets dispatch
    router.dispatchBytes(makeChunk(1));
    expect(windowSink.chunks).toHaveLength(1);

    // window-close removes the mapping
    router.handleNotification({ type: "window-close", windowId: 10 });

    // After close: pane 1 no longer in topology, window sink no longer matches
    router.dispatchBytes(makeChunk(1));
    expect(windowSink.chunks).toHaveLength(1); // unchanged
  });

  it("window-add triggers a window refresh when topology-dependent sinks exist", async () => {
    const router = newRouter();
    const calls: string[] = [];
    router.onTransportReady((cmd) => {
      calls.push(cmd);
      return Promise.resolve(makeOkResponse());
    });
    await Promise.resolve();

    // Attach a window-scoped sink to make sinks topology-dependent
    router.attachBytesSink(makeSink(), { scope: windowScope(20) });
    calls.length = 0; // reset after bootstrap

    router.handleNotification({ type: "window-add", windowId: 20 });
    await Promise.resolve();
    expect(calls.includes(windowListing(20))).toBe(true);
  });

  it("sessions-changed triggers a full bootstrap when topology-dependent sinks exist", async () => {
    const router = newRouter();
    const calls: string[] = [];
    router.onTransportReady((cmd) => {
      calls.push(cmd);
      return Promise.resolve(makeOkResponse());
    });
    await Promise.resolve();

    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    calls.length = 0;

    router.handleNotification({ type: "sessions-changed" });
    await Promise.resolve();
    expect(calls.includes(fullListing)).toBe(true);
  });

  it("pane-scope and server-scope sinks still receive bytes after window-close (topology race safe)", async () => {
    const router = newRouter();
    router.onTransportReady(noop);
    await Promise.resolve();

    const serverSink = makeSink();
    const paneSink = makeSink();
    router.attachBytesSink(serverSink);
    router.attachBytesSink(paneSink, { scope: paneScope(3) });

    router.handleNotification({ type: "window-close", windowId: 99 });
    router.dispatchBytes(makeChunk(3)); // pane 3 not in topology anymore but pane+server still match
    expect(serverSink.chunks).toHaveLength(1);
    expect(paneSink.chunks).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Topology race protection
// ---------------------------------------------------------------------------

describe("TopologyRouter — topology race protection", () => {
  it("synchronous window-close supersedes a stale async list-panes response", async () => {
    const router = newRouter();
    let resolveListPanes!: (r: CommandResponse) => void;
    const run = (cmd: string) => {
      if (cmd === fullListing) {
        return new Promise<CommandResponse>((res) => {
          resolveListPanes = res;
        });
      }
      return Promise.resolve(makeOkResponse());
    };

    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    router.onTransportReady(run); // bootstrap starts, hangs

    // Synchronous window-close invalidates the in-flight bootstrap epoch
    router.handleNotification({ type: "window-close", windowId: 10 });

    // Now let the stale list-panes respond with pane 1 in window 10
    resolveListPanes(makeOkResponse(["%1 @10 $100"]));
    await Promise.resolve();
    await Promise.resolve();

    // The stale response must NOT have seeded pane 1 in the topology
    const windowSink = makeSink();
    router.attachBytesSink(windowSink, { scope: windowScope(10) });
    router.dispatchBytes(makeChunk(1));
    expect(windowSink.chunks).toHaveLength(0);
  });

  it("a bootstrap that succeeds after its connection was lost does not seed", async () => {
    const router = newRouter();
    let resolveListPanes!: (r: CommandResponse) => void;
    const run = () =>
      new Promise<CommandResponse>((res) => {
        resolveListPanes = res;
      });
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(100) });
    router.onTransportReady(run); // bootstrap starts, hangs

    router.onTransportLost(run);
    resolveListPanes(makeOkResponse(["%1 @10 $100"]));
    await Promise.resolve();
    await Promise.resolve();

    router.dispatchBytes(makeChunk(1));
    expect(sink.chunks).toHaveLength(0);
  });

  it("a window refresh that succeeds after its connection was lost does not place its panes", async () => {
    const router = newRouter();
    let resolveRefresh!: (r: CommandResponse) => void;
    const run = (cmd: string) =>
      cmd === windowListing(10)
        ? new Promise<CommandResponse>((res) => {
            resolveRefresh = res;
          })
        : Promise.resolve(makeOkResponse());
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(100) });
    router.onTransportReady(run);
    await Promise.resolve();
    await Promise.resolve();
    router.handleNotification({ type: "window-add", windowId: 10 }); // refresh hangs

    router.onTransportLost(run);
    resolveRefresh(makeOkResponse(["%1 @10 $100"]));
    await Promise.resolve();
    await Promise.resolve();

    router.dispatchBytes(makeChunk(1));
    expect(sink.chunks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. endAll contract
// ---------------------------------------------------------------------------

describe("TopologyRouter — onTransportClose endAll contract", () => {
  it("ends all sinks across all scope types", () => {
    const router = newRouter();
    const server = makeSink();
    const session = makeSink();
    const window = makeSink();
    const pane = makeSink();
    router.attachBytesSink(server);
    router.attachBytesSink(session, { scope: sessionScope(1) });
    router.attachBytesSink(window, { scope: windowScope(2) });
    router.attachBytesSink(pane, { scope: paneScope(3) });

    router.onTransportClose();
    expect(server.ended).toBe(1);
    expect(session.ended).toBe(1);
    expect(window.ended).toBe(1);
    expect(pane.ended).toBe(1);
  });

  it("ends sinks only once when both onTransportClose and disposer are called", () => {
    const router = newRouter();
    const sink = makeSink();
    const dispose = router.attachBytesSink(sink);

    router.onTransportClose();
    dispose();
    expect(sink.ended).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 6. Bootstrap failure is observable and non-terminal
//
// [LAW:no-silent-failure] A failed `list-panes -a` must not silently leave
//   session/window-scoped sinks starved. The router reports the failure through
//   its injected seam, and the failure is recoverable via the existing
//   event-driven bootstrap triggers.
// ---------------------------------------------------------------------------

describe("TopologyRouter — bootstrap failure surfacing", () => {
  // A router whose reporter captures reported errors, plus a controllable
  // list-panes runCommand that can be flipped from rejecting to succeeding.
  function makeFailingSetup(firstOutcome: "reject" | "ok") {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let listPanesShouldReject = firstOutcome === "reject";
    const run = (cmd: string): Promise<CommandResponse> => {
      if (cmd === fullListing) {
        return listPanesShouldReject
          ? Promise.reject(new Error("list-panes failed: no server"))
          : Promise.resolve(makeOkResponse(["%1 @10 $100"]));
      }
      return Promise.resolve(makeOkResponse());
    };
    return {
      errors,
      router,
      run,
      recover() {
        listPanesShouldReject = false;
      },
    };
  }

  it("reports a topology error when the bootstrap command rejects", async () => {
    const { errors, router, run } = makeFailingSetup("reject");

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(run);
    await Promise.resolve();
    await Promise.resolve();

    // (a) The failure is a consumer-visible signal, not a swallowed catch.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    // Self-describing prefix so a consumer logging only `.message` sees the
    // bootstrap context; the original is preserved as `.cause`.
    expect(errors[0]?.message).toMatch(/^topology bootstrap failed:/);
    expect(errors[0]?.message).toContain("list-panes failed");
    expect((errors[0] as Error & { cause?: unknown })?.cause).toBeInstanceOf(
      Error,
    );
  });

  it("does NOT report when the bootstrap succeeds (empty tmux is not a failure)", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    // Succeeds with zero panes — a genuinely empty tmux, not a failure.
    router.onTransportReady(() => Promise.resolve(makeOkResponse([])));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(0);
  });

  it("a session-scoped sink starts receiving after a later bootstrap succeeds (non-terminal)", async () => {
    const { errors, router, run, recover } = makeFailingSetup("reject");

    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(100) });
    router.onTransportReady(run);
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toHaveLength(1);

    // (b) Recovery: the command heals and an existing re-bootstrap trigger fires.
    recover();
    router.handleNotification({ type: "sessions-changed" });
    await new Promise((r) => setTimeout(r, 0));

    // Pane 1 (session 100) is now in topology, so the session sink receives it.
    router.dispatchBytes(makeChunk(1));
    expect(sink.chunks).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  // A router driving a NON-FIFO transport: bootstrap A hangs while a newer
  // bootstrap B runs to completion, then A rejects. This is the reviewer's
  // concurrent-bootstrap scenario.
  it("suppresses a superseded bootstrap's failure — a newer bootstrap owns the outcome", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let rejectA!: (e: Error) => void;
    let call = 0;
    const run = (cmd: string): Promise<CommandResponse> => {
      if (cmd === fullListing) {
        call++;
        if (call === 1) {
          // Bootstrap A: hangs until we reject it below.
          return new Promise<CommandResponse>((_res, rej) => {
            rejectA = rej;
          });
        }
        // Bootstrap B (the superseding attempt): succeeds and seeds.
        return Promise.resolve(makeOkResponse(["%1 @10 $100"]));
      }
      return Promise.resolve(makeOkResponse());
    };

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(run); // starts bootstrap A (hangs)
    router.handleNotification({ type: "sessions-changed" }); // starts bootstrap B
    await Promise.resolve();
    await Promise.resolve();

    // B has seeded a healthy topology. A's late rejection is superseded, so it
    // must NOT raise a false alarm on the now-healthy connection.
    rejectA(new Error("stale A failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(0);
  });

  // Distinguishes the correct guard (`isLatestBootstrap`) from the naive one
  // (`isBootstrapCurrent`): a window-close bumps the bootstrap epoch but starts
  // NO replacement, so a genuine failure here would be silently swallowed by the
  // naive guard — the exact silent-starve this PR removes.
  it("reports a failure whose epoch was bumped only by a window-close (no successor bootstrap)", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let rejectA!: (e: Error) => void;
    const run = (cmd: string): Promise<CommandResponse> => {
      if (cmd === fullListing) {
        return new Promise<CommandResponse>((_res, rej) => {
          rejectA = rej;
        });
      }
      return Promise.resolve(makeOkResponse());
    };

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(run); // bootstrap A (hangs)
    // window-close invalidates the in-flight bootstrap's epoch but starts none.
    router.handleNotification({ type: "window-close", windowId: 5 });
    rejectA(new Error("real bootstrap failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("real bootstrap failure");
  });

  it("does NOT report a bootstrap failure that arrives after onTransportClose (shutdown artifact)", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let rejectA!: (e: Error) => void;
    const run = (cmd: string): Promise<CommandResponse> => {
      if (cmd === fullListing) {
        return new Promise<CommandResponse>((_res, rej) => {
          rejectA = rej;
        });
      }
      return Promise.resolve(makeOkResponse());
    };

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(run); // bootstrap A (hangs)
    router.onTransportClose(); // nulls runCommand — connection-state:closed owns this
    rejectA(new Error("close 1006"));
    await Promise.resolve();
    await Promise.resolve();

    // The close event already represents the failure; no misleading second signal.
    expect(errors).toHaveLength(0);
  });

  // The transport closes and REOPENS (ABA) before the stale bootstrap rejects.
  // onTransportClose ends the sinks, so the reopen starts no new bootstrap;
  // only the close's own supersession makes the stale attempt's failure quiet.
  // A check on "is there a connection" would report on the healthy reconnected
  // one.
  it("does NOT report a stale bootstrap failure after the transport closed and reopened (reconnect/ABA)", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let rejectA!: (e: Error) => void;
    const runA = (cmd: string): Promise<CommandResponse> =>
      cmd === fullListing
        ? new Promise<CommandResponse>((_res, rej) => {
            rejectA = rej;
          })
        : Promise.resolve(makeOkResponse());

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(runA); // bootstrap A on transport episode 1 (hangs)
    await Promise.resolve();

    // Reconnect: close (ends sinks) then reopen with a NEW runner.
    router.onTransportClose();
    router.onTransportReady(() => Promise.resolve(makeOkResponse()));

    // A (dead episode 1) finally rejects, with a live connection in place.
    rejectA(new Error("close 1006"));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(0);
  });

  // An adapter may announce ready again with a new runner and no loss between
  // (the Electron renderer builds one per 'ready' state it hears). With no
  // sink needing topology, no bootstrap starts to supersede the old runner's
  // queries, so the new runner's arrival must.
  it("does NOT report a window refresh failure from a runner replaced by a later ready", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    let rejectRefresh!: (e: Error) => void;
    const runA = (cmd: string): Promise<CommandResponse> =>
      cmd === windowListing(10)
        ? new Promise<CommandResponse>((_res, rej) => {
            rejectRefresh = rej;
          })
        : Promise.resolve(makeOkResponse(["%1 @10 $100"]));

    const detach = router.attachBytesSink(makeSink(), {
      scope: sessionScope(100),
    });
    router.onTransportReady(runA);
    await Promise.resolve();
    await Promise.resolve();
    router.handleNotification({ type: "window-add", windowId: 10 }); // hangs
    detach();

    router.onTransportReady(() => Promise.resolve(makeOkResponse()));
    rejectRefresh(new Error("close 1006"));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(0);
  });

  it("normalizes a non-Error, non-string-coercible rejection without itself throwing", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    // A null-prototype object: `String(value)` throws on it, so topologyError
    // must fall back rather than convert the rejection into an unhandled one.
    const weird = Object.create(null) as object;
    const run = (cmd: string): Promise<CommandResponse> =>
      cmd === fullListing
        ? Promise.reject(weird)
        : Promise.resolve(makeOkResponse());

    router.attachBytesSink(makeSink(), { scope: sessionScope(100) });
    router.onTransportReady(run);
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]?.message).toMatch(/^topology bootstrap failed:/);
    // The raw thrown value is preserved as `.cause`.
    expect((errors[0] as Error & { cause?: unknown })?.cause).toBe(weird);
  });
});

// ---------------------------------------------------------------------------
// Held chunks: output for a pane topology does not know yet, while a query
// that may place it is in flight, reaches topology-scoped sinks once placed.
// ---------------------------------------------------------------------------

describe("TopologyRouter — chunks that arrive before topology places their pane", () => {
  // A runner whose replies the test releases one at a time, in order. A
  // pane-filtered listing is queued apart from the window and
  // server-wide queries, so a test addresses each kind by its own order.
  function controlledRun() {
    interface Reply {
      cmd: string;
      resolve: (r: CommandResponse) => void;
      reject: (e: unknown) => void;
    }
    const replies: Reply[] = [];
    const locates: Reply[] = [];
    const run = (cmd: string) =>
      new Promise<CommandResponse>((resolve, reject) => {
        const paneId = cmd.match(/,%([0-9]+)\}/)?.[1];
        const queue =
          paneId !== undefined && cmd === paneListing(Number(paneId))
            ? locates
            : replies;
        queue.push({
          cmd,
          resolve,
          reject,
        });
      });
    return { run, replies, locates };
  }
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const paneIdsOf = (s: ReturnType<typeof makeSink>) =>
    s.chunks.map((c) => c.paneId);

  function trace(router: TopologyRouter, scope?: PaneScope) {
    const events: string[] = [];
    const stop = router.attachBytesSink(
      {
        write: ({ paneId, data }) =>
          events.push(paneId + ":" + new TextDecoder().decode(data)),
        gap: (id) => events.push("gap " + id),
        end: () => events.push("end"),
      },
      { scope },
    );
    return { events, stop };
  }
  function write(router: TopologyRouter, paneId: number, text: string) {
    router.dispatchBytes(makeChunk(paneId, new TextEncoder().encode(text)));
  }

  it.each(["arrival", "bootstrap"])(
    "keeps a synchronous pause during locate at %s",
    async (when) => {
      const router = newRouter();
      const session = trace(router, sessionScope(1));
      router.onTransportReady(async (cmd) => {
        if (cmd !== paneListing(5)) return makeOkResponse();
        router.handleNotification({ type: "pause", paneId: 5 });
        router.handleNotification({ type: "continue", paneId: 5 });
        return makeOkResponse(["%5 @2 $1"]);
      });
      if (when === "arrival") await settle();
      write(router, 5, "PRE");
      await settle();
      write(router, 5, "POST\n");
      expect(session.events).toEqual(["5:PRE", "gap 5", "5:POST\n"]);
    },
  );

  it.each(["pause", "overflow"])(
    "a queued gap cannot consume a more recent %s",
    async (loss) => {
      const delivery = new DeliveryQueue();
      const router = new TopologyRouter(delivery, () => {});
      const { run, replies } = controlledRun();
      const lines: string[] = [];
      const stop = attachLineSink(router, ({ line }) => lines.push(line), {
        scope: sessionScope(1),
      });
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      write(router, 5, "OLD");
      delivery.step(() => {
        router.handleNotification({ type: "pause", paneId: 5 });
        router.handleNotification({ type: "continue", paneId: 5 });
        write(router, 5, "NEW");
        router.handleNotification({ type: "window-add", windowId: 2 });
        write(router, 5, "HELD");
        if (loss === "pause")
          router.handleNotification({ type: "pause", paneId: 5 });
        else
          router.dispatchBytes(makeChunk(5, new Uint8Array(HELD_BYTES_LIMIT)));
      });
      stop();
      expect(lines).toEqual([]);
    },
  );

  it.each(["loss", "close"])(
    "abandons only interrupted panes on transport %s",
    async (reason) => {
      const router = newRouter();
      const { run, replies } = controlledRun();
      const lines: string[] = [];
      const session = trace(router, sessionScope(1));
      const stop = attachLineSink(router, ({ line }) => lines.push(line), {
        scope: sessionScope(1),
      });
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%5 @2 $1", "%6 @3 $1"]));
      await settle();
      write(router, 5, "PRE");
      write(router, 6, "KEPT");
      router.handleNotification({ type: "window-add", windowId: 2 });
      write(router, 5, "HELD");
      if (reason === "loss") router.onTransportLost(run);
      else router.onTransportClose();
      stop();
      session.stop();
      expect(lines).toEqual(["KEPT"]);
      expect(session.events).toEqual(["5:PRE", "6:KEPT", "gap 5", "end"]);
    },
  );

  it("keeps an uninterrupted prefix when an empty write cannot be placed", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    const lines: string[] = [];
    const stop = attachLineSink(router, ({ line }) => lines.push(line), {
      scope: sessionScope(1),
    });
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    write(router, 5, "PRE");
    router.handleNotification({ type: "window-add", windowId: 2 });
    write(router, 5, "");
    replies[1].resolve(makeOkResponse());
    await settle();
    for (const query of locates) query.resolve(makeOkResponse());
    await settle();
    stop();
    expect(lines).toEqual(["PRE"]);
  });

  it("limits the interruption to scoped readers present for the preceding bytes", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const session = trace(router, sessionScope(1));
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    write(router, 5, "PRE");
    const late = trace(router, sessionScope(1));
    router.handleNotification({ type: "window-add", windowId: 2 });
    router.handleNotification({ type: "pause", paneId: 5 });
    expect(session.events).toEqual(["5:PRE", "gap 5"]);
    expect(late.events).toEqual([]);
  });

  it.each(["pause", "output-disabled"] as const)(
    "orders %s after held output for each scope, before the resumed bytes",
    async (type) => {
      const router = newRouter();
      const { run, replies } = controlledRun();
      const pane = trace(router, paneScope(5));
      const server = trace(router);
      const session = trace(router, sessionScope(1));
      const window = trace(router, windowScope(2));
      const disposed = trace(router, windowScope(2));
      const lines: string[] = [];
      attachLineSink(router, ({ line }) => lines.push(line), {
        scope: sessionScope(1),
      });
      router.onTransportReady(run);
      write(router, 5, "PRE");
      router.handleNotification({ type, paneId: 5 });
      disposed.stop();
      expect(pane.events).toEqual(["5:PRE", "gap 5"]);
      router.handleNotification({ type: "continue", paneId: 5 });
      write(router, 5, "POST\n");
      const sequence = ["5:PRE", "gap 5", "5:POST\n"];
      expect(pane.events).toEqual(sequence);
      expect(server.events).toEqual(sequence);
      expect(session.events).toEqual([]);
      expect(window.events).toEqual([]);
      replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      expect(session.events).toEqual(sequence);
      expect(window.events).toEqual(sequence);
      expect(disposed.events).toEqual(["end"]);
      expect(lines).toEqual(["POST"]);
    },
  );

  it.each([false, true])(
    "places a pause before the initial listing, held prefix %s",
    async (prefix) => {
      const router = newRouter();
      const { run, replies } = controlledRun();
      const first = trace(router, sessionScope(1));
      const other = trace(router, sessionScope(2));
      router.onTransportReady(run);
      if (prefix) write(router, 5, "PRE");
      router.handleNotification({ type: "pause", paneId: 5 });
      router.handleNotification({ type: "continue", paneId: 5 });
      const second = trace(router, windowScope(2));
      router.handleNotification({ type: "pause", paneId: 5 });
      const late = trace(router, sessionScope(1));
      for (const reply of replies) reply.resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      router.handleNotification({ type: "continue", paneId: 5 });
      write(router, 5, "after");
      expect(first.events).toEqual([
        ...(prefix ? ["5:PRE"] : []),
        "gap 5",
        "5:after",
      ]);
      expect(second.events).toEqual(["gap 5", "5:after"]);
      expect(late.events).toEqual(["5:after"]);
      expect(other.events).toEqual([]);
    },
  );

  it("marks a break for every current scope member even before its first line", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const early = trace(router, sessionScope(1));
    router.onTransportReady(run);
    const rows = makeOkResponse(["%5 @2 $1", "%6 @3 $2"]);
    replies[0].resolve(rows);
    await settle();
    write(router, 5, "first\n");
    const gaps: (number | undefined)[] = [];
    const stop = attachLineSink(router, () => {}, {
      scope: sessionScope(1),
      onGap: (id) => gaps.push(id),
    });
    const window = trace(router, windowScope(2));
    for (const r of replies.slice(1)) r.resolve(rows);
    await settle();
    router.handleNotification({ type: "pause", paneId: 5 });
    router.handleNotification({ type: "continue", paneId: 5 });
    router.handleNotification({ type: "output-disabled" });
    expect(gaps).toEqual([5, 5]);
    expect(early.events).toEqual(["5:first\n", "gap 5", "gap 5"]);
    expect(window.events).toEqual(["gap 5", "gap 5"]);
    early.stop();
    window.stop();
    stop();
  });
  it("places a client-wide break before output for panes first seen in the pending listing", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const first = trace(router, sessionScope(1));
    router.onTransportReady(run);
    router.handleNotification({ type: "output-disabled" });
    const later = trace(router, windowScope(2));
    router.handleNotification({ type: "output-enabled" });
    write(router, 5, "after");
    for (const reply of replies)
      reply.resolve(makeOkResponse(["%5 @2 $1", "%6 @2 $1"]));
    await settle();
    expect(first.events.filter((e) => e !== "gap 6")).toEqual([
      "gap 5",
      "5:after",
    ]);
    expect(first.events).toContain("gap 6");
    expect(later.events).toEqual(["5:after"]);
  });
  it("replays a client-wide break before output once the reported window's session links arrive", async () => {
    const router = newRouter();
    const window = trace(router, windowScope(2));
    const session = trace(router, sessionScope(1));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);

    router.handleNotification({ type: "output-disabled" });
    router.handleNotification(layoutChange(2, "b262,80x24,0,0,5"));
    router.handleNotification({ type: "output-enabled" });
    write(router, 5, "after pause");
    expect(window.events).toEqual(["gap 5", "5:after pause"]);
    expect(session.events).toEqual([]);

    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await Promise.resolve();
    expect(session.events).toEqual(window.events);
    router.onTransportClose();
  });

  it("keeps both client-wide breaks around a held line", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const first = trace(router, sessionScope(1));
    router.onTransportReady(run);
    router.handleNotification({ type: "output-disabled" });
    router.handleNotification({ type: "output-enabled" });
    write(router, 5, "middle\n");
    router.handleNotification({ type: "output-disabled" });
    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(first.events).toEqual(["gap 5", "5:middle\n", "gap 5"]);
  });
  it("orders every switch for both held and newly discovered panes", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const session = trace(router, sessionScope(1));
    router.onTransportReady(run);
    write(router, 5, "PRE");
    router.handleNotification({
      type: "session-changed",
      sessionId: 2,
      name: "away",
    });
    const later = trace(router, windowScope(2));
    router.handleNotification({
      type: "session-changed",
      sessionId: 1,
      name: "work",
    });
    write(router, 5, "POST");
    write(router, 6, "POST");
    for (const reply of replies)
      reply.resolve(makeOkResponse(["%5 @2 $1", "%6 @2 $1"]));
    await settle();
    for (const id of [5, 6]) {
      const events = (reader: typeof session) =>
        reader.events.filter(
          (e) => e.endsWith(" " + id) || e.startsWith(id + ":"),
        );
      expect(events(session)).toEqual([
        ...(id === 5 ? ["5:PRE"] : []),
        "gap " + id,
        "gap " + id,
        id + ":POST",
      ]);
      expect(events(later)).toEqual(["gap " + id, id + ":POST"]);
    }
  });

  it("orders a client-wide break after held bytes for every affected pane", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const session = trace(router, sessionScope(1));
    const server = trace(router);
    router.onTransportReady(run);
    write(router, 5, "one");
    write(router, 6, "two");
    router.handleNotification({ type: "output-disabled" });
    write(router, 5, "after");
    expect(server.events).toEqual([
      "5:one",
      "6:two",
      "gap undefined",
      "5:after",
    ]);
    replies[0].resolve(makeOkResponse(["%5 @2 $1", "%6 @2 $1"]));
    await settle();
    for (const id of [5, 6]) {
      expect(
        session.events.filter(
          (e) => e.startsWith(id + ":") || e === "gap " + id,
        ),
      ).toEqual(id === 5 ? ["5:one", "gap 5", "5:after"] : ["6:two", "gap 6"]);
    }
  });

  it("discards a paused prefix even when disposed before continue", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const lines: string[] = [];
    const stop = attachLineSink(router, ({ line }) => lines.push(line), {
      scope: sessionScope(1),
    });
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1", "%6 @2 $1"]));
    await settle();
    write(router, 5, "PRE");
    write(router, 6, "other");
    router.handleNotification({ type: "pause", paneId: 5 });
    stop();
    expect(lines).toEqual(["other"]);
  });

  it("ends an interrupted reader without losing a surviving reader's pre-pause line", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const stopped: string[] = [];
    const active: string[] = [];
    const options = { scope: sessionScope(1) };
    const stop = attachLineSink(
      router,
      ({ line }) => stopped.push(line),
      options,
    );
    attachLineSink(router, ({ line }) => active.push(line), options);
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    write(router, 5, "BE");
    router.handleNotification({ type: "window-add", windowId: 2 });
    write(router, 5, "FORE\nPRE");
    router.handleNotification({ type: "pause", paneId: 5 });
    stop();
    expect(stopped).toEqual([]);
    router.handleNotification({ type: "continue", paneId: 5 });
    write(router, 5, "POST\n");
    replies[1].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(stopped).toEqual([]);
    expect(active).toEqual(["BEFORE", "POST"]);
  });

  it.each([false, true])(
    "a sibling disposing readers during a gap cancels callbacks without flushing the prefix (surviving reader: %s)",
    (survives) => {
      const router = newRouter();
      const stopped: string[] = [];
      const active: string[] = [];
      router.attachBytesSink({
        write() {},
        gap() {
          stop();
          custom.stop();
        },
        end() {},
      });
      const custom = trace(router);
      const stop = attachLineSink(router, ({ line }) => stopped.push(line), {
        onGap: () => stopped.push("gap"),
      });
      if (survives)
        attachLineSink(router, ({ line }) => active.push(line), {
          onGap: (id) => active.push("gap " + id),
        });
      write(router, 5, "PRE");
      router.handleNotification({ type: "pause", paneId: 5 });
      router.handleNotification({ type: "continue", paneId: 5 });
      write(router, 5, "POST\n");
      expect(custom.events).toEqual(["5:PRE", "end"]);
      expect(stopped).toEqual([]);
      expect(active).toEqual(survives ? ["gap 5", "POST"] : []);
    },
  );

  it.each(["explicit loss", "direct replacement"])(
    "isolates live and replayed line readers on %s",
    async (transition) => {
      const router = newRouter();
      const live: string[] = [];
      const scoped: string[] = [];
      attachLineSink(router, ({ line }) => live.push(line));
      attachLineSink(router, ({ line }) => scoped.push(line), {
        scope: sessionScope(1),
      });
      const first = controlledRun();
      router.onTransportReady(first.run);
      router.dispatchBytes(makeChunk(1, Buffer.from("old")));
      if (transition === "explicit loss") router.onTransportLost(first.run);
      const next = controlledRun();
      router.onTransportReady(next.run);
      router.dispatchBytes(makeChunk(1, Buffer.from("a")));
      next.replies[0].resolve(makeOkResponse(["%1 @10 $1"]));
      await settle();
      router.dispatchBytes(makeChunk(1, Buffer.from("b\n")));
      expect(live).toEqual(["ab"]);
      expect(scoped).toEqual(["ab"]);
      router.onTransportClose();
    },
  );

  it("resets only a pane whose bytes went outside the subscribed session", async () => {
    const router = newRouter();
    const scoped: string[] = [];
    const all: string[] = [];
    attachLineSink(router, ({ line }) => scoped.push(line), {
      scope: sessionScope(1),
    });
    attachLineSink(router, ({ line }) => all.push(line));
    let session = 1;
    router.onTransportReady(async () =>
      makeOkResponse([`%1 @1 $${session}`, "%2 @2 $1"]),
    );
    await settle();
    const write = (id: number, data: string) =>
      router.dispatchBytes(makeChunk(id, Buffer.from(data)));
    write(1, "mis");
    write(2, "un");
    session = 2;
    router.handleNotification({ type: "sessions-changed" });
    await settle();
    write(1, "sing\n");
    session = 1;
    router.handleNotification({ type: "sessions-changed" });
    await settle();
    write(1, "leading\n");
    write(2, "broken\n");
    expect(scoped).toEqual(["leading", "unbroken"]);
    expect(all).toEqual(["missing", "leading", "unbroken"]);
    router.onTransportClose();
  });

  it("starts idle suppression afresh and sends nothing to the retired runner", async () => {
    const router = newRouter({ idlePaneSuppression: true });
    const first = controlledRun();
    router.onTransportReady(first.run);
    first.replies[0].resolve(makeOkResponse(["%1 @1 $1"]));
    await settle();
    const sent = first.replies.length;
    router.onTransportLost(first.run);
    router.attachBytesSink(makeSink(), { scope: paneScope(3) });
    expect(first.replies).toHaveLength(sent);
    const next = controlledRun();
    router.onTransportReady(next.run);
    next.replies[0].resolve(makeOkResponse(["%1 @1 $1"]));
    await settle();
    expect(next.replies.map((r) => r.cmd)).toContain(
      "refresh-client -A '%1:pause'",
    );
    const replacementSent = next.replies.length;
    first.replies[1].resolve(makeOkResponse());
    await Promise.resolve();
    expect(first.replies).toHaveLength(sent);
    expect(next.replies).toHaveLength(replacementSent);
    router.onTransportClose();
  });

  it("holds output from synchronous replay for the following bootstrap", async () => {
    const router = newRouter();
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    const current = controlledRun();
    router.onTransportReady(current.run, () =>
      router.dispatchBytes(makeChunk(1)),
    );
    expect(current.locates).toHaveLength(0);
    current.replies[0].resolve(makeOkResponse(["%1 @10 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([1]);
    router.dispatchBytes(makeChunk(2));
    expect(current.locates).toHaveLength(1);
    current.locates[0].resolve(makeOkResponse(["%2 @10 $1"]));
    await settle();
    router.dispatchBytes(makeChunk(3));
    expect(current.locates[1].cmd).toBe(paneListing(3));
    expect(paneIdsOf(sink)).toEqual([1, 2]);
  });

  it("keeps held bytes across repeated readiness on the same stream", async () => {
    const router = newRouter();
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    const current = controlledRun();
    router.onTransportReady(current.run);
    router.dispatchBytes(makeChunk(1));
    router.onTransportReady(current.run);
    expect(current.replies.map(({ cmd }) => cmd)).toEqual([fullListing]);
    expect(current.locates).toEqual([]);
    current.replies[0].resolve(makeOkResponse(["%1 @10 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([1]);
  });

  it("locates panes without waiting for the previous server to reply", async () => {
    const router = newRouter();
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    const first = controlledRun();
    router.onTransportReady(first.run);
    router.onTransportLost(first.run);
    const next = controlledRun();
    router.onTransportReady(next.run);
    next.replies[0].resolve(makeOkResponse([]));
    await settle();
    router.dispatchBytes(makeChunk(1));
    expect(next.locates).toHaveLength(1);
    next.locates[0].resolve(makeOkResponse(["%1 @10 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([1]);
  });

  it("delivers a chunk that beat the attach-triggered bootstrap once it lands", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });

    router.dispatchBytes(makeChunk(5));
    expect(sink.chunks).toHaveLength(0);

    replies[0]!.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([5]);
  });

  it("delivers a chunk that beat a window-add refresh once it lands", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: windowScope(3) });
    replies[0]!.resolve(makeOkResponse([]));
    await settle();

    router.handleNotification({ type: "window-add", windowId: 3 });
    router.dispatchBytes(makeChunk(7));
    expect(sink.chunks).toHaveLength(0);
    replies[1]!.resolve(makeOkResponse(["%7 @3 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([7]);
  });

  it("keeps per-pane order: a held chunk is replayed before later chunks", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });

    router.dispatchBytes(makeChunk(5, new Uint8Array([1])));
    replies[0]!.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    router.dispatchBytes(makeChunk(5, new Uint8Array([2])));
    expect(sink.chunks.map((c) => c.data[0])).toEqual([1, 2]);
  });

  it("does not replay to a sink attached after the chunk arrived", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const early = makeSink();
    router.attachBytesSink(early, { scope: sessionScope(1) });
    router.dispatchBytes(makeChunk(5));
    const late = makeSink();
    router.attachBytesSink(late, { scope: sessionScope(1) });

    for (const r of replies) r.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(paneIdsOf(early)).toEqual([5]);
    expect(late.chunks).toHaveLength(0);
  });

  it("does not duplicate the chunk to pane- or server-scoped sinks", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    const server = makeSink();
    const pane = makeSink();
    router.attachBytesSink(server);
    router.attachBytesSink(pane, { scope: paneScope(5) });

    router.dispatchBytes(makeChunk(5));
    replies[0]!.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(paneIdsOf(server)).toEqual([5]);
    expect(paneIdsOf(pane)).toEqual([5]);
  });

  it("waits for the superseding bootstrap rather than dropping at the stale one", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    router.dispatchBytes(makeChunk(5));
    router.handleNotification({ type: "sessions-changed" });

    replies[0]!.resolve(makeOkResponse([])); // stale, places nothing
    await settle();
    expect(sink.chunks).toHaveLength(0);
    replies[1]!.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([5]);
  });

  it("seeds unaffected panes before the refreshed window answers", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    const session = trace(router, sessionScope(1));
    const staleWindow = trace(router, windowScope(9));
    router.onTransportReady(run);
    router.handleNotification({ type: "window-add", windowId: 9 });
    router.handleNotification({ type: "window-close", windowId: 9 });
    write(router, 5, "before seed");

    expect(replies.map(({ cmd }) => cmd)).toEqual([
      fullListing,
      windowListing(9),
      windowListing(9),
    ]);
    replies[0].resolve(makeOkResponse(["%5 @2 $1", "%9 @9 $1"]));
    await settle();
    expect(session.events).toEqual(["5:before seed"]);

    write(router, 9, "stale member");
    write(router, 5, "after seed");
    expect(session.events).toEqual(["5:before seed", "5:after seed"]);
    expect(staleWindow.events).toEqual([]);
    expect(locates.map(({ cmd }) => cmd)).toEqual([paneListing(9)]);

    replies[2].resolve(makeOkResponse());
    replies[1].resolve(makeOkResponse(["%9 @9 $1"]));
    locates[0].resolve(makeOkResponse());
    await settle();
    expect(session.events.filter((event) => event.startsWith("9:"))).toEqual(
      [],
    );
    expect(
      staleWindow.events.filter((event) => event.startsWith("9:")),
    ).toEqual([]);
    expect(replies.map(({ cmd }) => cmd)).toEqual([
      fullListing,
      windowListing(9),
      windowListing(9),
    ]);
  });

  it("a superseded refresh that fails does not remove the window", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: windowScope(3) });
    replies[0]!.resolve(makeOkResponse(["%7 @3 $1"]));
    await settle();

    router.handleNotification({ type: "window-add", windowId: 3 });
    router.handleNotification({ type: "window-add", windowId: 3 });
    replies[2]!.resolve(makeOkResponse(["%7 @3 $1"]));
    await settle();
    replies[1]!.reject(new Error("stale refresh failed"));
    await settle();
    router.dispatchBytes(makeChunk(7));
    expect(paneIdsOf(sink)).toEqual([7]);
  });

  it("reports unresolved output once and never replays it after recovery", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies, locates } = controlledRun();
    const sink = trace(router, sessionScope(1));
    router.onTransportReady(run);
    write(router, 5, "lost");
    const cause = new Error("listing refused");
    replies[0].reject(cause);
    await settle();
    locates[0].resolve(makeOkResponse());
    await settle();

    expect(errors).toMatchObject([
      { kind: "bootstrap", cause },
      { kind: "output-loss", reason: "unresolved", bytes: 4 },
    ]);
    router.handleNotification({ type: "sessions-changed" });
    replies[1].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    write(router, 5, "live");
    expect(sink.events).toEqual(["5:live"]);
    expect(errors).toHaveLength(2);
  });

  it.each(["abandoned", "replayed"])(
    "breaks an existing scoped stream only when held bytes are lost (%s)",
    async (fate) => {
      const errors: TopologyError[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (e) =>
        errors.push(e),
      );
      const { run, replies, locates } = controlledRun();
      const session = trace(router, sessionScope(1));
      const window = trace(router, windowScope(2));
      const retiring = trace(router, windowScope(2));
      const direct: string[] = [];
      const scoped: string[] = [];
      const stopped: string[] = [];
      attachLineSink(router, ({ line }) => direct.push(line), {
        scope: paneScope(5),
      });
      attachLineSink(router, ({ line }) => scoped.push(line), {
        scope: sessionScope(1),
      });
      const stop = attachLineSink(router, ({ line }) => stopped.push(line), {
        scope: windowScope(2),
      });
      const rows = makeOkResponse(["%5 @2 $1", "%6 @3 $1"]);
      router.onTransportReady(run);
      replies[0].resolve(rows);
      await settle();
      write(router, 5, "PRE");
      write(router, 6, "KEPT");
      router.handleNotification({ type: "window-add", windowId: 2 });
      write(router, 5, "LOST");
      expect(replies[1].cmd).toBe(windowListing(2));
      replies[1].reject(new Error("window"));
      await settle();
      expect(replies[2].cmd).toBe(fullListing);
      replies[2].reject(new Error("first fallback"));
      await settle();
      expect(locates[0].cmd).toBe(paneListing(5));
      locates[0].reject(new Error("pane"));
      await settle();
      expect(replies[3].cmd).toBe(fullListing);
      expect(window.events).toEqual(["5:PRE"]);
      const lost = fate === "abandoned";
      if (lost) {
        replies[3].reject(new Error("last fallback"));
        await settle();
        router.handleNotification({ type: "sessions-changed" });
        retiring.stop();
        retiring.stop();
        stop();
        expect(retiring.events).toEqual(["5:PRE", "gap 5", "end"]);
        expect(stopped).toEqual([]);
      }
      replies.at(-1)!.resolve(rows);
      await settle();
      write(router, 5, "POST\n");
      write(router, 6, "GOING\n");
      const middle = lost ? "gap 5" : "5:LOST";
      expect(window.events).toEqual(["5:PRE", middle, "5:POST\n"]);
      expect(session.events).toEqual([
        "5:PRE",
        "6:KEPT",
        middle,
        "5:POST\n",
        "6:GOING\n",
      ]);
      expect(scoped).toEqual([lost ? "POST" : "PRELOSTPOST", "KEPTGOING"]);
      expect(direct).toEqual(["PRELOSTPOST"]);
      expect(stopped).toEqual(lost ? [] : direct);
      expect(errors).toMatchObject([
        { kind: "window-refresh", windowId: 2 },
        { kind: "bootstrap" },
        { kind: "pane-lookup", paneId: 5 },
        ...(lost
          ? [
              { kind: "bootstrap" },
              { kind: "output-loss", reason: "unresolved", bytes: 4 },
            ]
          : []),
      ]);
      expect(locates).toHaveLength(1);
      expect(replies).toHaveLength(lost ? 5 : 4);
    },
  );

  it("checks a previously located pane again after its window closes", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    const reader = trace(router, sessionScope(1));
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse());
    await settle();
    write(router, 5, "before");
    locates[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();

    router.handleNotification({ type: "window-close", windowId: 2 });
    answerRefreshWith(replies, 2, []);
    await settle();
    write(router, 5, "after");
    expect(locates.map(({ cmd }) => cmd)).toEqual([
      paneListing(5),
      paneListing(5),
    ]);
    expect(reader.events).toEqual(["5:before"]);
    locates[1].resolve(makeOkResponse(["%5 @3 $1"]));
    await settle();
    expect(reader.events).toEqual(["5:before", "5:after"]);
  });

  it("accounts for an old connection's output on replacement and ignores a late failure", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    const first = controlledRun();
    const next = controlledRun();
    const reader = trace(router, sessionScope(1));
    router.onTransportReady(first.run);
    write(router, 5, "OLD");
    router.dispatchBytes(makeChunk(5, new Uint8Array(HELD_BYTES_LIMIT)));
    router.onTransportReady(next.run);
    next.replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    write(router, 5, "NEW");
    first.replies[0].reject(new Error("late"));
    await settle();
    write(router, 5, "END\n");
    expect(reader.events).toEqual(["gap undefined", "5:NEW", "5:END\n"]);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "overflow", bytes: 3 },
      { kind: "output-loss", reason: "disconnect", bytes: HELD_BYTES_LIMIT },
    ]);
  });

  // A seeded router with nothing in flight, and a session sink for $1.
  async function seeded(onError: (e: TopologyError) => void = () => undefined) {
    const router = new TopologyRouter(new DeliveryQueue(), onError);
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    replies.shift()!.resolve(makeOkResponse(["%1 @1 $1"]));
    await settle();
    return { router, run, replies, locates, sink };
  }

  it("delivers a new pane's output that beats its announcement, with one query about the pane", async () => {
    const s = await seeded();
    // split-window: %7 prints before the %layout-change that announces it.
    s.router.dispatchBytes(makeChunk(7));
    expect(s.locates.map((q) => q.cmd)).toEqual([paneListing(7)]);
    s.locates[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    expect(paneIdsOf(s.sink)).toEqual([7]);
    expect(s.replies).toEqual([]);
  });

  it("a failed locate reports once and re-places the pane server-wide", async () => {
    const errors: Error[] = [];
    const s = await seeded((e) => errors.push(e));
    s.router.dispatchBytes(makeChunk(7));
    s.locates[0]!.reject(new Error("boom"));
    await settle();
    expect(s.replies.map((q) => q.cmd)).toEqual([fullListing]);
    // More output while the bootstrap is out asks nothing more about %7.
    s.router.dispatchBytes(makeChunk(7));
    s.replies[0]!.resolve(makeOkResponse(["%1 @1 $1", "%7 @1 $1"]));
    await settle();
    expect(paneIdsOf(s.sink)).toEqual([7, 7]);
    expect(s.locates).toHaveLength(1);
    expect(errors.map((e) => e.message)).toEqual([
      "topology locate of %7 failed: boom",
    ]);
  });

  it.each([
    {
      name: "empty refusal",
      reply: makeRefusedResponse(),
      cause: TmuxCommandError,
    },
    {
      name: "diagnostic for another pane",
      reply: makeRefusedResponse(["can't find pane: %9"]),
      cause: TmuxCommandError,
    },
    {
      name: "malformed row",
      reply: makeOkResponse(["%5 a bad row"]),
      cause: TmuxReplyFormatError,
    },
    {
      name: "out-of-range window ID",
      reply: makeOkResponse(["%5 @4294967296 $1"]),
      cause: TmuxReplyFormatError,
    },
    {
      name: "row for another pane",
      reply: makeOkResponse(["%9 @2 $1"]),
      cause: TmuxReplyFormatError,
    },
  ])(
    "keeps a live pane after a pane lookup returns $name",
    async ({ reply, cause }) => {
      const errors: TopologyError[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (error) =>
        errors.push(error),
      );
      const direct: string[] = [];
      attachLineSink(router, ({ line }) => direct.push(line), {
        scope: paneScope(5),
      });
      const scoped = trace(router, sessionScope(1));
      const { run, replies, locates } = controlledRun();
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
      await settle();

      write(router, 5, "tail");
      router.handleNotification(layoutChange(2, LAYOUT_4));
      expect(locates.map(({ cmd }) => cmd)).toEqual([paneListing(5)]);
      answerRefreshWith(replies, 2, ["%4 @2 $1"]);
      await settle();
      locates[0].resolve(reply);
      await settle();

      expect(direct).toEqual([]);
      expect(errors).toMatchObject([
        { kind: "pane-lookup", paneId: 5, cause: expect.any(cause) },
      ]);
      expect(errors[0].cause).toMatchObject({ output: reply.output });
      expect(replies.at(-1)?.cmd).toBe(fullListing);
      replies.at(-1)!.resolve(makeOkResponse(["%4 @2 $1", "%5 @3 $1"]));
      await settle();
      write(router, 5, "-live\n");
      expect(direct).toEqual(["tail-live"]);
      expect(scoped.events.at(-1)).toBe("5:-live\n");
      expect(errors).toHaveLength(1);
    },
  );

  it("locates no pane a query already in flight places", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    // Busy panes print while the bootstrap is out; it places all of them.
    for (const id of [5, 6, 7]) router.dispatchBytes(makeChunk(id));
    replies[0]!.resolve(makeOkResponse(["%5 @1 $1", "%6 @1 $1", "%7 @1 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([5, 6, 7]);
    expect(locates).toEqual([]);
  });

  it("a pane the bootstrap missed is located once it has answered", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    // %7 was created after the bootstrap ran, and prints before its
    // announcement arrives.
    router.dispatchBytes(makeChunk(7));
    replies[0]!.resolve(makeOkResponse(["%1 @1 $1"]));
    await settle();
    expect(locates.map((q) => q.cmd)).toEqual([paneListing(7)]);
    locates[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    expect(paneIdsOf(sink)).toEqual([7]);
    expect(replies).toHaveLength(1);
  });

  it("reports lost bytes while an empty pane listing confirms absence", async () => {
    const errors: TopologyError[] = [];
    const s = await seeded((e) => errors.push(e));
    s.router.dispatchBytes(makeChunk(7));
    s.locates[0]!.resolve(makeOkResponse());
    await settle();
    expect(s.locates).toHaveLength(1);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "unresolved", bytes: 1 },
    ]);
    expect(s.replies).toEqual([]);
    expect(s.sink.chunks).toEqual([]);
  });

  it("holds nothing past a lost connection, and locates again on the next", async () => {
    const errors: TopologyError[] = [];
    const s = await seeded((e) => errors.push(e));
    s.router.dispatchBytes(makeChunk(7));
    s.router.onTransportLost(s.run);
    // The next connection's bootstrap is out before the old locate settles.
    const next = controlledRun();
    s.router.onTransportReady(next.run);
    s.locates[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    expect(s.replies).toEqual([]);
    next.replies[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    // The next server's %7 is not the one that printed before the loss.
    expect(s.sink.chunks).toEqual([]);
    s.router.dispatchBytes(makeChunk(8));
    expect(next.locates).toHaveLength(1);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "disconnect", bytes: 1 },
    ]);
  });

  it("holds nothing past a new connection announced without a loss", async () => {
    const s = await seeded();
    s.router.dispatchBytes(makeChunk(7));
    // An adapter may announce ready again with no lost before it.
    const next = controlledRun();
    s.router.onTransportReady(next.run);
    next.replies[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    s.locates[0]!.resolve(makeOkResponse(["%7 @1 $1"]));
    await settle();
    // The next server's %7 is not the one that printed before.
    expect(s.sink.chunks).toEqual([]);
  });

  it("places a pane through both session links without changing its sibling", async () => {
    const router = newRouter();
    const first = trace(router, sessionScope(1));
    const second = trace(router, sessionScope(2));
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%1 @1 $1", "%1 @1 $2"]));
    await settle();

    write(router, 7, "early");
    expect(locates.map(({ cmd }) => cmd)).toEqual([paneListing(7)]);
    locates[0].resolve(makeOkResponse(["%7 @1 $1", "%7 @1 $2"]));
    await settle();
    write(router, 1, "sibling");

    expect(first.events).toEqual(["7:early", "1:sibling"]);
    expect(second.events).toEqual(first.events);
    expect(replies.map(({ cmd }) => cmd)).toEqual([fullListing]);
  });

  it("locates an unannounced pane for idle suppression with no topology sink", async () => {
    const router = newRouter({ idlePaneSuppression: true });
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    replies.shift()!.resolve(makeOkResponse(["%1 @1 $1"]));
    await settle();
    router.dispatchBytes(makeChunk(7));
    expect(locates.map((q) => q.cmd)).toEqual([paneListing(7)]);
  });

  it("replays the bytes as they arrived, not a buffer reused since", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    const buf = new Uint8Array([1]);
    router.dispatchBytes(makeChunk(5, buf));
    buf[0] = 9;

    replies[0]!.resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(sink.chunks.map((c) => c.data[0])).toEqual([1]);
  });

  it("interrupts only the readers that missed a refused middle chunk", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies } = controlledRun();
    const pane = trace(router, paneScope(5));
    const session = trace(router, sessionScope(1));
    const window = trace(router, windowScope(2));
    const lines: string[] = [];
    attachLineSink(router, ({ line }) => lines.push(line), {
      scope: sessionScope(1),
    });
    router.onTransportReady(run);
    write(router, 5, "PRE");
    write(router, 6, "KEPT");
    router.dispatchBytes(makeChunk(9, new Uint8Array(HELD_BYTES_LIMIT - 7)));
    write(router, 5, "LOST");
    const late = trace(router, sessionScope(1));

    replies
      .at(-1)!
      .resolve(makeOkResponse(["%5 @2 $1", "%6 @2 $1", "%9 @9 $2"]));
    await settle();
    write(router, 5, "POST\n");
    write(router, 6, "GOING\n");

    const replay = ["5:PRE", "6:KEPT", "gap 5", "5:POST\n", "6:GOING\n"];
    expect(session.events).toEqual(replay);
    expect(window.events).toEqual(replay);
    expect(lines).toEqual(["POST", "KEPTGOING"]);
    expect(late.events).toEqual(["5:POST\n", "6:GOING\n"]);
    expect(pane.events).toEqual(["5:PRE", "5:LOST", "5:POST\n"]);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "overflow", bytes: 4 },
    ]);
  });

  it.each([
    "one chunk",
    "split across the limit",
    "split at the limit",
  ] as const)(
    "retains the same byte prefix and one gap with %s",
    async (split) => {
      const errors: TopologyError[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (error) =>
        errors.push(error),
      );
      const { run, replies } = controlledRun();
      const prefix = Buffer.alloc(HELD_BYTES_LIMIT, 65);
      prefix.write("boundary", HELD_BYTES_LIMIT - 8);
      const body = Buffer.concat([prefix, Buffer.from("refused")]);
      const live = Buffer.from("live");
      const chunks =
        split === "one chunk"
          ? [body]
          : split === "split across the limit"
            ? [
                body.subarray(0, HELD_BYTES_LIMIT - 3),
                body.subarray(HELD_BYTES_LIMIT - 3, HELD_BYTES_LIMIT + 2),
                body.subarray(HELD_BYTES_LIMIT + 2),
              ]
            : [prefix, body.subarray(HELD_BYTES_LIMIT)];

      function collect(scope?: PaneScope) {
        const events: (Uint8Array | number | "end" | undefined)[] = [];
        router.attachBytesSink(
          {
            write: ({ data }) => events.push(data),
            gap: (id) => events.push(id),
            end: () => events.push("end"),
          },
          { scope },
        );
        return events;
      }
      const readers = [
        collect(sessionScope(1)),
        collect(sessionScope(1)),
        collect(windowScope(2)),
      ];
      const direct = [collect(paneScope(5)), collect()];
      router.onTransportReady(run);
      for (const chunk of chunks) router.dispatchBytes(makeChunk(5, chunk));
      for (const events of readers) expect(events).toEqual([]);

      replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      router.dispatchBytes(makeChunk(5, live));
      router.onTransportClose();
      for (const events of readers) {
        const gap = events.indexOf(5);
        expect(gap).toBeGreaterThan(0);
        expect(
          Buffer.concat(events.slice(0, gap) as Uint8Array[]).equals(prefix),
        ).toBe(true);
        expect(events.slice(gap)).toEqual([5, live, "end"]);
      }
      for (const events of direct) {
        expect(events.at(-1)).toBe("end");
        expect(
          Buffer.concat(events.slice(0, -1) as Uint8Array[]).equals(
            Buffer.concat([body, live]),
          ),
        ).toBe(true);
      }
      expect(errors).toMatchObject([
        { kind: "output-loss", reason: "overflow", bytes: 7 },
      ]);
    },
  );

  it.each(["close", "disconnect"] as const)(
    "accounts for retained and refused bytes once when the listing is interrupted by %s",
    async (reason) => {
      const errors: TopologyError[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (error) =>
        errors.push(error),
      );
      const { run, replies } = controlledRun();
      const session = trace(router, sessionScope(1));
      const window = trace(router, windowScope(2));
      const direct = makeSink();
      router.attachBytesSink(direct, { scope: paneScope(5) });
      router.onTransportReady(run);
      router.dispatchBytes(makeChunk(5, new Uint8Array(HELD_BYTES_LIMIT + 2)));
      router.dispatchBytes(makeChunk(5, new Uint8Array(3)));

      if (reason === "disconnect") router.onTransportLost(run);
      router.onTransportClose();
      // No scoped reader had been admitted for this pane.
      expect(session.events).toEqual(["end"]);
      expect(window.events).toEqual(session.events);
      expect(direct.chunks.map(({ data }) => data.length)).toEqual([
        HELD_BYTES_LIMIT + 2,
        3,
      ]);
      expect(direct.ended).toBe(1);
      const accounted = [
        { kind: "output-loss", reason: "overflow", bytes: 5 },
        { kind: "output-loss", reason, bytes: HELD_BYTES_LIMIT },
      ];
      expect(errors).toMatchObject(accounted);

      replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      expect(session.events).toEqual(["end"]);
      expect(window.events).toEqual(session.events);
      expect(errors).toMatchObject(accounted);
    },
  );

  it("excludes a known out-of-scope suffix from the hold budget", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies, locates } = controlledRun();
    const session = trace(router, sessionScope(1));
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%6 @3 $2"]));
    await settle();

    router.handleNotification({
      type: "window-pane-changed",
      windowId: 4,
      paneId: 5,
    });
    write(router, 5, "A");
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 3,
      paneId: 5,
    });
    router.dispatchBytes(makeChunk(5, new Uint8Array(HELD_BYTES_LIMIT)));
    write(router, 7, "later");
    expect(session.events).toEqual([]);
    expect(locates.map(({ cmd }) => cmd)).toEqual([paneListing(7)]);
    locates[0].resolve(makeOkResponse(["%7 @7 $1"]));
    await settle();
    expect(session.events).toEqual(["7:later"]);

    const oldWindow = replies
      .filter(({ cmd }) => cmd === windowListing(4))
      .at(-1)!;
    oldWindow.resolve(makeOkResponse(["%8 @4 $1"]));
    await settle();
    expect(session.events).toEqual(["7:later", "5:A", "gap 5"]);
    expect(errors).toEqual([]);
  });

  it("releases the budget of a detached reader for new held output", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies } = controlledRun();
    const old = makeSink();
    const dispose = router.attachBytesSink(old, { scope: sessionScope(1) });
    router.onTransportReady(run);
    router.dispatchBytes(makeChunk(5, new Uint8Array(HELD_BYTES_LIMIT)));
    const next = trace(router, sessionScope(2));
    dispose();
    write(router, 6, "new");
    replies[1].resolve(makeOkResponse(["%5 @2 $1", "%6 @3 $2"]));
    await settle();
    expect(next.events).toEqual(["6:new"]);
    expect(old.chunks).toEqual([]);
    expect(old.ended).toBe(1);
    expect(errors).toEqual([]);
  });

  // %4 and %5 start in @2/$1, %6 in @3/$2. Another client moves %5 into @3,
  // and %4 and %5 print before the refreshes that follow the move reply.
  const LAYOUT_4 = "b261,80x24,0,0,4";
  const LAYOUT_6_5 = "821f,80x24,0,0{40x24,0,0,6,39x24,41,0,5}";
  const BEFORE = ["%4 @2 $1", "%5 @2 $1", "%6 @3 $2"];
  const AFTER = { 2: ["%4 @2 $1"], 3: ["%6 @3 $2", "%5 @3 $2"] };

  // Answer the latest refresh of `@windowId` (or, for "all", the latest
  // list-panes -a) with the post-move panes.
  function answerRefresh(
    replies: ReturnType<typeof controlledRun>["replies"],
    windowId: 2 | 3 | "all",
  ) {
    const command = windowId === "all" ? fullListing : windowListing(windowId);
    const r = [...replies].reverse().find((q) => q.cmd === command);
    if (r === undefined) throw new Error(`expected ${command}`);
    r.resolve(
      makeOkResponse(
        windowId === "all" ? [...AFTER[2], ...AFTER[3]] : AFTER[windowId],
      ),
    );
  }

  // Answer the locate with only this pane, once per link of its new window.
  function answerLocate(
    locates: ReturnType<typeof controlledRun>["locates"],
    paneId: number,
    windowId: 2 | 3,
  ) {
    const r = [...locates].reverse().find((q) => q.cmd === paneListing(paneId));
    if (r === undefined) throw new Error(`expected ${paneListing(paneId)}`);
    r.resolve(
      makeOkResponse(
        AFTER[windowId].filter((row) => row.startsWith(`%${paneId} `)),
      ),
    );
  }

  const asked = (
    replies: ReturnType<typeof controlledRun>["replies"],
    command: string,
  ) => replies.filter((q) => q.cmd === command).length;

  function answerRefreshWith(
    replies: ReturnType<typeof controlledRun>["replies"],
    windowId: number,
    lines: string[],
  ) {
    const r = replies.at(-1);
    if (r === undefined || r.cmd !== windowListing(windowId))
      throw new Error(`expected ${windowListing(windowId)}`);
    r.resolve(makeOkResponse(lines));
  }

  function layoutChange(windowId: number, layout: string) {
    return {
      type: "layout-change" as const,
      windowId,
      ...windowLayoutFields(layout, layout, "*"),
    };
  }

  async function movedPane(
    layoutChanges: [number, string][],
    onError: (e: TopologyError) => void = () => undefined,
  ) {
    const router = new TopologyRouter(new DeliveryQueue(), onError);
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const oldSession = makeSink();
    const newSession = makeSink();
    const newWindow = makeSink();
    const pane = makeSink();
    router.attachBytesSink(oldSession, { scope: sessionScope(1) });
    router.attachBytesSink(newSession, { scope: sessionScope(2) });
    router.attachBytesSink(newWindow, { scope: windowScope(3) });
    router.attachBytesSink(pane, { scope: paneScope(5) });
    for (const r of replies.splice(0)) r.resolve(makeOkResponse(BEFORE));
    await settle();
    for (const [windowId, layout] of layoutChanges) {
      router.handleNotification(layoutChange(windowId, layout));
    }
    router.dispatchBytes(makeChunk(4));
    router.dispatchBytes(makeChunk(5));
    return {
      router,
      run,
      replies,
      locates,
      oldSession,
      newSession,
      newWindow,
      pane,
    };
  }

  it("routes a moved pane's output to its new window and session, not its old ones", async () => {
    const s = await movedPane([
      [2, LAYOUT_4],
      [3, LAYOUT_6_5],
    ]);
    expect(paneIdsOf(s.pane)).toEqual([5]);
    expect(paneIdsOf(s.oldSession)).toEqual([4]);

    // tmux answers in order: %5's locate before @3's refresh, which was sent
    // after it and so owns @3. The locate's listing is stale and starts nothing.
    answerRefresh(s.replies, 2);
    answerLocate(s.locates, 5, 3);
    await settle();
    expect(paneIdsOf(s.newSession)).toEqual([5]);
    expect(asked(s.replies, windowListing(3))).toBe(1);
    answerRefresh(s.replies, 3);
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([5]);
    expect(paneIdsOf(s.newWindow)).toEqual([5]);
    expect(asked(s.replies, fullListing)).toBe(0);
  });

  it.each([true, false])(
    "stops routing to the source after a listing finds a move with intervening output=%s",
    async (interveningOutput) => {
      const errors: TopologyError[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (error) =>
        errors.push(error),
      );
      const { run, replies } = controlledRun();
      const source = trace(router, windowScope(2));
      const oldSession = trace(router, sessionScope(1));
      const nextSession = trace(router, sessionScope(2));
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
      await settle();

      router.handleNotification({ type: "sessions-changed" });
      const listing = replies.at(-1)!;
      expect(listing.cmd).toBe(fullListing);
      if (interveningOutput) write(router, 5, "during listing");
      router.handleNotification({ type: "window-add", windowId: 3 });
      const refresh = replies.at(-1)!;
      expect(refresh.cmd).toBe(windowListing(3));
      listing.resolve(makeOkResponse(["%4 @2 $1", "%5 @3 $2"]));
      await settle();

      const onlyWrites = (events: string[]) =>
        events.filter((event) => event.startsWith("5:"));
      const sourceWrites = interveningOutput ? ["5:during listing"] : [];
      write(router, 5, "while links are unknown");
      expect(onlyWrites(source.events)).toEqual(sourceWrites);
      expect(onlyWrites(oldSession.events)).toEqual(sourceWrites);
      expect(nextSession.events).toEqual([]);

      refresh.resolve(makeOkResponse(["%5 @3 $2"]));
      await settle();
      write(router, 5, "confirmed");
      expect(onlyWrites(source.events)).toEqual(sourceWrites);
      expect(onlyWrites(oldSession.events)).toEqual(sourceWrites);
      expect(onlyWrites(nextSession.events)).toEqual([
        "5:while links are unknown",
        "5:confirmed",
      ]);
      expect(errors).toEqual([]);
      router.onTransportClose();
    },
  );

  it("settles held output before a lookup contradicted by a newer full listing answers", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies, locates } = controlledRun();
    const session = makeSink();
    router.attachBytesSink(session, { scope: sessionScope(1) });
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse());
    await settle();
    write(router, 5, "missing");
    expect(locates.map(({ cmd }) => cmd)).toEqual([paneListing(5)]);

    router.handleNotification({ type: "sessions-changed" });
    replies[1].resolve(makeOkResponse());
    await settle();
    expect(session.chunks).toEqual([]);
    const accounted = [{ kind: "output-loss", reason: "unresolved", bytes: 7 }];
    expect(errors).toMatchObject(accounted);

    locates[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    expect(session.chunks).toEqual([]);
    expect(errors).toMatchObject(accounted);
  });

  it("keeps newer destination membership after a source listing answers last", async () => {
    const router = newRouter();
    const source = trace(router, windowScope(2));
    const destination = trace(router, windowScope(3));
    const linked = trace(router, sessionScope(3));
    const direct = trace(router, paneScope(5));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%4 @2 $1", "%6 @3 $2"]));
    await Promise.resolve();

    router.handleNotification(layoutChange(2, "0000,80x24,0,0,4"));
    const staleSource = replies.at(-1)!;
    router.handleNotification({ type: "window-add", windowId: 3 });
    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "held");
    expect(direct.events).toEqual(["5:held"]);
    expect(destination.events).toEqual(["5:held"]);
    expect(linked.events).toEqual([]);

    replies
      .at(-1)!
      .resolve(makeOkResponse([...AFTER[3], "%5 @3 $3", "%6 @3 $3"]));
    await Promise.resolve();
    staleSource.resolve(makeOkResponse(BEFORE.slice(0, 2)));
    await Promise.resolve();
    write(router, 5, "live");
    expect(source.events).toEqual([]);
    expect(destination.events).toEqual(["5:held", "5:live"]);
    expect(linked.events).toEqual(destination.events);
    expect(direct.events).toEqual(destination.events);
  });

  it("routes a move and its reversal before any listing answers", async () => {
    const router = newRouter();
    const a = trace(router, windowScope(2));
    const b = trace(router, windowScope(3));
    const first = trace(router, sessionScope(1));
    const second = trace(router, sessionScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(BEFORE));
    await Promise.resolve();

    write(router, 5, "prefix");
    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "three\n");
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 2,
      paneId: 5,
    });
    write(router, 5, "two\n");
    expect(a.events).toEqual(["5:prefix", "gap 5", "5:two\n"]);
    expect(b.events).toEqual(["5:three\n", "gap 5"]);
    expect(first.events).toEqual(a.events);
    expect(second.events).toEqual(b.events);
    for (const reply of replies.slice(1).reverse()) {
      reply.resolve(
        makeOkResponse(
          reply.cmd === windowListing(2) ? BEFORE.slice(0, 2) : [BEFORE[2]],
        ),
      );
      await Promise.resolve();
    }
    expect(a.events).toEqual(first.events);
    expect(b.events).toEqual(second.events);
    expect(a.events).toHaveLength(3);
    expect(b.events).toHaveLength(2);
    router.onTransportClose();
  });

  it("replays missing session links for the window that received the bytes", async () => {
    const router = newRouter();
    const a = trace(router, windowScope(2));
    const b = trace(router, windowScope(3));
    const first = trace(router, sessionScope(1));
    const second = trace(router, sessionScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(BEFORE.slice(0, 2)));
    await Promise.resolve();

    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "three");
    router.handleNotification({ type: "pause", paneId: 5 });
    router.handleNotification({ type: "continue", paneId: 5 });
    router.handleNotification({
      type: "window-pane-changed",
      paneId: 5,
      windowId: 2,
    });
    write(router, 5, "two");
    expect(a.events).toEqual(["5:two"]);
    expect(b.events).toEqual(["5:three", "gap 5"]);
    expect(first.events).toEqual([]);
    expect(second.events).toEqual([]);

    const bReply = [...replies]
      .reverse()
      .find(({ cmd }) => cmd === windowListing(3))!;
    bReply.resolve(makeOkResponse(["%6 @3 $2"]));
    await Promise.resolve();
    expect(first.events).toEqual(["5:two"]);
    expect(second.events).toEqual(["5:three", "gap 5"]);
    router.onTransportClose();
  });

  it("honors a newer active-pane report over an older contradictory bootstrap", async () => {
    const router = newRouter();
    const a = trace(router, windowScope(2));
    const b = trace(router, windowScope(3));
    const oldSession = trace(router, sessionScope(1));
    const currentSession = trace(router, sessionScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse([...AFTER[2], ...AFTER[3]]));
    await Promise.resolve();

    router.handleNotification({ type: "sessions-changed" });
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 3,
      paneId: 5,
    });
    replies[1].resolve(makeOkResponse(BEFORE));
    await Promise.resolve();
    write(router, 5, "three");
    expect(a.events).toEqual([]);
    expect(oldSession.events).toEqual([]);
    expect(b.events).toEqual(["5:three"]);
    expect(currentSession.events).toEqual(b.events);
    router.onTransportClose();
  });

  it("keeps the active pane's new window across a period with no scoped readers", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    const first = trace(router, windowScope(2));
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1"]));
    await settle();
    first.stop();

    router.handleNotification({
      type: "window-pane-changed",
      windowId: 3,
      paneId: 5,
    });
    const source = trace(router, windowScope(2));
    const destination = trace(router, windowScope(3));
    write(router, 5, "only in @3");

    expect(source.events).toEqual([]);
    expect(destination.events).toEqual(["5:only in @3"]);
    expect(first.events).toEqual(["end"]);
  });

  it.each([
    ["active-pane report", "pane lookup"],
    ["active-pane report", "window refresh"],
    ["parsed layout", "pane lookup"],
    ["parsed layout", "window refresh"],
  ] as const)(
    "retains a %s for an untracked pane when an older %s is pending after detach",
    async (report, query) => {
      const router = newRouter();
      const { run, replies, locates } = controlledRun();
      const first = trace(router, windowScope(2));
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse());
      await settle();

      if (query === "pane lookup") write(router, 5, "before detach");
      else router.handleNotification({ type: "window-add", windowId: 2 });
      const stale = query === "pane lookup" ? locates.at(-1) : replies.at(-1);
      if (stale === undefined) throw new Error("expected a pending listing");
      expect(stale.cmd).toBe(
        query === "pane lookup" ? paneListing(5) : windowListing(2),
      );
      first.stop();

      const requests = replies.length + locates.length;
      router.handleNotification(
        report === "parsed layout"
          ? layoutChange(3, LAYOUT_6_5)
          : { type: "window-pane-changed", windowId: 3, paneId: 5 },
      );
      expect(replies.length + locates.length).toBe(requests);

      const source = trace(router, windowScope(2));
      const destination = trace(router, windowScope(3));
      stale.resolve(makeOkResponse(["%5 @2 $1"]));
      await settle();
      write(router, 5, "after reattach");
      expect(first.events).toEqual(["end"]);
      expect(source.events).toEqual([]);
      expect(destination.events).toEqual(["5:after reattach"]);
      router.onTransportClose();
    },
  );

  it("invalidates a contradicted source window while only direct readers are attached", async () => {
    const router = newRouter();
    const server = trace(router);
    const oldWindow = trace(router, windowScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(BEFORE));
    await Promise.resolve();
    write(router, 5, "original");
    oldWindow.stop();

    router.handleNotification(layoutChange(2, LAYOUT_4));
    const source = trace(router, windowScope(2));
    const destination = trace(router, windowScope(3));
    write(router, 5, "moved");
    expect(server.events).toEqual(["5:original", "5:moved"]);
    expect(source.events).toEqual([]);
    expect(destination.events).toEqual([]);
    replies.at(-1)!.resolve(makeOkResponse([...AFTER[2], ...AFTER[3]]));
    await Promise.resolve();
    expect(source.events).toEqual([]);
    expect(destination.events).toEqual(["5:moved"]);
    router.onTransportClose();
  });

  it("finishes a pane after definitive absence even when newer window refreshes also omit it", async () => {
    const router = newRouter();
    const direct: string[] = [];
    const scoped: string[] = [];
    attachLineSink(router, ({ line }) => direct.push(line));
    attachLineSink(router, ({ line }) => scoped.push(line), {
      scope: windowScope(2),
    });
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(BEFORE));
    await Promise.resolve();
    write(router, 5, "final");
    router.handleNotification(layoutChange(2, LAYOUT_4));
    router.handleNotification(
      layoutChange(2, "821f,80x24,0,0{40x24,0,0,4,39x24,41,0,6}"),
    );
    replies.at(-1)!.resolve(makeOkResponse(["%4 @2 $1", "%6 @2 $1"]));
    await Promise.resolve();
    replies[1].resolve(makeOkResponse(["%4 @2 $1"]));
    await Promise.resolve();
    locates[0].resolve(makeOkResponse());
    await Promise.resolve();
    expect(direct).toEqual(["final"]);
    expect(scoped).toEqual(["final"]);
    router.onTransportClose();
  });

  it.each(["close", "layout"] as const)(
    "verifies current absence after a %s outdates a locate and its output",
    async (trigger) => {
      const router = newRouter();
      const direct: string[] = [];
      attachLineSink(router, ({ line }) => direct.push(line));
      trace(router, windowScope(2));
      const { run, replies, locates } = controlledRun();
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%4 @2 $1"]));
      await Promise.resolve();
      write(router, 5, "first");
      write(router, 5, " second");
      if (trigger === "close") {
        router.handleNotification({ type: "window-close", windowId: 9 });
        replies[1].resolve(makeOkResponse());
      } else {
        router.handleNotification(layoutChange(2, LAYOUT_4));
        replies[1].resolve(makeOkResponse(["%4 @2 $1"]));
      }
      locates[0].resolve(makeOkResponse());
      await Promise.resolve();
      await Promise.resolve();
      expect(replies.at(-1)?.cmd).toBe(fullListing);
      expect(direct).toEqual([]);
      replies.at(-1)!.resolve(makeOkResponse(["%4 @2 $1"]));
      await Promise.resolve();
      expect(direct).toEqual(["first second"]);
      router.onTransportClose();
    },
  );

  it.each([
    "last scoped reader detaches",
    "shared window survives unlink",
  ] as const)("confirms pane retirement when %s", async (outcome) => {
    const router = newRouter();
    const direct: string[] = [];
    const scoped: string[] = [];
    attachLineSink(router, ({ line }) => direct.push(line));
    const stopScoped = attachLineSink(router, ({ line }) => scoped.push(line), {
      scope: windowScope(2),
    });
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(
      makeOkResponse(["%5 @2 $1", "%5 @2 $2", "%6 @2 $1", "%6 @2 $2"]),
    );
    await Promise.resolve();
    write(router, 5, "tail");
    router.handleNotification({ type: "window-close", windowId: 2 });
    if (outcome === "last scoped reader detaches") {
      stopScoped();
      replies[1].resolve(makeOkResponse());
    } else replies[1].resolve(makeOkResponse(["%6 @2 $2"]));
    await Promise.resolve();
    await Promise.resolve();
    const check = replies.at(-1)!;
    expect(check.cmd).toBe(fullListing);
    expect(direct).toEqual([]);
    expect(locates).toHaveLength(0);
    check.resolve(
      makeOkResponse(
        outcome === "shared window survives unlink" ? ["%6 @2 $2"] : [],
      ),
    );
    await Promise.resolve();
    expect(direct).toEqual(["tail"]);
    expect(scoped).toEqual(["tail"]);
    router.onTransportClose();
  });

  it("gives late session readers known bytes immediately while older output waits for links", async () => {
    const router = newRouter();
    const original = trace(router, sessionScope(1));
    const other = trace(router, sessionScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
    await Promise.resolve();

    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "uncertain");
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 2,
      paneId: 5,
    });
    const late = trace(router, sessionScope(1));
    write(router, 5, "known");
    expect(late.events).toEqual(["5:known"]);
    expect(original.events).toEqual([]);
    expect(other.events).toEqual([]);
    late.stop();

    replies
      .at(-1)!
      .resolve(
        makeOkResponse(["%4 @2 $1", "%5 @2 $1", "%6 @3 $1", "%6 @3 $2"]),
      );
    await Promise.resolve();
    expect(original.events).toEqual(["5:uncertain", "5:known"]);
    expect(other.events).toEqual(["5:uncertain", "gap 5"]);
    expect(late.events).toEqual(["5:known", "end"]);
    router.onTransportClose();
  });

  it.each(["close", "loss and close in one step"] as const)(
    "delivers a known suffix after an unresolved prefix on %s",
    async (ending) => {
      const errors: TopologyError[] = [];
      const delivery = new DeliveryQueue();
      const router = new TopologyRouter(delivery, (error) =>
        errors.push(error),
      );
      const original = trace(router, sessionScope(1));
      const lines: string[] = [];
      attachLineSink(router, ({ line }) => lines.push(line), {
        scope: sessionScope(1),
        onGap: () => lines.push("gap"),
      });
      const { run, replies } = controlledRun();
      router.onTransportReady(run);
      replies[0].resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
      await settle();

      router.handleNotification(layoutChange(3, LAYOUT_6_5));
      write(router, 5, "uncertain");
      router.handleNotification({
        type: "window-pane-changed",
        windowId: 2,
        paneId: 5,
      });
      const late = trace(router, sessionScope(1));
      write(router, 5, "known");
      expect(original.events).toEqual([]);
      expect(late.events).toEqual(["5:known"]);

      delivery.step(() => {
        if (ending !== "close") router.onTransportLost(run);
        router.onTransportClose();
      });
      expect(original.events).toEqual(["gap 5", "5:known", "end"]);
      expect(late.events).toEqual(["5:known", "end"]);
      expect(lines).toEqual(["gap", "known"]);
      const accounted = [
        {
          kind: "output-loss",
          reason: ending === "close" ? "close" : "disconnect",
          bytes: 9,
        },
      ];
      expect(errors).toMatchObject(accounted);

      replies.at(-1)!.resolve(makeOkResponse(["%5 @3 $1"]));
      await settle();
      expect(original.events).toEqual(["gap 5", "5:known", "end"]);
      expect(lines).toEqual(["gap", "known"]);
      expect(errors).toMatchObject(accounted);
    },
  );

  it("keeps a held suffix's confirmed session when the window's links change again", async () => {
    const errors: TopologyError[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (error) =>
      errors.push(error),
    );
    const { run, replies } = controlledRun();
    const first = trace(router, sessionScope(1));
    const second = trace(router, sessionScope(2));
    const latest = trace(router, sessionScope(3));
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse());
    await settle();

    router.handleNotification({
      type: "window-pane-changed",
      windowId: 2,
      paneId: 5,
    });
    write(router, 5, "A");
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 3,
      paneId: 5,
    });
    write(router, 5, "B");
    answerRefreshWith(replies, 3, ["%5 @3 $2"]);
    await settle();
    expect(second.events).toEqual([]);

    router.handleNotification({ type: "window-add", windowId: 3 });
    const newLinks = replies.at(-1)!;
    expect(newLinks.cmd).toBe(windowListing(3));
    const oldWindow = replies
      .filter(({ cmd }) => cmd === windowListing(2))
      .at(-1)!;
    oldWindow.resolve(makeOkResponse(["%4 @2 $1"]));
    await settle();
    expect(first.events).toContain("5:A");
    expect(second.events).toEqual(["5:B"]);
    expect(latest.events).toEqual([]);
    expect(errors).toEqual([]);

    newLinks.resolve(makeOkResponse(["%5 @3 $3"]));
    await settle();
    write(router, 5, "C");
    expect(latest.events).toEqual(["5:C"]);
    expect(second.events.filter((event) => event.startsWith("5:"))).toEqual([
      "5:B",
    ]);
    expect(errors).toEqual([]);
  });

  it("replays a newly placed suffix to late readers while earlier placements are unresolved", async () => {
    const router = newRouter();
    const original = trace(router, sessionScope(1));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
    await Promise.resolve();

    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "uncertain");
    const late = trace(router, sessionScope(1));
    const bootstrap = replies.at(-1)!;
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 4,
      paneId: 5,
    });
    write(router, 5, "second");
    expect(late.events).toEqual([]);
    expect(original.events).toEqual([]);

    const window = replies.find(({ cmd }) => cmd === windowListing(4))!;
    window.resolve(makeOkResponse(["%7 @4 $1", "%5 @4 $1"]));
    await Promise.resolve();
    write(router, 5, "third");
    expect(late.events).toEqual(["5:second", "5:third"]);
    expect(original.events).toEqual([]);
    late.stop();

    bootstrap.resolve(
      makeOkResponse(["%4 @2 $1", "%6 @3 $1", "%7 @4 $1", "%5 @4 $1"]),
    );
    await Promise.resolve();
    expect(original.events).toEqual(["5:uncertain", "5:second", "5:third"]);
    expect(late.events).toEqual(["5:second", "5:third", "end"]);
    router.onTransportClose();
  });

  it("reconciles a pending idle Pause when a move can admit the pane", async () => {
    const router = newRouter({ idlePaneSuppression: true });
    const reader = trace(router, sessionScope(2));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    replies[0].resolve(makeOkResponse(["%5 @2 $1", "%6 @3 $2"]));
    await Promise.resolve();
    const pause = replies[1];
    expect(pause.cmd).toContain("%5:pause");

    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    write(router, 5, "live");
    expect(reader.events).toEqual(["5:live"]);
    expect(replies.some(({ cmd }) => cmd.includes("%5:continue"))).toBe(false);
    pause.resolve(makeOkResponse());
    await Promise.resolve();
    expect(replies.at(-1)?.cmd).toContain("%5:continue");

    answerRefresh(replies, 2);
    answerRefresh(replies, 3);
    await Promise.resolve();
    expect(reader.events).toEqual(["5:live"]);
    router.onTransportClose();
  });

  it("keeps a direct reader's tail when an active-pane notice outdates an absence reply", async () => {
    const router = newRouter();
    const lines: string[] = [];
    attachLineSink(router, ({ line }) => lines.push(line));
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    write(router, 5, "pre");
    expect(replies).toEqual([]);

    router.handleNotification({ type: "window-close", windowId: 2 });
    await Promise.resolve();
    expect(replies).toHaveLength(1);
    router.handleNotification({
      type: "window-pane-changed",
      windowId: 3,
      paneId: 5,
    });
    replies[0].resolve(makeOkResponse([]));
    await Promise.resolve();
    expect(lines).toEqual([]);
    write(router, 5, "fix\n");
    expect(lines).toEqual(["prefix"]);
    expect(replies).toHaveLength(1);
    router.onTransportClose();
  });

  it("routes a moved pane with no query about it when the new window's layout comes first", async () => {
    const s = await movedPane([
      [3, LAYOUT_6_5],
      [2, LAYOUT_4],
    ]);
    // The new window's layout already moved %5, so the old one's loses nothing.
    expect(s.locates).toEqual([]);
    for (const r of s.replies.splice(0)) {
      r.resolve(makeOkResponse(AFTER[r.cmd === windowListing(2) ? 2 : 3]));
    }
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([5]);
    expect(paneIdsOf(s.newWindow)).toEqual([5]);
  });

  // tmux sends %layout-change only for windows in the attached session, so a
  // pane joined in from another session's window announces itself only in
  // the destination's layout.
  it("routes a pane moved in from an unannounced window to its new session", async () => {
    const s = await movedPane([[3, LAYOUT_6_5]]);
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    answerRefresh(s.replies, 2);
    answerRefresh(s.replies, 3);
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([5]);
  });

  // tmux 3.8 leaves floating panes out of the layout, so a floating pane
  // missing from it is not evidence it moved.
  it("keeps routing a floating pane live through its window's layout changes", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    replies[0]!.resolve(makeOkResponse(["%4 @2 $1 0", "%5 @2 $1 1"]));
    await settle();
    router.handleNotification(layoutChange(2, LAYOUT_4));
    router.dispatchBytes(makeChunk(5));
    expect(paneIdsOf(sink)).toEqual([5]);
  });

  it("routes future output of a broken-out pane after the new window is confirmed", async () => {
    const errors: TopologyError[] = [];
    const s = await movedPane([[2, LAYOUT_4]], (error) => errors.push(error));
    s.router.handleNotification({ type: "window-add", windowId: 3 });
    answerRefresh(s.replies, 2);
    answerLocate(s.locates, 5, 3); // stale links: the window-add's refresh owns @3
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([]);

    answerRefresh(s.replies, 3);
    await settle();
    s.router.dispatchBytes(makeChunk(5));
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([5]);
    expect(paneIdsOf(s.newWindow)).toEqual([5]);
    expect(asked(s.replies, fullListing)).toBe(0);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "unresolved", bytes: 1 },
    ]);
  });

  // join-pane into a window of a session tmux sends no layout for: only the
  // source layout's omission tells, and only a query about the pane finds it.
  it("routes a pane joined out to an unannounced window once a query about the pane finds it", async () => {
    const s = await movedPane([[2, LAYOUT_4]]);
    expect(s.locates.at(-1)!.cmd).toBe(paneListing(5));
    // tmux answers in send order: @2's refresh, then the locate of %5.
    answerRefresh(s.replies, 2);
    answerLocate(s.locates, 5, 3);
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4]);
    expect(paneIdsOf(s.newSession)).toEqual([5]);
    // The pane listing already provides its destination's session links.
    expect(asked(s.replies, windowListing(3))).toBe(0);
    expect(asked(s.replies, fullListing)).toBe(0);
  });

  it("asks about a pane that printed while nothing read topology once a reader needs it", async () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => undefined);
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    router.attachBytesSink(makeSink(), { scope: paneScope(7) });
    router.dispatchBytes(makeChunk(7));
    expect(locates).toEqual([]);
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    replies.at(-1)!.reject(new Error("server busy"));
    await settle();
    router.dispatchBytes(makeChunk(7));
    expect(locates.map((q) => q.cmd)).toEqual([paneListing(7)]);
  });

  it("reports held and subsequent output once a pane lookup and its fallback fail", async () => {
    const errors: TopologyError[] = [];
    const s = await movedPane([[2, LAYOUT_4]], (error) => errors.push(error));
    answerRefresh(s.replies, 2);
    const cause = new Error("server busy");
    s.locates.at(-1)!.reject(cause);
    await settle();
    expect(s.replies.at(-1)?.cmd).toBe(fullListing);
    s.replies.at(-1)!.reject(cause);
    await settle();
    write(s.router, 5, "more");
    expect(s.locates.map(({ cmd }) => cmd)).toEqual([paneListing(5)]);
    expect(errors).toMatchObject([
      { kind: "pane-lookup", paneId: 5, cause },
      { kind: "bootstrap", cause },
      { kind: "output-loss", reason: "unresolved", bytes: 1 },
      { kind: "output-loss", reason: "unresolved", bytes: 4 },
    ]);
    expect(paneIdsOf(s.pane)).toEqual([5, 5]);
    expect(paneIdsOf(s.newSession)).toEqual([]);
  });

  it("sends no server-wide query when a pane in a multi-pane window exits", async () => {
    const errors: TopologyError[] = [];
    const s = await movedPane([[2, LAYOUT_4]], (e) => errors.push(e));
    // tmux answers in send order: @2's refresh, then the locate of %5.
    answerRefresh(s.replies, 2);
    s.locates.at(-1)!.resolve(makeOkResponse());
    await settle();
    s.router.dispatchBytes(makeChunk(4));
    expect(paneIdsOf(s.oldSession)).toEqual([4, 4]);
    expect(asked(s.replies, fullListing)).toBe(0);
    expect(errors).toMatchObject([
      { kind: "output-loss", reason: "unresolved", bytes: 1 },
    ]);
  });

  it("routes a window moved in from another session to its new session", async () => {
    // move-window: only %window-add; the window keeps its id and panes.
    const s = await movedPane([]);
    s.router.handleNotification({ type: "window-add", windowId: 2 });
    s.router.dispatchBytes(makeChunk(4));
    expect(paneIdsOf(s.oldSession)).toEqual([4, 5]);
    answerRefreshWith(s.replies, 2, ["%4 @2 $2"]);
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4, 5]);
    expect(paneIdsOf(s.newSession)).toEqual([4]);
  });

  it("keeps a window that a close only unlinked from another session", async () => {
    const s = await movedPane([]);
    s.router.handleNotification({ type: "window-close", windowId: 2 });
    s.router.dispatchBytes(makeChunk(4));
    answerRefreshWith(s.replies, 2, ["%4 @2 $1"]);
    await settle();
    expect(paneIdsOf(s.oldSession)).toEqual([4, 5, 4]);
  });

  it("reports a refresh failure other than the window being gone", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    router.attachBytesSink(makeSink(), { scope: windowScope(3) });
    replies[0]!.resolve(makeOkResponse(["%7 @3 $1"]));
    await settle();
    router.handleNotification({ type: "window-add", windowId: 3 });
    replies[1]!.reject(new Error("server exited unexpectedly"));
    await settle();
    expect(errors.map((e) => e.message)).toEqual([
      "topology refresh of @3 failed: server exited unexpectedly",
    ]);
  });

  // Any error class: a reconnect backoff's queued query can also time out.
  const drops = [
    new BridgeError("BRIDGE_CLOSED", "close 1006"),
    new BridgeError("BRIDGE_TIMEOUT", "deadline"),
    new Error("server exited unexpectedly"),
  ];

  it.each(drops)(
    "neither reports nor re-queries a refresh its connection dropped (%s)",
    async (drop) => {
      const errors: Error[] = [];
      const s = await movedPane([[3, LAYOUT_6_5]], (e) => errors.push(e));
      const sent = s.replies.length;
      s.router.onTransportLost(s.run);
      [...s.replies]
        .reverse()
        .find((q) => q.cmd === windowListing(3))!
        .reject(drop);
      await settle();
      expect(errors).toEqual([]);
      expect(s.replies.slice(sent)).toEqual([]);
    },
  );

  it.each(drops)(
    "neither reports nor re-queries a bootstrap its connection dropped (%s)",
    async (drop) => {
      const errors: Error[] = [];
      const router = new TopologyRouter(new DeliveryQueue(), (e) =>
        errors.push(e),
      );
      const { run, replies } = controlledRun();
      router.onTransportReady(run);
      router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
      router.onTransportLost(run);
      replies[0]!.reject(drop);
      await settle();
      expect(errors).toEqual([]);
    },
  );

  it("routes nothing by the previous connection's rows after a reconnect", async () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => undefined);
    const first = controlledRun();
    router.onTransportReady(first.run);
    const oldSession = makeSink();
    const newSession = makeSink();
    router.attachBytesSink(oldSession, { scope: sessionScope(1) });
    router.attachBytesSink(newSession, { scope: sessionScope(2) });
    first.replies.at(-1)!.resolve(makeOkResponse(BEFORE));
    await settle();
    router.onTransportLost(first.run);
    const next = controlledRun();
    router.onTransportReady(next.run);
    // %5 moved to $2 during the outage; until the new bootstrap lands its
    // output is held, not sent to $1 by the old row.
    router.dispatchBytes(makeChunk(5));
    expect(paneIdsOf(oldSession)).toEqual([]);
    next.replies.at(-1)!.resolve(makeOkResponse([...AFTER[2], ...AFTER[3]]));
    await settle();
    expect(paneIdsOf(oldSession)).toEqual([]);
    expect(paneIdsOf(newSession)).toEqual([5]);
  });

  it("ignores a late loss from an earlier connection", async () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => undefined);
    const first = controlledRun();
    router.onTransportReady(first.run);
    const next = controlledRun();
    router.onTransportReady(next.run);
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    const asked = next.replies.length;
    router.onTransportLost(first.run);
    router.handleNotification({ type: "window-add", windowId: 3 });
    expect(next.replies.length).toBeGreaterThan(asked);
  });

  it("queries nothing while the connection is lost, and re-seeds on the next", async () => {
    const router = new TopologyRouter(new DeliveryQueue(), () => undefined);
    const first = controlledRun();
    router.onTransportReady(first.run);
    router.onTransportLost(first.run);
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    router.handleNotification({ type: "window-add", windowId: 3 });
    expect(first.replies).toEqual([]);
    const next = controlledRun();
    router.onTransportReady(next.run);
    expect(next.replies.map((q) => q.cmd)).toEqual([fullListing]);
  });

  it("re-places a moved-in pane with a server-wide query when its window's refresh fails", async () => {
    const errors: Error[] = [];
    // Only @3's layout announces the move, so @3's refresh is the one query
    // that would have placed %5.
    const s = await movedPane([[3, LAYOUT_6_5]], (e) => errors.push(e));
    const refresh3 = () =>
      [...s.replies].reverse().find((q) => q.cmd === windowListing(3))!;
    refresh3().reject(new Error("server exited unexpectedly"));
    await settle();
    expect(errors.map((e) => e.message)).toEqual([
      "topology refresh of @3 failed: server exited unexpectedly",
    ]);
    expect(s.replies.at(-1)!.cmd).toBe(fullListing);
    // Output between the failure and the server-wide answer is held for it.
    s.router.dispatchBytes(makeChunk(5));
    answerRefresh(s.replies, "all");
    await settle();
    // The first 5 is the chunk held when the layout unplaced %5.
    expect(paneIdsOf(s.newWindow)).toEqual([5, 5]);
    expect(paneIdsOf(s.newSession)).toEqual([5, 5]);
  });

  it("removes a closed window once its refresh finds it gone", async () => {
    const errors: Error[] = [];
    const s = await movedPane([], (e) => errors.push(e));
    s.router.handleNotification({ type: "window-close", windowId: 2 });
    s.replies.at(-1)!.resolve(makeOkResponse());
    await settle();
    // The answer a close expects: nothing to report, nothing to re-query.
    expect(errors).toEqual([]);
    expect(s.replies.at(-1)!.cmd).toBe(windowListing(2));
    s.router.dispatchBytes(makeChunk(4));
    expect(paneIdsOf(s.oldSession)).toEqual([4, 5]);
  });

  // An unparsed layout only refreshes its window; a pane gone from the
  // reply may have joined a window tmux announces nothing for.
  it("finds a pane a window refresh no longer lists with a query about the pane", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(2) });
    replies[0]!.resolve(makeOkResponse(["%4 @2 $1", "%5 @2 $1"]));
    await settle();
    router.handleNotification(layoutChange(2, "0000,80x24,0,0,4"));
    answerRefreshWith(replies, 2, ["%4 @2 $1"]);
    await settle();
    expect(locates.map((q) => q.cmd)).toEqual([paneListing(5)]);
    locates[0]!.resolve(makeOkResponse(["%5 @7 $2"]));
    await settle();
    router.dispatchBytes(makeChunk(5));
    expect(paneIdsOf(sink)).toEqual([5]);
    expect(asked(replies, fullListing)).toBe(1);
  });

  it("asks about each pane several layouts lose from a bootstrap's seed, with no server-wide query", async () => {
    const router = newRouter();
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    router.attachBytesSink(makeSink(), { scope: sessionScope(1) });
    router.handleNotification(layoutChange(2, LAYOUT_4));
    router.handleNotification(layoutChange(3, "b263,80x24,0,0,6"));
    for (const r of replies.splice(0)) {
      if (r.cmd === fullListing)
        r.resolve(
          makeOkResponse(["%4 @2 $1", "%5 @2 $1", "%6 @3 $1", "%8 @3 $1"]),
        );
    }
    await settle();
    expect(asked(replies, fullListing)).toBe(0);
    expect(locates.map((q) => q.cmd)).toEqual([paneListing(5), paneListing(8)]);
  });

  it("asks tmux nothing about a pane lost once no sink reads topology", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    const { run, replies, locates } = controlledRun();
    router.onTransportReady(run);
    const detach = router.attachBytesSink(makeSink(), {
      scope: sessionScope(1),
    });
    router.handleNotification(layoutChange(2, LAYOUT_4));
    detach();
    const sent = replies.length;
    replies.find((r) => r.cmd === fullListing)!.resolve(makeOkResponse(BEFORE));
    await settle();
    expect(locates).toEqual([]);
    expect(replies).toHaveLength(sent);
    expect(errors).toEqual([]);
  });

  it("uses a fresh window listing when an unparsed layout supersedes a parsed one", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(1) });
    router.handleNotification(layoutChange(2, LAYOUT_4));
    const bad = layoutChange(2, "0000,80x24,0,0,4");
    expect(bad.layout.kind).not.toBe("parsed");
    router.handleNotification(bad); // e.g. a split that added %6
    replies[0].resolve(makeOkResponse(["%4 @2 $1", "%6 @2 $1"]));
    await settle();
    router.dispatchBytes(makeChunk(6));
    expect(paneIdsOf(sink)).toEqual([]);
    answerRefreshWith(replies, 2, ["%4 @2 $1", "%6 @2 $1"]);
    await settle();
    expect(paneIdsOf(sink)).toEqual([6]);
  });

  it("does not let a bootstrap sent before a move put the moved pane back", async () => {
    const router = newRouter();
    const { run, replies } = controlledRun();
    router.onTransportReady(run);
    const oldSession = makeSink();
    const newSession = makeSink();
    router.attachBytesSink(oldSession, { scope: sessionScope(1) });
    router.attachBytesSink(newSession, { scope: sessionScope(2) });
    const bootstraps = replies.splice(0);
    router.handleNotification(layoutChange(3, LAYOUT_6_5));
    for (const r of bootstraps) r.resolve(makeOkResponse(BEFORE));
    await settle();
    router.dispatchBytes(makeChunk(5));
    expect(oldSession.chunks).toHaveLength(0);
    answerRefresh(replies, 2);
    answerRefresh(replies, 3);
    await settle();
    expect(oldSession.chunks).toHaveLength(0);
    expect(paneIdsOf(newSession)).toEqual([5]);
  });
});

// A sink hears what was routed to it after the step that routed it, and
// nothing once its disposer or the connection's close has run (6sp.9f7).
describe("TopologyRouter — what a sink hears after a callback ends it", () => {
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));

  // A router with a bootstrap in flight and three chunks of pane %1 held for
  // it; `land()` answers the bootstrap so they replay to session $1's sinks.
  function withHeldChunks(sinks: BytesSink[]) {
    const router = newRouter();
    let listing = deferred<CommandResponse>();
    router.onTransportReady(() => {
      listing = deferred<CommandResponse>();
      return listing.promise;
    });
    const disposers = sinks.map((sink) =>
      router.attachBytesSink(sink, { scope: sessionScope(1) }),
    );
    for (let i = 0; i < 3; i++) router.dispatchBytes(makeChunk(1));
    return {
      router,
      disposers,
      land: async () => {
        listing.resolve(makeOkResponse(["%1 @10 $1"]));
        await listing.promise;
      },
    };
  }

  function recording(onWrite?: (n: number) => void) {
    const log: string[] = [];
    const sink: BytesSink = {
      write() {
        log.push("write");
        onWrite?.(log.filter((e) => e === "write").length);
      },
      end() {
        log.push("end");
      },
    };
    return { sink, log };
  }

  it("a sink whose first replayed write closes the transport hears nothing more, then its end once", async () => {
    const closer = recording((n) => {
      if (n === 1) held.router.onTransportClose();
    });
    const other = recording();
    const held = withHeldChunks([closer.sink, other.sink]);
    const { router } = held;
    await held.land();
    expect(closer.log).toEqual(["write", "end"]);
    // The close ran before the other sink's first write was delivered, so
    // it hears only its end.
    expect(other.log).toEqual(["end"]);
    const late = recording();
    router.attachBytesSink(late.sink, { scope: sessionScope(1) });
    await settle();
    expect(late.log).toEqual([]);
  });

  it("cancels an eligible reader between replayed chunks while a peer receives all three", async () => {
    const first = recording((n) => {
      if (n === 2) disposeCancelled();
    });
    const cancelled = recording();
    const peer = recording();
    const held = withHeldChunks([first.sink, cancelled.sink, peer.sink]);
    const [, disposeCancelled] = held.disposers;

    await held.land();
    held.router.onTransportClose();
    disposeCancelled();

    expect(cancelled.log).toEqual(["write", "end"]);
    expect(first.log).toEqual(["write", "write", "write", "end"]);
    expect(peer.log).toEqual(["write", "write", "write", "end"]);
  });

  it("a sink disposed by its own live write hears none of the chunks routed after", () => {
    const router = newRouter();
    let dispose: () => void = () => {};
    const self = recording((n) => {
      if (n === 1) dispose();
    });
    dispose = router.attachBytesSink(self.sink);
    router.dispatchBytes(makeChunk(1));
    router.dispatchBytes(makeChunk(2));
    expect(self.log).toEqual(["write", "end"]);
  });

  it("reports a runner that throws synchronously, and holds nothing for it afterwards", async () => {
    const errors: Error[] = [];
    const router = new TopologyRouter(new DeliveryQueue(), (e) =>
      errors.push(e),
    );
    const sink = makeSink();
    router.attachBytesSink(sink, { scope: sessionScope(100) });
    let down = true;
    router.onTransportReady((cmd) => {
      if (down) throw new Error("runner down");
      return Promise.resolve(
        makeOkResponse(cmd === fullListing ? ["%1 @10 $100"] : []),
      );
    });
    await settle();
    expect(errors.map((e) => e.message)).toEqual([
      "topology bootstrap failed: runner down",
    ]);
    // No query is outstanding, so early output for an unplaced pane is not
    // held for a later bootstrap to replay.
    router.dispatchBytes(makeChunk(1));
    down = false;
    router.handleNotification({ type: "sessions-changed" });
    await settle();
    expect(sink.chunks).toHaveLength(0);
  });

  it("attachBytesSink returns its disposer even when a delivery in its step throws", () => {
    const reported: unknown[] = [];
    const router = new TopologyRouter(
      new DeliveryQueue((e) => reported.push(e)),
      () => {
        throw new Error("topology-error listener broke");
      },
    );
    router.onTransportReady(() => {
      throw new Error("runner down");
    });
    const sink = makeSink();
    const dispose = router.attachBytesSink(sink, { scope: sessionScope(1) });
    expect(reported).toHaveLength(1);
    dispose();
    router.dispatchBytes(makeChunk(1));
    expect(sink.chunks).toHaveLength(0);
    expect(sink.ended).toBe(1);
  });
});

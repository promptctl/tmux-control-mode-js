// examples/web-multiplexer/web/library-bridge.test.ts
//
// LibraryBridge over a hand-written connection whose replies the test settles:
// what the page sees of calls, the wire log, state, reconnects, the
// connection's own facts, detach and the firehose. A call is answered on the
// connection it was sent on, or not at all; nothing is ever replayed onto the
// next one.
//
// FakeConnection models the library's connector connections
// (WebSocketTmuxClient, TmuxClientProxy): replies a test gates, and a close
// that fails what it still owed with BRIDGE_CLOSED. The shared FakeTmuxClient
// (tests/helpers/fake-tmux-client.ts) models a TmuxClient, which answers on a
// timer and has no sendKeys, so it is not this seam's double.
//
// The file reads the package's built dist/ as the demo does: run
// `pnpm run build` first.

import { describe, it, expect } from "vitest";
import { TmuxCommandError } from "@promptctl/tmux-control-mode-js/protocol";
import type {
  BytesSink,
  ConnectionState,
  EmitterMessage,
} from "@promptctl/tmux-control-mode-js/protocol";
import { BridgeError } from "@promptctl/tmux-control-mode-js/websocket/protocol";
import type {
  CommandResponse,
  CommandResult,
} from "@promptctl/tmux-control-mode-js/protocol";
import { ManualClock } from "@promptctl/tmux-control-mode-js/chaos";
import type { WireEntry } from "./bridge.ts";
import type { FirehoseTapEvents } from "./firehose-feed.ts";
import {
  LibraryBridge,
  type BridgeConnection,
  type Detach,
} from "./library-bridge.ts";
import { deferred, tick, type Deferred } from "./test-utils.ts";

const OK: CommandResponse = {
  commandNumber: 1,
  timestamp: 0,
  output: ["ok"],
  success: true,
};

/** One connection: every call waits on a gate the test opens. */
class FakeConnection implements BridgeConnection {
  connectionState: ConnectionState = { status: "connecting" };
  readonly calls: { command: string; reply: Deferred<CommandResponse> }[] = [];
  closed = false;
  private readonly listeners = new Set<(ev: EmitterMessage) => void>();
  sink: BytesSink | null = null;

  subscribeRaw(name: string) {
    return this.execute("subscribe " + name);
  }
  unsubscribe(name: string) {
    return this.execute("unsubscribe " + name);
  }
  execute(command: string): Promise<CommandResponse> {
    const reply = deferred<CommandResponse>();
    this.calls.push({ command, reply });
    return reply.promise;
  }
  sendKeys(target: string, keys: string): Promise<CommandResult> {
    return keys === ""
      ? Promise.resolve(null)
      : this.execute(`send-keys -t ${target} ${keys}`);
  }
  claimSize(): never {
    throw new Error("unused size claim");
  }
  setSize(): Promise<CommandResponse> {
    return this.execute("refresh-client -C");
  }
  setWindowSize(): Promise<CommandResponse> {
    return this.execute("refresh-client -C @");
  }
  clearWindowSize(): Promise<CommandResponse> {
    return this.execute("refresh-client -C @ clear");
  }
  on(_event: string, handler: (ev: never) => void): void {
    this.listeners.add(handler as (ev: EmitterMessage) => void);
  }
  off(_event: string, handler: (ev: never) => void): void {
    this.listeners.delete(handler as (ev: EmitterMessage) => void);
  }
  attachBytesSink(sink: BytesSink): () => void {
    this.sink = sink;
    return () => {
      this.sink = null;
    };
  }
  close(): void {
    this.closed = true;
    // A library connection fails what it still owed as BRIDGE_CLOSED.
    for (const { reply } of this.calls) {
      reply.reject(new BridgeError("BRIDGE_CLOSED", "connection closed"));
    }
  }

  /** The connection reports a new state, as the library's do on `"*"`. */
  becomes(state: ConnectionState): void {
    this.connectionState = state;
    this.listeners.forEach((l) => l({ type: "connection-state", state }));
  }
  emit(msg: EmitterMessage): void {
    this.listeners.forEach((l) => l(msg));
  }
}

/** One firehose tap the test drives. */
interface Tap {
  readonly events: FirehoseTapEvents;
  closed: boolean;
}

function rig(detach: Detach = { kind: "disconnect" }): {
  bridge: LibraryBridge;
  connections: FakeConnection[];
  taps: Tap[];
  clock: ManualClock;
  wire: WireEntry[];
  errors: string[];
  states: ConnectionState[];
  observerErrors: unknown[];
} {
  const connections: FakeConnection[] = [];
  const taps: Tap[] = [];
  const clock = new ManualClock();
  const observerErrors: unknown[] = [];
  const bridge = new LibraryBridge(
    {
      openConnection: () => {
        const c = new FakeConnection();
        connections.push(c);
        return c;
      },
      openFirehose: (events) => {
        const tap: Tap = { events, closed: false };
        taps.push(tap);
        return {
          close: () => {
            tap.closed = true;
          },
        };
      },
      detach,
    },
    {
      clock,
      onObserverError: (err) => observerErrors.push(err),
    },
  );
  const wire: WireEntry[] = [];
  const errors: string[] = [];
  const states: ConnectionState[] = [];
  bridge.onWire((entry) => wire.push(entry));
  bridge.onError((message) => errors.push(message));
  bridge.onState((state) => states.push(state));
  return {
    bridge,
    connections,
    taps,
    clock,
    wire,
    errors,
    states,
    observerErrors,
  };
}

describe("LibraryBridge calls", () => {
  it("rejects a call made before any connection with BRIDGE_CLOSED, and logs the call and its failure", async () => {
    const { bridge, wire, errors } = rig();

    const call = bridge.execute("list-panes");

    await expect(call).rejects.toBeInstanceOf(BridgeError);
    await expect(call).rejects.toMatchObject({ code: "BRIDGE_CLOSED" });
    expect(wire).toMatchObject([
      {
        dir: "out",
        call: { kind: "execute", id: "e1", command: "list-panes" },
      },
      { dir: "in-error", id: "e1" },
    ]);
    expect(errors).toHaveLength(1);
  });

  it("logs completion without a tmux response for empty input", async () => {
    const { bridge, connections, wire, errors } = rig();
    bridge.connect();
    await expect(bridge.sendKeys("%0", "")).resolves.toBeNull();
    expect(connections[0].calls).toEqual([]);
    expect(wire).toMatchObject([
      { dir: "out", call: { kind: "sendKeys", target: "%0", keys: "" } },
      { dir: "in-response", response: null },
    ]);
    expect(errors).toEqual([]);
  });

  it("logs a size call as the call the page made", async () => {
    const { bridge, connections, wire } = rig();
    bridge.connect();

    const call = bridge.setWindowSize(3, 80, 24);
    connections[0].calls[0].reply.resolve(OK);

    await expect(call).resolves.toBe(OK);
    expect(wire.map((w) => w.dir === "out" && w.call)).toEqual([
      { kind: "setWindowSize", id: "e1", windowId: 3, width: 80, height: 24 },
      false,
    ]);
  });

  it("logs a tmux %error as the response it is, and reports no bridge error", async () => {
    const { bridge, connections, wire, errors } = rig();
    bridge.connect();
    const failed = { ...OK, output: ["can't find pane"], success: false };

    const call = bridge.execute("list-panes -t %9");
    connections[0].calls[0].reply.reject(new TmuxCommandError(failed));

    await expect(call).rejects.toBeInstanceOf(TmuxCommandError);
    expect(wire.map((w) => w.dir)).toEqual(["out", "in-response"]);
    expect(wire[1]).toMatchObject({ response: failed, latencyMs: 0 });
    expect(errors).toEqual([]);
  });

  it("logs a bridge failure as an error and reports it", async () => {
    const { bridge, connections, wire, errors } = rig();
    bridge.connect();

    const call = bridge.execute("list-panes");
    connections[0].calls[0].reply.reject(
      new BridgeError("BRIDGE_TIMEOUT", "no reply"),
    );

    await expect(call).rejects.toMatchObject({ code: "BRIDGE_TIMEOUT" });
    expect(wire.map((w) => w.dir)).toEqual(["out", "in-error"]);
    expect(errors).toEqual(["[BRIDGE_TIMEOUT] no reply"]);
  });

  it("never carries a call over to the next connection", async () => {
    const { bridge, connections } = rig();
    bridge.connect();
    const call = bridge.execute("list-panes");

    bridge.disconnect();
    bridge.connect();

    await expect(call).rejects.toMatchObject({ code: "BRIDGE_CLOSED" });
    expect(connections[0].closed).toBe(true);
    expect(connections[1].calls).toEqual([]);
  });
});

describe("LibraryBridge state", () => {
  it("reports the connection's state whole, a refusal's error included", () => {
    const { bridge, connections, states } = rig();
    bridge.connect();
    const refused: ConnectionState = {
      status: "closed",
      reason: "refused",
      error: new Error("tmux did not attach"),
    };

    connections[0].becomes({ status: "ready" });
    connections[0].becomes(refused);

    // Before connect() nothing has been opened, which the library spells
    // `connecting`.
    expect(states).toEqual([
      { status: "connecting" },
      { status: "connecting" },
      { status: "ready" },
      refused,
    ]);
  });

  it("keeps a live connection on connect(), and opens a fresh one once it has closed", () => {
    const { bridge, connections, states } = rig();
    bridge.connect();
    connections[0].becomes({ status: "ready" });

    bridge.connect();
    expect(connections).toHaveLength(1);

    connections[0].becomes({ status: "closed", reason: "transport-error" });
    bridge.connect();

    expect(connections).toHaveLength(2);
    expect(connections[0].closed).toBe(true);
    expect(states.at(-1)).toEqual({ status: "connecting" });
  });

  it("tells every state handler each transition in order when one reconnects on closed", () => {
    const { bridge, connections } = rig();
    bridge.connect();
    bridge.onState((s) => {
      if (s.status === "closed") bridge.connect();
    });
    const heard: ConnectionState["status"][] = [];
    bridge.onState((s) => heard.push(s.status));

    connections[0].becomes({ status: "closed", reason: "transport-error" });

    expect(connections).toHaveLength(2);
    expect(heard).toEqual(["connecting", "closed", "connecting"]);
  });

  it("replays the state to a handler subscribed mid-delivery after the transitions queued before it", () => {
    const { bridge, connections } = rig();
    bridge.connect();
    const log: string[] = [];
    bridge.onState((s) => {
      log.push(`a:${s.status}`);
      if (s.status !== "closed") return;
      bridge.connect();
      bridge.onState((t) => log.push(`b:${t.status}`));
    });
    bridge.onState((s) => log.push(`x:${s.status}`));

    connections[0].becomes({ status: "closed", reason: "transport-error" });

    // b subscribes while x has yet to hear `closed`, and hears the state
    //   announced last once every handler before it has.
    expect(log).toEqual([
      "a:connecting",
      "x:connecting",
      "a:closed",
      "x:closed",
      "a:connecting",
      "x:connecting",
      "b:connecting",
    ]);
  });

  it("hands back the disposer of a handler that throws on hearing the current state, and reports the throw", () => {
    const { bridge, connections, observerErrors } = rig();
    bridge.connect();
    let calls = 0;

    const unsubscribe = bridge.onState(() => {
      calls += 1;
      throw new Error("first call");
    });
    unsubscribe();
    connections[0].becomes({ status: "ready" });

    expect(calls).toBe(1);
    expect(observerErrors.map((e) => (e as Error).message)).toEqual([
      "first call",
    ]);
  });

  it("tells no handler disposed when it reconnects after a close", () => {
    const connections: FakeConnection[] = [];
    const joined: ConnectionState[] = [];
    const bridge: LibraryBridge = new LibraryBridge(
      {
        openConnection: () => {
          // A handler subscribes while the next connection is opening.
          if (connections.length > 0) bridge.onState((s) => joined.push(s));
          const c = new FakeConnection();
          connections.push(c);
          return c;
        },
        openFirehose: () => ({ close: () => undefined }),
        detach: { kind: "disconnect" },
      },
      { clock: new ManualClock() },
    );
    const states: ConnectionState[] = [];
    bridge.onState((s) => states.push(s));
    bridge.connect();
    const lost: ConnectionState = {
      status: "closed",
      reason: "transport-error",
    };

    connections[0].becomes(lost);
    bridge.connect();

    expect(states).toEqual([
      { status: "connecting" },
      { status: "connecting" },
      lost,
      { status: "connecting" },
    ]);
    expect(joined).toEqual([lost, { status: "connecting" }]);
  });

  it("reports disposed once on disconnect(), and nothing for a second", () => {
    const { bridge, states } = rig();
    bridge.connect();
    const before = states.length;

    bridge.disconnect();
    bridge.disconnect();

    expect(states.slice(before)).toEqual([
      { status: "closed", reason: "disposed" },
    ]);
  });

  it("hears nothing more from a connection it has let go", () => {
    const { bridge, connections, states } = rig();
    bridge.connect();
    const first = connections[0];
    bridge.disconnect();
    bridge.connect();
    const before = states.length;

    first.becomes({ status: "ready" });

    expect(states).toHaveLength(before);
  });
});

describe("LibraryBridge connection facts", () => {
  it("reports a failure the connection reports beside tmux's messages", () => {
    const { bridge, connections, errors, wire } = rig();
    bridge.connect();

    connections[0].emit({
      type: "protocol-error",
      kind: "terminator",
      commandNumber: 4,
      line: "%end garbage",
    });
    connections[0].emit({
      type: "topology-error",
      error: Object.assign(new Error("no pane"), {
        kind: "pane-lookup" as const,
        paneId: 4,
      }),
    });

    expect(errors).toEqual([
      "tmux reply stream: command 4's reply ended on an unreadable line: %end garbage",
      "pane table: no pane",
    ]);
    expect(wire.map((w) => w.dir)).toEqual(["in-error", "in-error"]);
  });

  it("reports nothing for a fact that is not a failure", () => {
    const { bridge, connections, errors } = rig();
    bridge.connect();

    connections[0].emit({ type: "reconnected" });
    connections[0].emit({ type: "unsolicited-response", response: OK });

    expect(errors).toEqual([]);
  });
});

describe("LibraryBridge detach", () => {
  it("lets go of the connection where that detaches the page's tmux client", () => {
    const { bridge, connections, states } = rig({ kind: "disconnect" });
    bridge.connect();

    bridge.detach();

    expect(connections[0].closed).toBe(true);
    expect(states.at(-1)).toEqual({ status: "closed", reason: "disposed" });
  });

  it("reports why where the transport cannot detach, and keeps the connection", () => {
    const { bridge, connections, errors } = rig({
      kind: "unavailable",
      reason: "the main process owns the tmux client",
    });
    bridge.connect();

    bridge.detach();

    expect(connections[0].closed).toBe(false);
    expect(errors).toEqual([
      "detach is unavailable: the main process owns the tmux client",
    ]);
  });
});

describe("LibraryBridge firehose", () => {
  it("opens the firehose while any handler is subscribed, and closes it after the last", () => {
    const { bridge, taps } = rig();
    const received: number[] = [];

    const first = bridge.onFirehose((paneId) => received.push(paneId));
    const second = bridge.onFirehose(() => undefined);
    taps[0].events.bytes(5, new Uint8Array([0x61]));
    first();
    second();

    expect(taps).toHaveLength(1);
    expect(received).toEqual([5]);
    expect(taps[0].closed).toBe(true);
  });

  it("reports a firehose that ends unasked, and reopens it on the schedule it was given", () => {
    const { bridge, taps, clock, errors } = rig();
    bridge.onFirehose(() => undefined);

    taps[0].events.ended({
      kind: "lost",
      reason: "socket closed (1011: tmux connection lost)",
    });
    clock.advance(500);

    expect(errors).toEqual([
      "firehose ended: socket closed (1011: tmux connection lost); reopening in 0.5s",
    ]);
    expect(taps).toHaveLength(2);
  });
});

describe("LibraryBridge handlers", () => {
  it("keeps delivering to every handler when one throws, and reports each throw", async () => {
    const { bridge, connections, observerErrors } = rig();
    const events: string[] = [];
    bridge.onWire(() => {
      throw new Error("wire handler");
    });
    bridge.onEvent(() => {
      throw new Error("event handler");
    });
    bridge.onEvent((ev) => events.push(ev.type));
    bridge.connect();

    const call = bridge.execute("list-panes");
    connections[0].calls[0].reply.resolve(OK);
    connections[0].emit({ type: "window-add", windowId: 1 });

    await expect(call).resolves.toBe(OK);
    await tick();
    expect(events).toEqual(["window-add"]);
    expect(observerErrors.map((e) => (e as Error).message)).toEqual(
      expect.arrayContaining(["wire handler", "event handler"]),
    );
  });

  it("delivers pane bytes on onPaneOutput, never as an event", () => {
    const { bridge, connections, wire } = rig();
    const chunks: number[] = [];
    const events: string[] = [];
    bridge.onPaneOutput((chunk) => chunks.push(chunk.paneId));
    bridge.onEvent((ev) => events.push(ev.type));
    bridge.connect();

    connections[0].sink?.write({ paneId: 3, data: new Uint8Array([0x61]) });

    expect(chunks).toEqual([3]);
    expect(events).toEqual([]);
    expect(wire.map((w) => w.dir)).toEqual(["in-output"]);
  });
});

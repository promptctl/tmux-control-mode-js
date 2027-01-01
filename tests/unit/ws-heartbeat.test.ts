// tests/unit/ws-heartbeat.test.ts
// Unit tests for the Heartbeat collaborator extracted from Connection.
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  Heartbeat,
  type HeartbeatCadence,
} from "../../src/connectors/websocket/heartbeat.js";
import {
  parseDurationMs,
  parseHeartbeatInterval,
} from "../../src/connectors/websocket/limits.js";

// The probe only accepts a stamped cadence; tests go through the same parser
// the bridge and client do.
function cadence(intervalMs: number, timeoutMs: number): HeartbeatCadence {
  return {
    intervalMs: parseHeartbeatInterval("intervalMs", intervalMs),
    timeoutMs: parseDurationMs("timeoutMs", timeoutMs),
  };
}

function pingTokens(): () => string {
  let next = 0;
  return () => `p${++next}`;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Heartbeat — off", () => {
  it("does not start a timer when the interval is 0, the off switch", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(0, 5000), {
      nextToken: pingTokens(),
      ping,
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(60_000);
    expect(ping).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe("Heartbeat — normal operation", () => {
  it("sends a ping on first tick and arms a pong deadline", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping,
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100);
    expect(ping).toHaveBeenCalledTimes(1);
    // Pong deadline armed — fire it
    vi.advanceTimersByTime(50);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("skips ping on subsequent ticks while pong is still outstanding", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(100, 200), {
      nextToken: pingTokens(),
      ping,
      onTimeout,
    }); // timeout > 2 intervals
    hb.start();
    vi.advanceTimersByTime(100); // tick 1 — ping sent
    vi.advanceTimersByTime(100); // tick 2 — pong not received, skip ping
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("resumes pinging after a pong timeout (self-heals; does not wedge)", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping,
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // tick 1 — ping #1
    vi.advanceTimersByTime(50); // deadline expires → onTimeout fires
    expect(onTimeout).toHaveBeenCalledTimes(1);
    // The deadline must have been cleared: the next interval tick sends a
    // fresh ping rather than skipping forever on a stale (expired) deadline.
    vi.advanceTimersByTime(100); // tick 2
    expect(ping).toHaveBeenCalledTimes(2);
  });
});

describe("Heartbeat — correlation token", () => {
  it("clears the deadline only for a pong that matches the outstanding ping", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const hb = new Heartbeat<string>(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // ping "p1" sent, deadline armed
    hb.onPong("stale"); // a mismatched pong must not clear the deadline
    vi.advanceTimersByTime(50);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("clears the deadline when the matching pong arrives", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const hb = new Heartbeat<string>(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // ping "p1"
    hb.onPong("p1");
    vi.advanceTimersByTime(50);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("correlates against the newest ping after a pong cycle", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const hb = new Heartbeat<string>(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // ping "p1"
    hb.onPong("p1"); // cleared
    vi.advanceTimersByTime(100); // ping "p2"
    hb.onPong("p1"); // the *old* id must not clear the new deadline
    vi.advanceTimersByTime(50);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });
});

describe("Heartbeat — start() is idempotent", () => {
  it("a second start() without stop() does not arm a second interval", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping,
      onTimeout: vi.fn(),
    });
    hb.start();
    hb.start(); // must be a no-op — not a second racing interval
    vi.advanceTimersByTime(100);
    expect(ping).toHaveBeenCalledTimes(1); // one interval, one ping
  });
});

describe("Heartbeat — stop() then start()", () => {
  it("a restart during ping leaves the new probe free to accept an immediate echo", () => {
    vi.useFakeTimers();
    const tokens: string[] = [];
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(50, 25), {
      nextToken: pingTokens(),
      ping(token) {
        tokens.push(token);
        if (tokens.length === 1) {
          hb.stop();
          hb.start();
        } else {
          hb.onPong(token);
        }
      },
      onTimeout,
    });
    hb.start();

    vi.advanceTimersByTime(149);

    expect(tokens).toEqual(["p1", "p2"]);
    expect(onTimeout).not.toHaveBeenCalled();
    hb.stop();
  });

  it("re-arms from a clean slate; a stale token cannot clear the new deadline", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const hb = new Heartbeat<string>(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // ping "p1", deadline armed
    hb.stop(); // clears timer, deadline, and outstanding
    hb.start();
    vi.advanceTimersByTime(100); // ping "p2", deadline armed anew
    // A pong for the pre-restart ping must not clear the new deadline —
    // `outstanding` was reset by stop(), so "p1" no longer matches.
    hb.onPong("p1");
    vi.advanceTimersByTime(50);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });
});

describe("Heartbeat — stop()", () => {
  it("stop() prevents further ticks", () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping,
      onTimeout: vi.fn(),
    });
    hb.start();
    vi.advanceTimersByTime(100);
    hb.stop();
    vi.advanceTimersByTime(500);
    expect(ping).toHaveBeenCalledTimes(1); // only the tick before stop
  });

  it("stop() clears a pending pong deadline", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout,
    });
    hb.start();
    vi.advanceTimersByTime(100); // ping sent, pong deadline armed
    hb.stop();
    vi.advanceTimersByTime(50); // pong deadline would have fired
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("onPong() after stop() is a no-op (does not throw)", () => {
    vi.useFakeTimers();
    const hb = new Heartbeat(cadence(100, 50), {
      nextToken: pingTokens(),
      ping: vi.fn(),
      onTimeout: vi.fn(),
    });
    hb.start();
    hb.stop();
    expect(() => hb.onPong("p1")).not.toThrow();
  });
});

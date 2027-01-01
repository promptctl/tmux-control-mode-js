// tests/unit/ws-call-pump.test.ts
// Unit tests for the CallPump collaborator extracted from Connection.
import { describe, it, expect, vi, afterEach } from "vitest";
import { CallPump } from "../../src/connectors/websocket/call-pump.js";
import {
  parseDurationMs,
  parsePositiveInt,
} from "../../src/connectors/websocket/protocol.js";

afterEach(() => {
  vi.useRealTimers();
});

// The pump only accepts stamped bounds; tests go through the same parsers the
// bridge does.
const cap = (n: number) => parsePositiveInt("maxInflight", n);
const ms = (n: number) => parseDurationMs("requestTimeoutMs", n);
const withinRate = () => true;

function admit(pump: CallPump, id: string) {
  const admission = pump.admit(id, withinRate);
  if (admission.kind !== "admitted") {
    throw new Error(`Expected admission for ${id}, got ${admission.kind}`);
  }
  return admission.ticket;
}

describe("CallPump — capacity", () => {
  it("admits calls below maxInflight", () => {
    const pump = new CallPump(cap(3), ms(30_000), vi.fn());
    admit(pump, "a");
    admit(pump, "b");
    expect(pump.admit("c", withinRate).kind).toBe("admitted");
    pump.drain();
  });

  it("refuses calls at maxInflight", () => {
    const pump = new CallPump(cap(2), ms(30_000), vi.fn());
    admit(pump, "a");
    admit(pump, "b");
    expect(pump.admit("c", withinRate).kind).toBe("capacity");
    pump.drain();
  });
});

describe("CallPump — complete()", () => {
  it("completes an in-flight call and carries its start time", () => {
    vi.useFakeTimers();
    const pump = new CallPump(cap(10), ms(30_000), vi.fn());
    const ticket = admit(pump, "x");
    expect(typeof ticket.startedAt).toBe("number");
    expect(pump.complete(ticket)).toBe(true);
  });

  it("removes the call so it cannot be completed again", () => {
    vi.useFakeTimers();
    const pump = new CallPump(cap(10), ms(30_000), vi.fn());
    const ticket = admit(pump, "x");
    pump.complete(ticket);
    expect(pump.complete(ticket)).toBe(false);
  });
});

describe("CallPump — timeout race", () => {
  it("fires onTimeout with id and startedAt when timeout expires", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const pump = new CallPump(cap(10), ms(100), onTimeout);
    admit(pump, "req1");
    vi.advanceTimersByTime(100);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ id: "req1", startedAt: expect.any(Number) }),
    );
  });

  it("complete() before timeout prevents onTimeout from firing", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const pump = new CallPump(cap(10), ms(100), onTimeout);
    const ticket = admit(pump, "req1");
    pump.complete(ticket);
    vi.advanceTimersByTime(100);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("cannot complete a call after it times out", () => {
    vi.useFakeTimers();
    const pump = new CallPump(cap(10), ms(100), vi.fn());
    const ticket = admit(pump, "req1");
    vi.advanceTimersByTime(100);
    expect(pump.complete(ticket)).toBe(false);
  });

  it("admits a call after timeout clears the occupied slot", () => {
    vi.useFakeTimers();
    const pump = new CallPump(cap(1), ms(100), vi.fn());
    admit(pump, "x");
    expect(pump.admit("y", withinRate).kind).toBe("capacity");
    vi.advanceTimersByTime(100);
    expect(pump.admit("y", withinRate).kind).toBe("admitted");
  });
});

describe("CallPump — drain()", () => {
  it("returns each in-flight call and frees their slots", () => {
    vi.useFakeTimers();
    const pump = new CallPump(cap(3), ms(30_000), vi.fn());
    admit(pump, "a");
    admit(pump, "b");
    admit(pump, "c");
    expect(
      pump
        .drain()
        .map((ticket) => ticket.id)
        .sort(),
    ).toEqual(["a", "b", "c"]);
    expect(pump.admit("d", withinRate).kind).toBe("admitted");
  });

  it("prevents timeout callbacks from firing after drain()", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const pump = new CallPump(cap(10), ms(100), onTimeout);
    admit(pump, "a");
    pump.drain();
    vi.advanceTimersByTime(100);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("drain() on an empty pump returns no calls", () => {
    const pump = new CallPump(cap(10), ms(100), vi.fn());
    expect(pump.drain()).toEqual([]);
  });
});

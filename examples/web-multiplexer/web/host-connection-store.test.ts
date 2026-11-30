// examples/web-multiplexer/web/host-connection-store.test.ts
//
// HostConnectionStore over a main the test drives: the store follows main's
// pushes, and its one read of main's connection never overrides a push.

import { describe, expect, it } from "vitest";
import type { DemoIpc, HostConnection } from "./demo-ipc.ts";
import { HostConnectionStore } from "./host-connection-store.ts";
import { deferred, tick, type Deferred } from "./test-utils.ts";

const unused = (): Promise<never> =>
  Promise.reject(new Error("not used by these cases"));

/** Main as far as the store reaches it: one read, and a push channel. */
function main(): {
  ipc: DemoIpc;
  read: Deferred<HostConnection>;
  push(connection: HostConnection): void;
} {
  const read = deferred<HostConnection>();
  const handlers = new Set<(connection: HostConnection) => void>();
  return {
    ipc: {
      listSockets: unused,
      hostConnection: () => read.promise,
      switchSocket: unused,
      startFirehose: unused,
      stopFirehose: unused,
      onFirehose: () => () => undefined,
      onFirehoseEnded: () => () => undefined,
      onHostConnection: (h) => {
        handlers.add(h);
        return () => handlers.delete(h);
      },
      copilotSuggest: unused,
    },
    read,
    push: (connection) => handlers.forEach((h) => h(connection)),
  };
}

const A: HostConnection = { kind: "connected", socket: "a" };
const B: HostConnection = { kind: "connecting", socket: "b" };

describe("HostConnectionStore", () => {
  it("shows main's answer, then each move main pushes", async () => {
    const m = main();
    const store = new HostConnectionStore(m.ipc, () => undefined);
    expect(store.connection).toBeNull();

    m.read.resolve(A);
    await tick();
    expect(store.connection).toEqual(A);

    m.push(B);
    expect(store.connection).toEqual(B);
  });

  it("keeps a push that arrives before main's answer", async () => {
    const m = main();
    const store = new HostConnectionStore(m.ipc, () => undefined);

    m.push(B);
    m.read.resolve(A);
    await tick();

    expect(store.connection).toEqual(B);
  });

  it("reports a read main refused, and still follows its pushes", async () => {
    const m = main();
    const errors: string[] = [];
    const store = new HostConnectionStore(m.ipc, (e) => errors.push(e));

    m.read.reject(new Error("demo:host-connection: main sent no connection"));
    await tick();
    m.push(A);

    expect(errors).toEqual([
      "main's connection: demo:host-connection: main sent no connection",
    ]);
    expect(store.connection).toEqual(A);
  });
});

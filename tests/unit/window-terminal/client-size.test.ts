import { describe, expect, it } from "vitest";
import { deferred } from "../../helpers/deferred.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { TmuxCommandError, TransportClosedError } from "../../../src/errors.js";
import { ClientSizeDeclarer } from "../../../src/window-terminal/sizing/client-size.js";

function setup() {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const errors: unknown[] = [];
  const terminal = (windowId: "@3" | "@4") =>
    new ClientSizeDeclarer({
      connection: client,
      windowId,
      onError: (e) => errors.push(e),
    });
  const declarer = terminal("@3");
  const sent = () =>
    client.commands().filter((c) => c.startsWith("refresh-client -C"));
  const windows = () =>
    sent().filter((c) => c.startsWith("refresh-client -C @"));
  return { client, declarer, errors, sent, terminal, windows };
}

const declare = (cols: number, rows: number) =>
  ({ kind: "declare", grid: { cols, rows } }) as const;

const refusal = () =>
  new TmuxCommandError({
    commandNumber: 1,
    timestamp: 0,
    output: ["bad size argument"],
    success: false,
  });

describe("ClientSizeDeclarer", () => {
  it("declares both sizes and suppresses an accepted repeat", async () => {
    const { declarer, sent } = setup();
    await declarer.apply(declare(100, 30));
    await declarer.apply(declare(100, 30));
    expect(sent()).toEqual([
      "refresh-client -C 100x30",
      "refresh-client -C @3:100x30",
    ]);
  });

  it("while a declaration is in flight, retains only the latest frame", async () => {
    const { client, declarer, windows } = setup();
    const entered = deferred<undefined>();
    const reply = deferred<undefined>();
    client.setExecuteGate((command) => {
      if (command !== "refresh-client -C @3:100x30") return undefined;
      entered.resolve(undefined);
      return reply.promise;
    });

    const first = declarer.apply(declare(100, 30));
    await entered.promise;
    void declarer.apply(declare(90, 30));
    const last = declarer.apply(declare(80, 24));
    reply.resolve(undefined);
    await Promise.all([first, last]);

    expect(windows()).toEqual([
      "refresh-client -C @3:100x30",
      "refresh-client -C @3:80x24",
    ]);
  });

  it("hold sends nothing and keeps the declaration", async () => {
    const { declarer, windows } = setup();
    await declarer.apply({ kind: "hold" });
    expect(windows()).toEqual([]);
    await declarer.apply(declare(100, 30));
    await declarer.apply({ kind: "hold" });
    expect(windows()).toEqual(["refresh-client -C @3:100x30"]);
  });

  it("clearing an earlier terminal leaves both current sizes in place", async () => {
    const { declarer: first, sent, terminal } = setup();
    const current = terminal("@3");
    await first.apply(declare(100, 30));
    await current.apply(declare(90, 28));
    const before = sent();

    await first.apply({ kind: "release" });
    expect(sent()).toEqual(before);
    await current.apply(declare(90, 28));
    expect(sent()).toEqual(before);
  });

  it("disposing the latest terminal restores the prior overall and window sizes", async () => {
    const { declarer: first, sent, terminal } = setup();
    const latest = terminal("@3");
    await first.apply(declare(100, 30));
    await latest.apply(declare(90, 28));
    const before = sent().length;

    await latest.dispose();
    await latest.apply(declare(50, 20));
    await first.apply(declare(100, 30));
    expect(sent().slice(before)).toEqual([
      "refresh-client -C 100x30",
      "refresh-client -C @3:100x30",
    ]);
  });

  it("dispose with nothing declared sends nothing", async () => {
    const { declarer, sent } = setup();
    await declarer.dispose();
    expect(sent()).toEqual([]);
  });

  it("does not let an old declaration settle a new peer's equal-sized frame", async () => {
    const { client, declarer, windows } = setup();
    const entered = deferred<undefined>();
    const reply = deferred<undefined>();
    let held = false;
    client.setExecuteGate((command) => {
      if (held || command !== "refresh-client -C @3:100x30") return undefined;
      held = true;
      entered.resolve(undefined);
      return reply.promise;
    });

    const old = declarer.apply(declare(100, 30));
    await entered.promise;
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    await declarer.apply(declare(100, 30));
    reply.resolve(undefined);
    await old;
    await declarer.apply(declare(100, 30));

    expect(windows()).toEqual([
      "refresh-client -C @3:100x30",
      "refresh-client -C @3:100x30",
    ]);
  });

  it("a refused size reaches onError and the same frame can retry it", async () => {
    const { client, declarer, errors, windows } = setup();
    const error = refusal();
    client.setExecuteFailure((command) =>
      command === "refresh-client -C @3:100x30" ? error : null,
    );

    await declarer.apply(declare(100, 30));
    expect(errors).toEqual([error]);
    client.setExecuteFailure(() => null);
    await declarer.apply(declare(100, 30));

    expect(windows()).toEqual([
      "refresh-client -C @3:100x30",
      "refresh-client -C @3:100x30",
    ]);
  });

  it("a lost connection does not report a size refusal", async () => {
    const { client, declarer, errors } = setup();
    client.setExecuteFailure(() => new TransportClosedError("gone"));
    await declarer.apply(declare(90, 30));
    expect(errors).toEqual([]);
  });
});

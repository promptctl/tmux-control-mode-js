import { ManualClock, withChaos } from "../../src/chaos/index.js";
import { TmuxClient } from "../../src/client.js";
import { websocketTransport } from "../../src/connectors/websocket/transport.js";
import { TransportClosedError } from "../../src/errors.js";
import { MockTmuxServer } from "../../src/mock/index.js";
import type { TransportClose } from "../../src/protocol/transport.js";
import { FakeWebSocket } from "./_helpers/websocket-fake.js";

const peers = {
  mock() {
    const server = new MockTmuxServer();
    server.start();
    return {
      transport: server,
      sent: server.sentCommands,
      line: "list-windows",
    };
  },
  websocket() {
    const ws = new FakeWebSocket();
    return {
      transport: websocketTransport(ws),
      sent: ws.sent,
      line: "list-windows\n",
    };
  },
};

it.each(["mock", "websocket"] as const)(
  "%s refuses extra lines and NUL before passing any bytes to the peer",
  (name) => {
    const { transport, sent, line } = peers[name]();
    for (const command of [
      "list-sessions\nlist-windows\n",
      "list-sessions\0\n",
      "list-sessions\ntmux-control-mode-js-sentinel-fixture-1\nlist-windows\n",
    ]) {
      expect(transport.send(command)).toMatchObject({
        ok: false,
        closing: false,
      });
    }
    expect(sent).toEqual([]);
    expect(transport.send("list-windows")).toEqual({ ok: true });
    expect(sent).toEqual([line]);
  },
);

it("drains a scheduled reply after the inner server closes and refuses a new command", async () => {
  const clock = new ManualClock();
  const server = new MockTmuxServer({
    respond: () => ({ kind: "ok", output: ["@7 editor"] }),
  });
  const transport = withChaos(server, { clock, latencyMs: { min: 8, max: 8 } });
  const client = new TmuxClient(transport);
  server.start();
  clock.advance(8);
  expect(client.connectionState).toEqual({ status: "ready" });

  const chunks: string[] = [];
  const closes: { end: TransportClose; wire: string }[] = [];
  transport.onData((chunk) => chunks.push(chunk));
  transport.onClose((end) => closes.push({ end, wire: chunks.join("") }));
  const reply = expect(client.execute("list-windows")).resolves.toMatchObject({
    success: true,
    output: ["@7 editor"],
  });
  server.close();
  await expect(client.execute("list-sessions")).rejects.toBeInstanceOf(
    TransportClosedError,
  );
  expect(server.sentCommands).toEqual(["list-windows"]);
  expect(chunks).toEqual([]);
  expect(closes).toEqual([]);

  clock.advance(8);
  await reply;
  expect(client.connectionState).toEqual({ status: "closed", reason: "exit" });
  expect(chunks.join("")).toContain("@7 editor\n");
  expect(closes).toEqual([{ end: { kind: "closed" }, wire: chunks.join("") }]);
});

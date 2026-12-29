import { describe, expect, it } from "vitest";
import { TmuxClient } from "../../src/client.js";
import { createMainBridge } from "../../src/connectors/electron/main.js";
import { createRendererBridge } from "../../src/connectors/electron/renderer.js";
import type { EmitterMessage } from "../../src/emitter.js";
import type { ChunkPayload } from "../../src/pane-output.js";
import {
  refreshClientClearFlags,
  refreshClientPaneAction,
  refreshClientSetFlags,
} from "../../src/protocol/encoder.js";
import { PaneAction } from "../../src/protocol/types.js";
import {
  watchPaneText,
  type PaneTextState,
} from "../../src/window-terminal/engine/pane-text.js";
import {
  watchPane,
  type PaneAvailability,
} from "../../src/window-terminal/engine/watch-pane.js";
import { deferred } from "../helpers/deferred.js";
import { layoutString } from "../helpers/layout.js";
import { seedCaptureFooter } from "../helpers/seed-state.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { createIpcHub } from "./_helpers/ipc-hub.js";
import { createWebSocketBridgeHub } from "./_helpers/websocket-bridge-hub.js";
import { replyTo } from "./_helpers/wire.js";

const PANE = 7;
const TREE = `0\tS\t0\twork\t1\tW\t0\t0\t1\tname\t0\t${layoutString("80x24,0,0,7")}\t\tP\t7\t1\t0\t80\t24\ttitle\tend\t`;

function tmux(text = "current") {
  let feed: (chunk: string) => void = () => undefined;
  let hold: ReturnType<typeof deferred<string>> | undefined;
  const commands: string[] = [];
  const captures: string[] = [];
  const client = new TmuxClient({
    send(line) {
      const command = line.split("\n")[0];
      commands.push(command);
      const respond = (rows: readonly string[]): void =>
        feed(replyTo(line, rows));
      if (command.includes("capture-pane")) {
        captures.push(command);
        const footer = command.includes("display-message")
          ? seedCaptureFooter()
          : "0\t";
        const capture = (rows: string) => respond([rows, footer]);
        const held = hold;
        hold = undefined;
        if (held) void held.promise.then(capture);
        else queueMicrotask(() => capture(text));
      } else {
        queueMicrotask(() =>
          respond(
            command.includes("#{S:") && !command.startsWith("refresh-client")
              ? [TREE]
              : [],
          ),
        );
      }
      return { ok: true };
    },
    onData(listener) {
      feed = listener;
    },
    onClose() {},
    close() {},
  });
  feed(STARTUP_GREETING);
  return {
    client,
    commands,
    captures,
    feed: (chunk: string) => feed(chunk),
    holdCapture(): (rows: string) => void {
      hold = deferred<string>();
      return hold.resolve;
    },
  };
}

function electron(client: TmuxClient) {
  const hub = createIpcHub();
  const bridge = createMainBridge(client, hub.ipcMain);
  return {
    makeProxy: () => createRendererBridge(hub.createRenderer().ipcRenderer),
    settled: hub.settled,
    close: bridge.dispose,
  };
}

function websocket(client: TmuxClient) {
  return createWebSocketBridgeHub(() => client);
}

function outputNotices(events: readonly EmitterMessage[]) {
  return events.filter(
    ({ type }) =>
      type === "pause" ||
      type === "continue" ||
      type === "output-disabled" ||
      type === "output-enabled",
  );
}

describe.each([
  ["Electron", electron],
  ["WebSocket", websocket],
] as const)("%s pane output", (_name, bridgeFor) => {
  it("preserves ordinary bytes, zero age and a positive age through the bridge", async () => {
    const upstream = tmux();
    const bridge = bridgeFor(upstream.client);
    const proxy = bridge.makeProxy();
    const direct: ChunkPayload[] = [];
    const forwarded: ChunkPayload[] = [];
    upstream.client.attachBytesSink({
      write: (chunk) => direct.push(chunk),
      end() {},
    });
    proxy.attachBytesSink({
      write: (chunk) => forwarded.push(chunk),
      end() {},
    });
    try {
      if ("connect" in proxy) await proxy.connect();
      await bridge.settled();
      upstream.feed(
        "%output %7 ordinary\n%extended-output %7 0 : zero\n%extended-output %7 1536 : aged\n",
      );
      await bridge.settled();
      expect(direct.map(({ age }) => age)).toEqual([undefined, 0, 1536]);
      expect(forwarded).toEqual(direct);
    } finally {
      await proxy.close();
      await bridge.settled();
      await bridge.close();
    }
  });

  it("keeps a late preview acquiring until every upstream suppression lifts", async () => {
    const upstream = tmux();
    await upstream.client.execute(
      refreshClientPaneAction(PANE, PaneAction.Off),
    );
    await upstream.client.execute(refreshClientSetFlags(["no-output"]));
    upstream.feed("%pause %7\n");

    const bridge = bridgeFor(upstream.client);
    const proxy = bridge.makeProxy();
    const events: EmitterMessage[] = [];
    proxy.on("*", (event) => events.push(event));
    const states: PaneTextState[] = [];
    const watch = watchPaneText(proxy, PANE, (state) => states.push(state));
    try {
      if ("connect" in proxy) await proxy.connect();
      await bridge.settled();
      expect(
        upstream.commands.some(
          (command) =>
            command.startsWith("display-message") && command.includes("#{S:"),
        ),
      ).toBe(true);
      expect(states).toEqual([{ status: "acquiring" }]);
      expect(upstream.captures).toHaveLength(0);
      expect(outputNotices(events)).toEqual([]);

      upstream.feed("%continue %7\n");
      await bridge.settled();
      expect(upstream.captures).toHaveLength(0);
      await upstream.client.execute(
        refreshClientPaneAction(PANE, PaneAction.On),
      );
      await bridge.settled();
      expect(upstream.captures).toHaveLength(0);

      const release = upstream.holdCapture();
      await upstream.client.execute(refreshClientClearFlags(["no-output"]));
      await bridge.settled();
      expect(upstream.captures).toHaveLength(1);
      expect(states).toEqual([{ status: "acquiring" }]);
      upstream.feed("%pause %7\n");
      await bridge.settled();
      release("stale");
      await bridge.settled();
      expect(states.at(-1)).toEqual({ status: "acquiring" });
      expect(states.every(({ status }) => status === "acquiring")).toBe(true);

      upstream.feed("%continue %7\n%output %7 resumed\n");
      await bridge.settled();
      expect(states.at(-1)).toEqual({ status: "live", rows: ["current"] });
      expect(outputNotices(events).map(({ type }) => type)).toEqual([
        "continue",
        "output-enabled",
        "output-enabled",
        "pause",
        "continue",
      ]);
    } finally {
      watch.dispose();
      await bridge.settled();
      await proxy.close();
      await bridge.settled();
      await bridge.close();
    }
  });

  it.each([
    { view: "with availability", observeAvailability: true },
    { view: "without availability", observeAvailability: false },
  ])(
    "holds the first ANSI capture for a renderer $view",
    async ({ observeAvailability }) => {
      const upstream = tmux();
      await upstream.client.execute(
        refreshClientPaneAction(PANE, PaneAction.Off),
      );
      await upstream.client.execute(refreshClientSetFlags(["no-output"]));
      upstream.feed("%pause %7\n");

      const bridge = bridgeFor(upstream.client);
      const proxy = bridge.makeProxy();
      const states: PaneAvailability[] = [];
      const seeds: string[] = [];
      const writes: string[] = [];
      const errors: unknown[] = [];
      const decode = new TextDecoder();
      const watch = watchPane(proxy, PANE, {
        sink: {
          resize() {},
          seed: (bytes) => seeds.push(decode.decode(bytes)),
          write: (bytes) => writes.push(decode.decode(bytes)),
        },
        onError: (error) => errors.push(error),
        ...(observeAvailability && {
          onAvailability: (state: PaneAvailability) => states.push(state),
        }),
      });
      try {
        if ("connect" in proxy) await proxy.connect();
        await bridge.settled();
        expect(upstream.captures).toHaveLength(0);
        expect(seeds).toEqual([]);
        expect(states).toEqual(observeAvailability ? ["acquiring"] : []);

        upstream.feed("%continue %7\n");
        await bridge.settled();
        expect(upstream.captures).toHaveLength(0);
        await upstream.client.execute(
          refreshClientPaneAction(PANE, PaneAction.On),
        );
        await bridge.settled();
        expect(upstream.captures).toHaveLength(0);

        await upstream.client.execute(refreshClientClearFlags(["no-output"]));
        await bridge.settled();
        expect(upstream.captures).toHaveLength(1);
        expect(seeds).toEqual([expect.stringContaining("current")]);
        expect(states).toEqual(
          observeAvailability ? ["acquiring", "live"] : [],
        );

        // The membership-aware path may refresh at the first byte boundary.
        upstream.feed("%output %7 first\n");
        await bridge.settled();
        upstream.feed("%output %7 after\n");
        await bridge.settled();
        expect(writes.at(-1)).toBe("after");
        expect(errors).toEqual([]);
      } finally {
        watch.dispose();
        await bridge.settled();
        await proxy.close();
        await bridge.settled();
        await bridge.close();
      }
    },
  );
});

it("initializes WebSocket coverage on reconnect and replaces it on the next welcome", async () => {
  const original = tmux("original");
  const paused = tmux("paused");
  paused.feed("%pause %7\n");
  const replacement = tmux("replacement");
  let upstream = original;
  const bridge = createWebSocketBridgeHub(() => upstream.client);
  const proxy = bridge.makeProxy({
    maxAttempts: 1,
    initialDelayMs: 1,
    jitterMs: 0,
  });
  const states: PaneTextState[] = [];
  const events: EmitterMessage[] = [];
  proxy.on("*", (event) => events.push(event));
  const watch = watchPaneText(proxy, PANE, (state) => states.push(state));
  async function reconnect(next: typeof upstream) {
    upstream = next;
    const ready = deferred<undefined>();
    const connected = () => ready.resolve(undefined);
    proxy.on("reconnected", connected);
    bridge.disconnect();
    await ready.promise;
    proxy.off("reconnected", connected);
    await bridge.settled();
  }
  try {
    await proxy.connect();
    await bridge.settled();
    expect(states.at(-1)).toEqual({ status: "live", rows: ["original"] });

    const beforePause = states.length;
    await reconnect(paused);
    expect(states.at(-1)).toEqual({ status: "acquiring" });
    expect(
      states.slice(beforePause).some(({ status }) => status === "live"),
    ).toBe(false);
    expect(paused.captures).toHaveLength(0);
    expect(outputNotices(events)).toEqual([]);

    await reconnect(replacement);
    expect(states.at(-1)).toEqual({ status: "live", rows: ["replacement"] });
    expect(replacement.captures).toHaveLength(1);
    expect(outputNotices(events)).toEqual([]);
  } finally {
    watch.dispose();
    await bridge.settled();
    await proxy.close();
    await bridge.close();
  }
});

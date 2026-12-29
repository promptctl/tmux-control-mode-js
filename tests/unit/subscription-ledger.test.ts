import { describe, expect, it } from "vitest";

import { TmuxClient } from "../../src/client.js";
import {
  createBridgeConnection,
  type Peer,
} from "../../src/connectors/bridge-connection.js";
import { createMainBridge } from "../../src/connectors/electron/main.js";
import { createRendererBridge } from "../../src/connectors/electron/renderer.js";
import type { BridgeError } from "../../src/connectors/errors.js";
import {
  parseFormatSubscription,
  parseSubscriptionName,
  TmuxInvalidCommandError,
} from "../../src/protocol/command-input.js";
import {
  refreshClientSubscribe,
  refreshClientUnsubscribe,
} from "../../src/protocol/encoder.js";
import type { CommandResult } from "../../src/protocol/types.js";
import type { TmuxTransport } from "../../src/transport/types.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import { createIpcHub } from "./_helpers/ipc-hub.js";
import { replyTo } from "./_helpers/wire.js";

const NAME = "focus";
const PANE = "#{pane_id}";
const WINDOW = "#{window_id}";
const subscribeCommand = (format: string) =>
  refreshClientSubscribe(NAME, "", format);
const removeCommand = refreshClientUnsubscribe(NAME);

interface Write {
  accept(): void;
  refuse(detail: string): void;
}

function clientWithHeldReplies(onWrite?: () => void) {
  let feed!: (chunk: string) => void;
  let wrote = deferred<Write>();
  let sendRefusal: string | undefined;
  const writes: string[] = [];
  const resourceError = deferred<BridgeError>();
  const transport: TmuxTransport = {
    send(line) {
      writes.push(line.split("\n", 1)[0]);
      if (sendRefusal !== undefined) {
        const reason = sendRefusal;
        sendRefusal = undefined;
        return { ok: false, reason, closing: false };
      }
      const commandNumber = writes.length * 2;
      const current = wrote;
      wrote = deferred<Write>();
      current.resolve({
        accept: () => feed(replyTo(line, [], "end", commandNumber)),
        refuse: (detail) =>
          feed(replyTo(line, [detail], "error", commandNumber)),
      });
      onWrite?.();
      return { ok: true };
    },
    onData(handler) {
      feed = handler;
    },
    onClose() {},
    close() {},
  };
  const client = new TmuxClient(transport);
  feed(STARTUP_GREETING);
  return {
    client,
    writes,
    nextWrite: () => wrote.promise,
    feed,
    resourceError,
    refuseNextSend(reason: string) {
      sendRefusal = reason;
    },
  };
}

function bridgeWithHeldReplies(onWrite?: () => void) {
  const harness = clientWithHeldReplies(onWrite);
  const bridge = createBridgeConnection({
    client: harness.client,
    forwardsLifecycle: false,
    reportResumeFailure: () => {},
    reportCoverageReleaseFailure: () => {},
    reportResourceError: harness.resourceError.resolve,
  });
  return {
    ...harness,
    bridge,
    resourceError: harness.resourceError.promise,
    subscribe: (peer: Peer, format = PANE) => {
      const subscription = parseFormatSubscription(NAME, "", format);
      if (subscription instanceof TmuxInvalidCommandError) throw subscription;
      return bridge.subscribeForPeer(peer, subscription);
    },
    unsubscribe: (peer: Peer) => {
      const name = parseSubscriptionName(NAME);
      if (name instanceof TmuxInvalidCommandError) throw name;
      return bridge.unsubscribeForPeer(peer, name);
    },
  };
}

describe("Bridge subscription ownership", () => {
  it("shares the actual install reply with a reentrant matching caller", async () => {
    let reenter: (() => void) | undefined;
    const h = bridgeWithHeldReplies(() => reenter?.());
    const first = h.bridge.registerPeer();
    const second = h.bridge.registerPeer();
    const other = h.bridge.registerPeer();
    let join!: Promise<CommandResult>;
    let conflict!: Promise<CommandResult>;
    reenter = () => {
      reenter = undefined;
      join = h.subscribe(second);
      conflict = h.subscribe(other, WINDOW);
    };

    const writing = h.nextWrite();
    const install = h.subscribe(first);
    await expect(conflict).rejects.toMatchObject({
      code: "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
    });
    expect(h.writes).toEqual([subscribeCommand(PANE)]);
    (await writing).accept();
    const actual = {
      commandNumber: 2,
      timestamp: 2,
      output: [],
      success: true,
    };
    expect(await install).toEqual(actual);
    expect(await join).toEqual(actual);

    await expect(h.subscribe(second)).resolves.toBeNull();
    await expect(h.unsubscribe(first)).resolves.toBeNull();
    expect(h.writes).toEqual([subscribeCommand(PANE)]);
    await expect(h.unsubscribe(first)).rejects.toMatchObject({
      code: "BRIDGE_UNKNOWN_SUBSCRIPTION",
    });
    const removing = h.nextWrite();
    const released = h.unsubscribe(second);
    (await removing).accept();
    await expect(released).resolves.toEqual({
      ...actual,
      commandNumber: 4,
      timestamp: 4,
    });
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);
  });

  it("delivers an install refusal to both callers and leaves neither owning a name", async () => {
    const h = bridgeWithHeldReplies();
    const first = h.bridge.registerPeer();
    const departed = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const accepted = h.subscribe(first);
    const joined = h.subscribe(departed);
    const results = Promise.allSettled([accepted, joined]);
    h.bridge.removePeer(departed);
    (await writing).refuse("unsupported format");
    expect(await results).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("unsupported format"),
        }),
      },
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("unsupported format"),
        }),
      },
    ]);
    await expect(h.unsubscribe(first)).rejects.toMatchObject({
      code: "BRIDGE_UNKNOWN_SUBSCRIPTION",
    });
    const retrying = h.nextWrite();
    const retried = h.subscribe(first);
    (await retrying).accept();
    await retried;
    expect(h.writes).toEqual([subscribeCommand(PANE), subscribeCommand(PANE)]);
  });

  it("keeps the surviving joiner after late acceptance and releases it at bridge disposal", async () => {
    const h = bridgeWithHeldReplies();
    const departed = h.bridge.registerPeer();
    const survivor = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const late = expect(h.subscribe(departed)).rejects.toMatchObject({
      code: "BRIDGE_CLOSED",
    });
    const joined = h.subscribe(survivor);
    h.bridge.removePeer(departed);

    (await writing).accept();
    await late;
    expect(await joined).toMatchObject({ success: true });
    expect(h.writes).toEqual([subscribeCommand(PANE)]);

    const removing = h.nextWrite();
    h.bridge.dispose();
    expect(() => h.bridge.registerPeer()).toThrow("bridge is disposed");
    (await removing).accept();
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);
  });

  it("reserves a replacement until the departed installer has failed", async () => {
    const h = bridgeWithHeldReplies();
    const departed = h.bridge.registerPeer();
    const successor = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const failed = expect(h.subscribe(departed)).rejects.toThrow(
      "unsupported format",
    );
    h.bridge.removePeer(departed);
    const replacing = h.nextWrite();
    const fresh = h.subscribe(successor, WINDOW);

    expect(h.writes).toEqual([subscribeCommand(PANE)]);
    (await writing).refuse("unsupported format");
    (await replacing).accept();
    await Promise.all([failed, fresh]);
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      subscribeCommand(WINDOW),
    ]);
  });

  it("cleans up a late success and orders a replacement and its release behind it", async () => {
    const h = bridgeWithHeldReplies();
    const departed = h.bridge.registerPeer();
    const successor = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const late = expect(h.subscribe(departed)).rejects.toMatchObject({
      code: "BRIDGE_CLOSED",
    });
    h.bridge.removePeer(departed);
    const fresh = h.subscribe(successor, WINDOW);
    const releaseFresh = h.unsubscribe(successor);

    const removing = h.nextWrite();
    (await writing).accept();
    expect(h.writes).toEqual([subscribeCommand(PANE)]);
    await removing;
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);

    const replacing = h.nextWrite();
    (await removing).accept();
    await replacing;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      subscribeCommand(WINDOW),
    ]);

    const removingReplacement = h.nextWrite();
    (await replacing).accept();
    (await removingReplacement).accept();
    await Promise.all([late, fresh, releaseFresh]);
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      subscribeCommand(WINDOW),
      removeCommand,
    ]);
  });

  it("pairs two releases with separate claims by the same peer", async () => {
    const h = bridgeWithHeldReplies();
    const peer = h.bridge.registerPeer();
    const firstWrite = h.nextWrite();
    const first = h.subscribe(peer);
    const firstRelease = h.unsubscribe(peer);
    const second = h.subscribe(peer, WINDOW);
    const secondRelease = h.unsubscribe(peer);

    const firstRemove = h.nextWrite();
    (await firstWrite).accept();
    await firstRemove;
    const secondWrite = h.nextWrite();
    (await firstRemove).accept();
    await secondWrite;
    const secondRemove = h.nextWrite();
    (await secondWrite).accept();
    (await secondRemove).accept();
    await Promise.all([first, firstRelease, second, secondRelease]);
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      subscribeCommand(WINDOW),
      removeCommand,
    ]);
  });

  it("retains a refused final release and lets a waiting matching caller share it", async () => {
    const h = bridgeWithHeldReplies();
    const first = h.bridge.registerPeer();
    const second = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const installed = h.subscribe(first);
    (await writing).accept();
    await installed;

    const removing = h.nextWrite();
    const refused = expect(h.unsubscribe(first)).rejects.toThrow(
      "refused removal",
    );
    const join = h.subscribe(second);
    (await removing).refuse("refused removal");
    await Promise.all([refused, join]);

    await h.unsubscribe(second);
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);
    const retrying = h.nextWrite();
    const retry = h.unsubscribe(first);
    (await retrying).accept();
    await retry;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      removeCommand,
    ]);
  });

  it("reports a refused release after departure and recovers the name on replacement", async () => {
    const h = bridgeWithHeldReplies();
    const departed = h.bridge.registerPeer();
    const successor = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const installed = h.subscribe(departed);
    (await writing).accept();
    await installed;

    const removing = h.nextWrite();
    const refused = expect(h.unsubscribe(departed)).rejects.toThrow(
      "refused cleanup",
    );
    h.bridge.removePeer(departed);
    (await removing).refuse("refused cleanup");
    await refused;
    expect((await h.resourceError).toPayload()).toEqual(
      expect.objectContaining({
        code: "TMUX_ERROR",
        message: expect.stringContaining("refused cleanup"),
      }),
    );

    const retrying = h.nextWrite();
    const installedFresh = h.subscribe(successor, WINDOW);
    const replacing = h.nextWrite();
    (await retrying).accept();
    (await replacing).accept();
    await installedFresh;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      removeCommand,
      subscribeCommand(WINDOW),
    ]);
  });
  it("keeps the upstream binding when an automatic release cannot send", async () => {
    const h = bridgeWithHeldReplies();
    const departed = h.bridge.registerPeer();
    const successor = h.bridge.registerPeer();
    const writing = h.nextWrite();
    const installed = h.subscribe(departed);
    (await writing).accept();
    await installed;

    h.refuseNextSend("writer paused");
    h.bridge.removePeer(departed);
    expect((await h.resourceError).message).toContain("writer paused");
    await h.subscribe(successor);
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);

    const removing = h.nextWrite();
    const freed = h.unsubscribe(successor);
    (await removing).accept();
    await freed;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      removeCommand,
    ]);
  });
});

describe("Electron subscription ownership on a shared tmux client", () => {
  it("waits for a replaced host's pending install and cleanup before installing the new format", async () => {
    const h = clientWithHeldReplies();
    const hub = createIpcHub();
    const firstHost = createMainBridge(h.client, hub.ipcMain);
    const first = createRendererBridge(hub.createRenderer().ipcRenderer);
    const installingFirst = h.nextWrite();
    const abandoned = expect(
      first.subscribeRaw(NAME, "", PANE),
    ).rejects.toMatchObject({
      code: "BRIDGE_ABORTED",
    });
    await installingFirst;
    firstHost.dispose();

    const nextHost = createMainBridge(h.client, hub.ipcMain);
    const next = createRendererBridge(hub.createRenderer().ipcRenderer);
    const installingNext = next.subscribeRaw(NAME, "", WINDOW);
    await hub.settled();
    expect(h.writes).toEqual([subscribeCommand(PANE)]);

    const removingFirst = h.nextWrite();
    (await installingFirst).accept();
    await removingFirst;
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);

    const replacing = h.nextWrite();
    (await removingFirst).accept();
    (await replacing).accept();
    await expect(installingNext).resolves.toMatchObject({ success: true });
    await abandoned;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      subscribeCommand(WINDOW),
    ]);
    await expect(next.subscribeRaw(NAME, "", WINDOW)).resolves.toBeNull();
    expect(h.writes).toHaveLength(3);

    const delivered = deferred<string>();
    next.on("subscription-changed", (event) => delivered.resolve(event.value));
    h.feed("%subscription-changed focus $1 @7 0 %1 : @7\n");
    expect(await delivered.promise).toBe("@7");
    const removingNext = h.nextWrite();
    const released = next.unsubscribe(NAME);
    (await removingNext).accept();
    await released;
    expect(h.writes).toEqual([
      subscribeCommand(PANE),
      removeCommand,
      subscribeCommand(WINDOW),
      removeCommand,
    ]);
    nextHost.dispose();
  });

  it("shares one binding across concurrent hosts until the last owner leaves", async () => {
    const h = clientWithHeldReplies();
    const a = createIpcHub();
    const b = createIpcHub();
    const firstHost = createMainBridge(h.client, a.ipcMain);
    const secondHost = createMainBridge(h.client, b.ipcMain);
    const first = createRendererBridge(a.createRenderer().ipcRenderer);
    const second = createRendererBridge(b.createRenderer().ipcRenderer);

    const writing = h.nextWrite();
    const install = first.subscribeRaw(NAME, "", PANE);
    await writing;
    const join = second.subscribeRaw(NAME, "", PANE);
    await b.settled();
    expect(h.writes).toEqual([subscribeCommand(PANE)]);
    (await writing).accept();
    expect(await join).toEqual(await install);
    await expect(second.subscribeRaw(NAME, "", WINDOW)).rejects.toMatchObject({
      code: "BRIDGE_SUBSCRIPTION_FORMAT_CONFLICT",
    });

    firstHost.dispose();
    await expect(second.subscribeRaw(NAME, "", PANE)).resolves.toBeNull();
    expect(h.writes).toEqual([subscribeCommand(PANE)]);

    const removing = h.nextWrite();
    const release = second.unsubscribe(NAME);
    (await removing).accept();
    await release;
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);
    secondHost.dispose();
  });
  it("withdraws a closed host's waiting admission before the shared cleanup replies", async () => {
    const h = clientWithHeldReplies();
    const a = createIpcHub();
    const b = createIpcHub();
    const firstHost = createMainBridge(h.client, a.ipcMain);
    const secondHost = createMainBridge(h.client, b.ipcMain);
    const first = createRendererBridge(a.createRenderer().ipcRenderer);
    const second = createRendererBridge(b.createRenderer().ipcRenderer);

    const writing = h.nextWrite();
    const install = first.subscribeRaw(NAME, "", PANE);
    (await writing).accept();
    await install;

    const removing = h.nextWrite();
    const release = first.unsubscribe(NAME);
    await removing;
    const withdrawn = expect(
      second.subscribeRaw(NAME, "", WINDOW),
    ).rejects.toMatchObject({
      code: "BRIDGE_ABORTED",
    });
    await b.settled();
    secondHost.dispose();
    await withdrawn;

    (await removing).accept();
    await release;
    expect(h.writes).toEqual([subscribeCommand(PANE), removeCommand]);
    firstHost.dispose();
  });
});

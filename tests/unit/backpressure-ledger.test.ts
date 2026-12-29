import { describe, expect, it } from "vitest";
import type { ConnectionState } from "../../src/connection-state.js";
import {
  BackpressureLedger,
  backpressurePolicy,
  type ResumeFailure,
} from "../../src/connectors/backpressure-ledger.js";
import { BridgeError } from "../../src/connectors/errors.js";
import { TransportSendError } from "../../src/errors.js";
import {
  listPaneTopology,
  refreshClientPaneAction,
} from "../../src/protocol/encoder.js";
import {
  PaneAction,
  type CommandResponse,
  type LayoutChangeMessage,
} from "../../src/protocol/types.js";
import { windowLayoutFields } from "../../src/protocol/layout.js";

const first = { id: 1 };
const second = { id: 2 };
const pause = (paneId = 7) => refreshClientPaneAction(paneId, PaneAction.Pause);
const resume = (paneId = 7) =>
  refreshClientPaneAction(paneId, PaneAction.Continue);
const layout: LayoutChangeMessage = {
  type: "layout-change",
  windowId: 2,
  ...windowLayoutFields("b260,80x24,0,0,3", "b260,80x24,0,0,3", "*"),
};

// [LAW:behavior-not-structure] The fake exposes tmux's command stream and
// lets the test hold each response while it drives the other side of a race.
function harness(high = 1000, low = 400) {
  const commands: string[] = [];
  const requests: {
    response: Promise<CommandResponse>;
    accept: (reply: CommandResponse) => void;
    reject: (reason: unknown) => void;
  }[] = [];
  const resumeFailures: ResumeFailure[] = [];
  const resourceErrors: BridgeError[] = [];
  const client = {
    connectionState: { status: "ready" } as ConnectionState,
    execute(command: string): Promise<CommandResponse> {
      commands.push(command);
      let accept!: (reply: CommandResponse) => void;
      let reject!: (reason: unknown) => void;
      const response = new Promise<CommandResponse>((resolve, fail) => {
        accept = resolve;
        reject = fail;
      });
      requests.push({ response, accept, reject });
      return response;
    },
  };
  const ledger = BackpressureLedger.forClient(client);
  const policy = backpressurePolicy({
    outputHighWatermark: high,
    outputLowWatermark: low,
    reportResumeFailure: (failure) => resumeFailures.push(failure),
    reportResourceError: (error) => resourceErrors.push(error),
  });
  async function reply(index: number, output: string[] = [], success = true) {
    const request = requests[index];
    request.accept({ commandNumber: index, timestamp: 0, output, success });
    await request.response;
  }
  async function reject(index: number, error: Error) {
    const request = requests[index];
    request.reject(error);
    await request.response.catch(() => {});
  }
  return {
    ledger,
    policy,
    commands,
    reply,
    reject,
    resumeFailures,
    resourceErrors,
  };
}

describe("BackpressureLedger", () => {
  it("rejects an invalid watermark configuration", () => {
    expect(() => harness(100, 100)).toThrow(BridgeError);
    expect(() => harness(100, 100)).toThrow(/BRIDGE_INVALID_ARG/);
  });

  it("uses inclusive watermarks for the slowest peer and waits for Pause acceptance", async () => {
    const { ledger, policy, commands, reply } = harness();

    ledger.account(first, 7, 600, policy);
    ledger.account(second, 7, 600, policy);
    expect(commands).toEqual([]);
    ledger.account(first, 7, 400, policy);
    expect(commands).toEqual([pause()]);

    ledger.ack(first, 7, 600, policy); // exactly low, but the second peer still holds 600
    ledger.ack(second, 7, 199, policy); // 401
    expect(commands).toEqual([pause()]);
    ledger.ack(second, 7, 1, policy);
    expect(commands).toEqual([pause()]); // tmux has not accepted Pause

    await reply(0);
    expect(commands).toEqual([pause(), resume()]);
  });

  it("keeps peers' drain signals separate and clamps oversized acks", async () => {
    const { ledger, policy, commands, reply } = harness();
    const peers = [first, second, { id: 3 }, { id: 4 }, { id: 5 }];
    for (const peer of peers) ledger.account(peer, 7, 1000, policy);
    await reply(0);

    ledger.clearPeers([first], policy);
    for (const peer of peers.slice(2)) ledger.ack(peer, 7, 600, policy);
    ledger.ack(second, 7, -2000, policy);
    expect(commands).toEqual([pause()]);
    ledger.ack(second, 7, 2000, policy);
    expect(commands).toEqual([pause(), resume()]);
  });

  it("honors a refill while Continue is waiting for its reply", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.account(first, 7, 1000, policy);
    await reply(0);
    ledger.clearPeers([first], policy);
    ledger.account(second, 7, 1000, policy);
    expect(commands).toEqual([pause(), resume()]);

    await reply(1);
    expect(commands).toEqual([pause(), resume(), pause()]);
  });

  it("keeps Continue demand through a refill below high while Pause is pending", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.account(first, 7, 1000, policy);
    ledger.ack(first, 7, 600, policy);
    ledger.account(first, 7, 599, policy);
    await reply(0);
    expect(commands).toEqual([pause(), resume()]);
  });

  it("reports Pause rejection and drives another Pause when output refills", async () => {
    const { ledger, policy, commands, reply, resourceErrors } = harness();
    ledger.account(first, 7, 1000, policy);
    ledger.ack(first, 7, 1000, policy);
    await reply(0, ["pause rejected"], false);
    expect(commands).toEqual([pause()]);
    expect(resourceErrors).toEqual([
      expect.objectContaining({
        code: "TMUX_ERROR",
        message: expect.stringContaining("pause rejected"),
      }),
    ]);

    ledger.account(first, 7, 1000, policy);
    expect(commands).toEqual([pause(), pause()]);
  });

  it("reports each live Continue failure and retries once without further traffic", async () => {
    const { ledger, policy, commands, reply, reject, resumeFailures } =
      harness();
    ledger.account(first, 7, 1000, policy);
    await reply(0);
    ledger.ack(first, 7, 1000, policy);

    await reject(1, new TransportSendError("backed up"));
    expect(commands).toEqual([pause(), resume(), resume()]);
    await reply(2, ["still busy"], false);
    expect(commands).toEqual([pause(), resume(), resume()]);
    expect(resumeFailures).toEqual([
      {
        paneId: 7,
        error: expect.objectContaining({
          message: expect.stringContaining("backed up"),
        }),
      },
      { paneId: 7, error: expect.objectContaining({ code: "TMUX_ERROR" }) },
    ]);
  });

  it("releases a late-accepted Pause after peer departure", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.account(first, 7, 1000, policy);
    ledger.clearPeers([first], policy);
    ledger.clearPeers([first], policy);
    expect(commands).toEqual([pause()]);
    await reply(0);
    expect(commands).toEqual([pause(), resume()]);
  });

  it("retires flows on upstream exit even if Pause later reports success", async () => {
    const { ledger, policy, commands, reply, resourceErrors } = harness();
    ledger.account(first, 7, 1000, policy);
    ledger.observe({ type: "exit" }, policy);
    await reply(0);
    expect(commands).toEqual([pause()]);
    expect(resourceErrors).toEqual([]);
  });

  it("coalesces possible pane loss checks and preserves a pane that moved and floated", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.observe({ type: "window-close", windowId: 2 }, policy);
    await Promise.resolve();
    expect(commands).toEqual([]);

    ledger.account(first, 7, 1000, policy);
    ledger.observe(
      { type: "window-pane-changed", windowId: 2, paneId: 7 },
      policy,
    );
    await reply(0);

    ledger.observe({ type: "unlinked-window-close", windowId: 2 }, policy);
    ledger.observe(layout, policy);
    expect(commands).toEqual([pause()]);
    await Promise.resolve();
    expect(commands).toEqual([pause(), listPaneTopology()]);

    ledger.account(second, 8, 1000, policy);
    expect(commands).toEqual([pause(), listPaneTopology(), pause(8)]);
    await reply(1, ["%7 @3 $0 1", "%8 @4 $0 0"]);
    ledger.clearPeers([first], policy);
    expect(commands).toEqual([pause(), listPaneTopology(), pause(8), resume()]);
  });

  it("retires a missing pane without releasing a newer flow based on an old listing", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.account(first, 7, 1000, policy);
    await reply(0);
    ledger.observe({ type: "window-close", windowId: 2 }, policy);
    await Promise.resolve();
    expect(commands).toEqual([pause(), listPaneTopology()]);
    ledger.account(second, 8, 1000, policy);
    await reply(2);

    await reply(1, []);
    ledger.clearPeers([first], policy);
    ledger.clearPeers([second], policy);
    expect(commands).toEqual([
      pause(),
      listPaneTopology(),
      pause(8),
      resume(8),
    ]);
  });

  it("discards an in-flight listing when a newer layout proves the pane still exists", async () => {
    const { ledger, policy, commands, reply } = harness();
    ledger.account(first, 3, 1000, policy);
    await reply(0);
    ledger.observe({ type: "window-close", windowId: 2 }, policy);
    await Promise.resolve();
    ledger.observe(layout, policy);
    await reply(1, []);
    ledger.clearPeers([first], policy);
    expect(commands).toEqual([pause(3), listPaneTopology(), resume(3)]);
  });

  it("reports an unreadable listing without treating it as pane disappearance", async () => {
    const { ledger, policy, commands, reply, resourceErrors } = harness();
    ledger.account(first, 7, 1000, policy);
    await reply(0);
    ledger.observe({ type: "sessions-changed" }, policy);
    await Promise.resolve();
    await reply(1, ["unreadable"]);
    expect(resourceErrors).toEqual([
      expect.objectContaining({ code: "BRIDGE_PROTOCOL_ERROR" }),
    ]);
    ledger.clearPeers([first], policy);
    expect(commands).toEqual([pause(), listPaneTopology(), resume()]);
  });
});

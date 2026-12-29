// tests/integration/idle-pane-suppression.test.ts
// Integration tests for opt-in idle-pane suppression against a real tmux server.
// Covers acceptance tests #27–#32 from tmux-pane-output-i3m.5.
//
// [LAW:verifiable-goals] Gated behind TMUX_INTEGRATION=1. Uses ephemeral
//   isolated servers — the developer's default tmux server is never touched.
// [LAW:behavior-not-structure] Asserts the observable tmux-side effect: the
//   `refresh-client -A '%N:pause|continue'` command on the wire, and (for #32)
//   the per-control-mode-client isolation of pausing. A recording transport
//   wrapper captures outbound commands; nothing reaches into the suppressor.

import { describe, it, beforeEach, afterEach, expect } from "vitest";
import { attachLineSink, type LineEvent } from "../../src/line-sink.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import {
  uniqueSocket,
  uniqueName,
  readUntil,
  attachSession,
  attachClient,
  recordingTransport,
  waitForPaneText,
} from "../helpers/integration.js";
import type { TmuxClient, TmuxClientOptions } from "../../src/client.js";
import {
  serverScope,
  paneScope,
  windowScope,
  parsePaneListLine,
  type BytesSink,
} from "../../src/pane-output.js";
import { PaneAction } from "../../src/protocol/types.js";

const RUN_INTEGRATION = process.env.TMUX_INTEGRATION === "1";

interface Recorded {
  client: TmuxClient;
  sent: string[];
}

/** Create a session on the isolated socket and return a recorded ready client. */
async function createClient(
  socketName: string,
  sessionName: string,
  clientOptions?: TmuxClientOptions,
): Promise<Recorded> {
  const sent: string[] = [];
  const client = await attachSession(socketName, sessionName, {
    clientOptions,
    wrapTransport: (inner) => recordingTransport(inner, sent),
  });
  return { client, sent };
}

/** Attach a recorded (possibly second) control-mode client to a session. */
async function attachRecorded(
  socketName: string,
  sessionName: string,
): Promise<Recorded> {
  const sent: string[] = [];
  const client = await attachClient(socketName, sessionName, {
    wrapTransport: (inner) => recordingTransport(inner, sent),
  });
  return { client, sent };
}

async function listAllPanes(
  client: TmuxClient,
): Promise<{ paneId: number; windowId: number; sessionId: number }[]> {
  const response = await client.execute(
    "list-panes -a -F '#{pane_id} #{window_id} #{session_id}'",
  );
  return response.output.flatMap((line) => {
    const parsed = parsePaneListLine(line);
    return parsed !== null ? [parsed] : [];
  });
}

function sendOutputToPane(
  client: TmuxClient,
  paneId: number,
): Promise<unknown> {
  return client.execute(
    `send-keys -t %${paneId} 'echo idle-test-${paneId}' Enter`,
  );
}

function makeRecordingSink(arrived: number[]): BytesSink {
  return {
    write: (msg) => arrived.push(msg.paneId),
    end: () => undefined,
  };
}

// Did this pause / continue for this pane reach the wire?
const sentAction = (sent: string[], paneId: number, action: PaneAction) =>
  sent.some((c) => c.includes(`%${paneId}:${action}`));

// Resolve once it has; a timeout quotes every pause / continue sent for the pane.
const waitForAction = (sent: string[], paneId: number, action: PaneAction) =>
  readUntil(
    () => sent.filter((c) => c.includes(`%${paneId}:`)),
    (forPane) => sentAction(forPane, paneId, action),
    `%${paneId} was never sent ${action}`,
  );

const waitForArrival = (arrived: number[], paneId: number) =>
  readUntil(
    () => [...new Set(arrived)],
    (panes) => panes.includes(paneId),
    `no output from %${paneId} arrived`,
  );

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)("Idle pane suppression", () => {
  let socketName = "";
  const clients: TmuxClient[] = [];

  beforeEach(() => {
    socketName = uniqueSocket("idle");
  });

  afterEach(() => {
    for (const c of clients) c.close();
    clients.length = 0;
    if (socketName !== "") killTmuxServer(socketName);
    socketName = "";
  });

  // ── #27: Suppression activates on idle ──────────────────────────────────
  it("IDLE-27: pauses an idle pane that has no consumers", async () => {
    const { client, sent } = await createClient(
      socketName,
      uniqueName("idle27"),
      { idlePaneSuppression: true },
    );
    clients.push(client);

    const panes = await listAllPanes(client);
    const paneX = panes[0].paneId;
    // Bootstrap learns %X, finds no admitting attachment, pauses it.
    await waitForAction(sent, paneX, PaneAction.Pause);
  }, 15000);

  // ── #28: Suppression releases on attach ─────────────────────────────────
  it("IDLE-28: continues a paused pane when a sink attaches, then delivers bytes", async () => {
    const { client, sent } = await createClient(
      socketName,
      uniqueName("idle28"),
      { idlePaneSuppression: true },
    );
    clients.push(client);

    const paneX = (await listAllPanes(client))[0].paneId;
    await waitForAction(sent, paneX, PaneAction.Pause);

    sent.length = 0;
    const arrived: number[] = [];
    const dispose = client.attachBytesSink(makeRecordingSink(arrived), {
      scope: paneScope(paneX),
    });
    await waitForAction(sent, paneX, PaneAction.Continue);

    await sendOutputToPane(client, paneX);
    await waitForArrival(arrived, paneX);
    dispose();
  }, 15000);

  // ── #29: Suppression re-activates on detach ─────────────────────────────
  it("IDLE-29: re-pauses a pane when its last sink detaches", async () => {
    const { client, sent } = await createClient(
      socketName,
      uniqueName("idle29"),
      { idlePaneSuppression: true },
    );
    clients.push(client);

    const paneX = (await listAllPanes(client))[0].paneId;
    const dispose = client.attachBytesSink(makeRecordingSink([]), {
      scope: paneScope(paneX),
    });
    await waitForAction(sent, paneX, PaneAction.Continue);

    sent.length = 0;
    dispose();
    await waitForAction(sent, paneX, PaneAction.Pause);
  }, 15000);

  it("follows a new pane's output through a move and pauses it when the destination reader detaches", async () => {
    const { client, sent } = await createClient(
      socketName,
      uniqueName("idle-move"),
      { idlePaneSuppression: true },
    );
    clients.push(client);
    const [initial] = await listAllPanes(client);
    const source: LineEvent[] = [];
    const stopSource = attachLineSink(client, (line) => source.push(line), {
      scope: windowScope(initial.windowId),
    });
    const rawCat = 'stty raw -echo && printf "READY\\n" && exec cat';
    const split = await client.execute(
      `split-window -d -t %${initial.paneId} -P -F '#{pane_id} #{window_id} #{session_id}' /bin/sh -c '${rawCat}'`,
    );
    const pane = parsePaneListLine(split.output[0]);
    if (!pane) throw new Error("split did not return a pane");
    await waitForPaneText(client, pane.paneId, "READY");
    const sendLine = (marker: string) =>
      client.execute(
        `send-keys -l -t %${pane.paneId} '${marker}' ; send-keys -t %${pane.paneId} C-j`,
      );
    const before = uniqueName("before");
    const saw = (lines: LineEvent[], marker: string) =>
      lines.some(
        ({ paneId, line }) => paneId === pane.paneId && line === marker,
      );
    await sendLine(before);
    await readUntil(
      () => source,
      (lines) => saw(lines, before),
      `source missed %${pane.paneId} line ${before}`,
    );
    expect(sentAction(sent, pane.paneId, PaneAction.Continue)).toBe(false);

    const window = await client.execute("new-window -d -P -F '#{window_id}'");
    const destinationWindow = window.output[0].trim();
    await client.execute(
      `join-pane -d -s %${pane.paneId} -t ${destinationWindow}`,
    );
    await waitForAction(sent, pane.paneId, PaneAction.Pause);

    const destination: LineEvent[] = [];
    const stopDestination = attachLineSink(
      client,
      (line) => destination.push(line),
      {
        scope: windowScope(Number(destinationWindow.slice(1))),
      },
    );
    await waitForAction(sent, pane.paneId, PaneAction.Continue);
    const after = uniqueName("after");
    await sendLine(after);
    await readUntil(
      () => destination,
      (lines) => saw(lines, after),
      `destination missed %${pane.paneId} line ${after}`,
    );
    expect(source).not.toContainEqual({ paneId: pane.paneId, line: after });

    sent.length = 0;
    stopDestination();
    await waitForAction(sent, pane.paneId, PaneAction.Pause);
    stopSource();
  }, 15000);

  // ── #32: Control-mode client isolation ──────────────────────────────────
  it("IDLE-32: pausing on one control-mode client does not pause output for another", async () => {
    const session = uniqueName("idle32");
    // Client 1: suppression on, no sinks → it pauses every idle pane (for itself).
    const c1 = await createClient(socketName, session, {
      idlePaneSuppression: true,
    });
    clients.push(c1.client);

    // Client 2: a SECOND control-mode client on the same session, no
    // suppression, with a serverScope sink that records arrivals.
    const c2 = await attachRecorded(socketName, session);
    clients.push(c2.client);
    const arrived: number[] = [];
    c2.client.attachBytesSink(makeRecordingSink(arrived), {
      scope: serverScope,
    });

    const paneX = (await listAllPanes(c1.client))[0].paneId;
    // Client 1 pauses %X for itself.
    await waitForAction(c1.sent, paneX, PaneAction.Pause);

    // Drive output; client 2 (which never paused) must still receive it.
    await sendOutputToPane(c2.client, paneX);
    await waitForArrival(arrived, paneX);
  }, 20000);
});

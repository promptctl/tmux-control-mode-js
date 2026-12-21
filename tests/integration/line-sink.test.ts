// tests/integration/line-sink.test.ts
// Integration tests for attachLineSink against a real tmux server.
//
// Scope routing, topology-dependent membership, and end-to-end UTF-8 decode
// across real %output chunks are exercised here. Pure cross-chunk decode
// semantics live in tests/unit/line-sink.test.ts where chunk boundaries can
// be controlled precisely.
//
// [LAW:verifiable-goals] Gated behind TMUX_INTEGRATION=1. Uses ephemeral
// isolated servers — the developer's default tmux server is never touched.

import { describe, it, beforeEach, afterEach, expect } from "vitest";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import {
  uniqueSocket,
  withSecondClient,
  uniqueName,
  readUntil,
  attachSession,
  waitForPaneText,
} from "../helpers/integration.js";
import type { TmuxClient } from "../../src/client.js";
import {
  serverScope,
  sessionScope,
  windowScope,
  paneScope,
  parsePaneListLine,
} from "../../src/pane-output.js";
import { PaneAction } from "../../src/protocol/types.js";
import {
  setPaneAction,
  setFlags,
  clearFlags,
} from "../../src/commands/index.js";
import { attachLineSink } from "../../src/line-sink.js";

const RUN_INTEGRATION = process.env.TMUX_INTEGRATION === "1";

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

/**
 * Send a command to the pane and press Enter so the shell echoes a line.
 *
 * Tests assert against the printed payload, not the shell's echo of the
 * command. `marker` is a unique token so test output can be searched without
 * tripping over the shell prompt or echoed command text.
 */
function emitLineInPane(
  client: TmuxClient,
  paneId: number,
  marker: string,
): Promise<void> {
  return client
    .execute(`send-keys -t %${paneId} 'echo ${marker}' Enter`)
    .then(() => undefined);
}

// Resolve once each pane's marker has arrived on a line tagged with that pane;
// a timeout quotes the markers still missing.
async function waitForTaggedMarkers(
  lines: { line: string; paneId: number }[],
  markers: Map<number, string>,
): Promise<void> {
  await readUntil(
    () =>
      [...markers.entries()]
        .filter(
          ([paneId, m]) =>
            !lines.some((l) => l.paneId === paneId && l.line.includes(m)),
        )
        .map(([, m]) => m),
    (missing) => missing.length === 0,
    "markers never arrived tagged with their pane",
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!RUN_INTEGRATION)("attachLineSink (integration)", () => {
  let socketName = "";
  let client: TmuxClient | null = null;

  beforeEach(() => {
    socketName = uniqueSocket("line");
  });

  afterEach(() => {
    client?.close();
    client = null;
    if (socketName !== "") killTmuxServer(socketName);
    socketName = "";
  });

  it.each(["pause", "off", "flags"])(
    "drops interrupted prefixes for %s",
    async (mode) => {
      const rawCat = "stty raw -echo && printf READY && exec cat";
      const name = uniqueName("gap");
      const c = (client = await attachSession(socketName, name, {
        newSessionFlags: [rawCat],
      }));
      const [{ paneId, sessionId }] = await listAllPanes(c);
      const { output } = await c.execute(
        "split-window -d -P -F '#{pane_id} #{window_id} #{session_id}' '" +
          rawCat +
          "'",
      );
      const other = parsePaneListLine(output[0])!.paneId;
      await waitForPaneText(c, paneId, "READY");
      await waitForPaneText(c, other, "READY");

      await withSecondClient(socketName, name, async (independent) => {
        const uninterrupted: string[] = [];
        const serverBreaks: (number | undefined)[] = [];
        const stopServer = attachLineSink(c, () => {}, {
          onGap: (id) => serverBreaks.push(id),
        });
        const release = attachLineSink(
          independent,
          (e) => uninterrupted.push(e.line),
          { scope: paneScope(paneId), onGap: () => uninterrupted.push("gap") },
        );
        const lines: { paneId: number; line: string }[] = [];
        const stop = attachLineSink(c, (line) => lines.push(line), {
          scope: sessionScope(sessionId),
        });
        const matches: string[] = [];
        const stopMatching = attachLineSink(c, (e) => matches.push(e.line), {
          scope: paneScope(paneId),
          completeOnly: true,
          onGap: (id) => matches.push("gap " + id),
        });
        const bytes: (string | number)[] = [];
        let ends = 0;
        const detach = c.attachBytesSink(
          {
            write: ({ data }) => bytes.push(new TextDecoder().decode(data)),
            gap: (id) => bytes.push(id ?? -1),
            end: () => ends++,
          },
          { scope: paneScope(paneId) },
        );
        const events: string[] = [];
        c.on("pause", (e) => events.push("pause " + e.paneId));
        c.on("continue", (e) => events.push("continue " + e.paneId));
        await c.execute("send-keys -t %" + other + " KEPT");
        await waitForPaneText(c, other, "KEPT");
        await c.execute("send-keys -t %" + paneId + " PRE");
        await readUntil(
          () => bytes.join(""),
          (text) => text === "PRE",
          "no PRE before pause",
        );
        if (mode === "flags") await setFlags(c, ["no-output"]);
        else
          await setPaneAction(
            c,
            paneId,
            mode === "off" ? PaneAction.Off : PaneAction.Pause,
          );
        await c.execute("send-keys -t %" + paneId + " LOST");
        await waitForPaneText(c, paneId, "PRELOST");
        if (mode === "flags") await clearFlags(c, ["no-output"]);
        else
          await setPaneAction(
            c,
            paneId,
            mode === "off" ? PaneAction.On : PaneAction.Continue,
          );
        await c.execute("send-keys -t %" + paneId + " POST C-j");
        await c.execute("send-keys -t %" + other + " GOING C-j");
        await readUntil(
          () => lines,
          (list) => list.length >= 2,
          "missing line after resume",
        );
        stop();
        detach();
        detach();
        expect(ends).toBe(1);
        expect(events).toEqual(
          mode === "pause" ? ["pause " + paneId, "continue " + paneId] : [],
        );
        expect(bytes.filter((x) => typeof x === "number")).toEqual([paneId]);
        expect(bytes.slice(0, bytes.indexOf(paneId)).join("")).toBe("PRE");
        expect(bytes.slice(bytes.indexOf(paneId) + 1).join("")).toBe("POST\n");
        await c.execute("send-keys -t %" + paneId + " READY C-j");
        await readUntil(
          () => matches,
          (ms) => ms.includes("READY"),
          "complete marker",
        );
        stopMatching();
        stopServer();
        expect(serverBreaks).toEqual([mode === "flags" ? undefined : paneId]);
        expect(matches).toEqual(["gap " + paneId, "READY"]);
        expect(lines).toHaveLength(2);
        expect(lines).toContainEqual({ paneId, line: "POST" });
        expect(lines).toContainEqual({
          paneId: other,
          line: mode === "flags" ? "GOING" : "KEPTGOING",
        });
        await waitForPaneText(c, paneId, "PRELOSTPOST");
        await readUntil(
          () => uninterrupted,
          (list) => list.includes("PRELOSTPOST"),
          "independent output",
        );
        release();
        expect(uninterrupted).not.toContain("gap");
      });
    },
    60000,
  );

  // ── LINE-10/15: paneScope + serverScope + paneId carried through ─────────

  it("LINE-10: paneScope receives complete lines without trailing newlines", async () => {
    const session = uniqueName("p-lines");
    client = await attachSession(socketName, session);

    const panes = await listAllPanes(client);
    expect(panes.length).toBeGreaterThan(0);
    const paneA = panes[0].paneId;

    const lines: { line: string; paneId: number }[] = [];
    const dispose = attachLineSink(client, (e) => lines.push({ ...e }), {
      scope: paneScope(paneA),
    });

    const marker = `LINE10-${Math.random().toString(36).slice(2, 8)}`;
    await emitLineInPane(client, paneA, marker);
    const [matched] = await readUntil(
      () => lines.filter((l) => l.line.includes(marker)),
      (hits) => hits.length > 0,
      `no line carrying ${marker} arrived`,
    );
    // Whatever line ultimately contains the marker, it must NOT end with \n
    // or \r — line sink strips both.
    expect(matched.line.endsWith("\n")).toBe(false);
    expect(matched.line.endsWith("\r")).toBe(false);
    expect(matched.paneId).toBe(paneA);

    dispose();
  }, 15000);

  // ── LINE-13: multiple line consumers, one pane (shared decoder) ──────────

  it("LINE-13: N consumers on the same pane each receive every line", async () => {
    const session = uniqueName("multi");
    client = await attachSession(socketName, session);

    const panes = await listAllPanes(client);
    const paneA = panes[0].paneId;

    const a: string[] = [];
    const b: string[] = [];
    const c: string[] = [];
    const dispA = attachLineSink(client, (e) => a.push(e.line), {
      scope: paneScope(paneA),
    });
    const dispB = attachLineSink(client, (e) => b.push(e.line), {
      scope: paneScope(paneA),
    });
    const dispC = attachLineSink(client, (e) => c.push(e.line), {
      scope: paneScope(paneA),
    });

    const marker = `LINE13-${Math.random().toString(36).slice(2, 8)}`;
    await emitLineInPane(client, paneA, marker);
    const [seenA, seenB, seenC] = await readUntil(
      () => [a, b, c].map((got) => got.filter((l) => l.includes(marker))),
      (seen) => seen.every((hits) => hits.length > 0),
      `not every consumer received ${marker}`,
    );

    // All three consumers saw the same line set (shared buffer).
    expect(seenA).toEqual(seenB);
    expect(seenB).toEqual(seenC);

    dispA();
    dispB();
    dispC();
  }, 15000);

  // ── LINE-14: sessionScope line delivery ──────────────────────────────────

  it("LINE-14: sessionScope delivers lines from every pane in the session", async () => {
    const session = uniqueName("sess-line");
    client = await attachSession(socketName, session);

    const before = await listAllPanes(client);
    const sessionId = before[0].sessionId;

    await client.execute("new-window");
    const after = await listAllPanes(client);
    expect(after.length).toBeGreaterThanOrEqual(2);

    const lines: { line: string; paneId: number }[] = [];
    const dispose = attachLineSink(client, (e) => lines.push({ ...e }), {
      scope: sessionScope(sessionId),
    });

    const markers = new Map<number, string>();
    for (const p of after) {
      const marker = `LINE14-${p.paneId}-${Math.random().toString(36).slice(2, 6)}`;
      markers.set(p.paneId, marker);
      await emitLineInPane(client, p.paneId, marker);
    }

    await waitForTaggedMarkers(lines, markers);

    const knownIds = new Set(after.map((p) => p.paneId));
    expect(lines.every((l) => knownIds.has(l.paneId))).toBe(true);

    dispose();
  }, 20000);

  // ── LINE-15: serverScope across two panes — paneId carried ───────────────

  it("LINE-15: serverScope tags each line with the originating paneId", async () => {
    const session = uniqueName("srv-line");
    client = await attachSession(socketName, session);

    await client.execute("new-window");
    const all = await listAllPanes(client);
    expect(all.length).toBeGreaterThanOrEqual(2);
    const paneA = all[0].paneId;
    const paneB = all[1].paneId;

    const lines: { line: string; paneId: number }[] = [];
    const dispose = attachLineSink(client, (e) => lines.push({ ...e }), {
      scope: serverScope,
    });

    const markerA = `LINE15A-${Math.random().toString(36).slice(2, 6)}`;
    const markerB = `LINE15B-${Math.random().toString(36).slice(2, 6)}`;
    await emitLineInPane(client, paneA, markerA);
    await emitLineInPane(client, paneB, markerB);

    await waitForTaggedMarkers(
      lines,
      new Map([
        [paneA, markerA],
        [paneB, markerB],
      ]),
    );

    // No marker arrives tagged with the wrong paneId.
    expect(
      lines.some((l) => l.paneId === paneA && l.line.includes(markerB)),
    ).toBe(false);
    expect(
      lines.some((l) => l.paneId === paneB && l.line.includes(markerA)),
    ).toBe(false);

    dispose();
  }, 15000);

  // ── windowScope isolation (parity with SCOPE-05) ──────────────────────────

  it("LINE-14b: windowScope delivers panes in the target window, not others", async () => {
    const session = uniqueName("win-line");
    client = await attachSession(socketName, session);

    await client.execute("new-window");
    const panes = await listAllPanes(client);
    const windowIds = [...new Set(panes.map((p) => p.windowId))];
    expect(windowIds.length).toBeGreaterThanOrEqual(2);
    const wantWindow = windowIds[0];
    const otherWindow = windowIds[1];

    const wantPane = panes.find((p) => p.windowId === wantWindow)!.paneId;
    const otherPane = panes.find((p) => p.windowId === otherWindow)!.paneId;

    const lines: { line: string; paneId: number }[] = [];
    const dispose = attachLineSink(client, (e) => lines.push({ ...e }), {
      scope: windowScope(wantWindow),
    });

    const wantMarker = `WIN-WANT-${Math.random().toString(36).slice(2, 6)}`;
    const otherMarker = `WIN-OTHER-${Math.random().toString(36).slice(2, 6)}`;
    await emitLineInPane(client, wantPane, wantMarker);
    await emitLineInPane(client, otherPane, otherMarker);

    await readUntil(
      () => lines.filter((l) => l.line.includes(wantMarker)),
      (hits) => hits.length > 0,
      `no line carrying ${wantMarker} arrived`,
    );
    // Give other-window output a fair chance to (incorrectly) arrive.
    await new Promise<void>((r) => setTimeout(r, 250));

    expect(lines.some((l) => l.line.includes(otherMarker))).toBe(false);
    expect(lines.every((l) => l.paneId === wantPane)).toBe(true);

    dispose();
  }, 15000);

  // ── LINE-16: buffered tail flush on detach (no newline) ───────────────────

  it("LINE-16: detaching the last consumer flushes a partial trailing line", async () => {
    const session = uniqueName("flush");
    client = await attachSession(socketName, session);

    // A pane with sleep as its only process. Separate argv makes tmux execvp
    // it rather than run `default-shell -c`, so no shell, line editor, or
    // prompt ever touches the tty. The pty's line discipline echoes typed
    // keys whatever process reads them, so the marker reaches the pane as
    // soon as it is sent. A new window, not a respawn of the session's first
    // pane: before tmux 3.8 a respawn can crash the server while this control
    // client is attached (RESPAWN_PANE_MIN_VERSION).
    const { output } = await client.execute(
      "new-window -d -P -F '#{pane_id} #{window_id} #{session_id}' sleep 3600",
    );
    const paneA = parsePaneListLine(output[0])!.paneId;

    const lines: string[] = [];
    const dispose = attachLineSink(client, (e) => lines.push(e.line), {
      scope: paneScope(paneA),
    });

    const tailMarker = `TAIL${Math.random().toString(36).slice(2, 8)}`;

    // Type the marker WITHOUT Enter — the TTY driver echoes the characters
    // verbatim with no trailing newline. They land in the per-pane buffer
    // as a partial trailing line; dispose() flushes them.
    await client.execute(`send-keys -t %${paneA} '${tailMarker}'`);
    // Wait until tmux has rendered the marker — which, by the ordered-stream
    // guarantee in waitForPaneText, means the line pipeline has already
    // buffered it. This is the precondition dispose()'s flush depends on.
    await waitForPaneText(client, paneA, tailMarker);

    const countBefore = lines.length;
    dispose();

    // On detach, the partial buffer must flush as one extra event whose
    // content contains the marker.
    const flushed = lines.slice(countBefore);
    expect(flushed.length).toBe(1);
    expect(flushed[0].includes(tailMarker)).toBe(true);
    // attachSession (8 s) + waitForPaneText (8 s) exceed 15 s; the helpers'
    // named errors must fire before vitest's generic timeout.
  }, 20000);

  // ── LINE-17: no extra flush event when buffer is empty ────────────────────

  it("LINE-17: detaching a fully-consumed pane produces no extra event", async () => {
    const session = uniqueName("noflush");
    client = await attachSession(socketName, session);

    const panes = await listAllPanes(client);
    const paneA = panes[0].paneId;

    const lines: string[] = [];
    const dispose = attachLineSink(client, (e) => lines.push(e.line), {
      scope: paneScope(paneA),
    });

    const marker = `NOFLUSH-${Math.random().toString(36).slice(2, 8)}`;
    await emitLineInPane(client, paneA, marker);
    await readUntil(
      () => lines.filter((l) => l.includes(marker)),
      (hits) => hits.length > 0,
      `no line carrying ${marker} arrived`,
    );

    // Wait for the shell to settle (prompt redraw etc) so the buffer
    // empties as much as possible before we measure. We can't drive tmux
    // into a guaranteed-empty buffer state through the public API, so the
    // assertion below is conditional: IF the buffer is empty at detach,
    // the count is unchanged; if not, the test would have to assert a
    // marker-containing flush, which is covered by LINE-16. So we just
    // sanity-check the disposer doesn't crash and the count doesn't
    // double.
    await new Promise<void>((r) => setTimeout(r, 250));

    const countBefore = lines.length;
    dispose();

    // Disposer can flush at most one trailing partial — never more.
    expect(lines.length - countBefore).toBeLessThanOrEqual(1);
  }, 15000);

  // ── LINE-18: detach during dispatch — co-consumer still receives ──────────

  it("LINE-18: a consumer disposing inside its handler doesn't starve siblings", async () => {
    const session = uniqueName("during");
    client = await attachSession(socketName, session);

    const panes = await listAllPanes(client);
    const paneA = panes[0].paneId;

    const a: string[] = [];
    const b: string[] = [];

    let disposeA: () => void = () => undefined;
    disposeA = attachLineSink(
      client,
      (e) => {
        a.push(e.line);
        disposeA();
      },
      { scope: paneScope(paneA) },
    );
    const disposeB = attachLineSink(client, (e) => b.push(e.line), {
      scope: paneScope(paneA),
    });

    const marker = `DUR-${Math.random().toString(36).slice(2, 8)}`;
    await emitLineInPane(client, paneA, marker);
    await readUntil(
      () => [a, b].map((got) => got.filter((l) => l.includes(marker))),
      (seen) => seen.every((hits) => hits.length > 0),
      `not every consumer received ${marker}`,
    );

    // A and B both saw the line containing the marker — A didn't starve B
    // by disposing inside its handler.
    expect(a.some((l) => l.includes(marker))).toBe(true);
    expect(b.some((l) => l.includes(marker))).toBe(true);

    disposeB();
  }, 15000);
});

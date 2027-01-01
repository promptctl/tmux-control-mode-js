// examples/web-multiplexer/web/search-store.test.ts
//
// SearchStore's live feed reads pane bytes from the sink registry: chunks
// written into its server-scope sink are indexed on the next tick and found
// by a query. Its history backfill re-runs when the connection announces
// `reconnected`.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { serverScope } from "@promptctl/tmux-control-mode-js/protocol";
import { SearchStore, type SearchConnection } from "./search-store.ts";
import { fakeSinkRegistry } from "./fake-sink-registry.ts";
import { OK, fakeBridge } from "./fake-bridge.ts";
import { BridgePaneStreamClient } from "./pane-stream-bridge.ts";
import type { PaneOutputHandler, StateHandler } from "./bridge.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SearchStore live feed", () => {
  it("keeps complete search results without joining lines across a bridge replacement", () => {
    let state!: StateHandler;
    let output!: PaneOutputHandler;
    const bridge = fakeBridge({
      onState(handler) {
        state = handler;
        return () => {};
      },
      onPaneOutput(handler) {
        output = handler;
        return () => {};
      },
    });
    const store = new SearchStore(new BridgePaneStreamClient(bridge));
    const write = (text: string) =>
      output({ paneId: 7, data: new TextEncoder().encode(text) });
    state({ status: "ready" });
    write("before\nmi");
    vi.advanceTimersByTime(200);
    write("dway\nmis");
    state({ status: "closed", reason: "disposed" });
    state({ status: "ready" });
    write("leading\n");
    vi.advanceTimersByTime(200);
    for (const line of ["before", "midway", "leading"]) {
      store.setQuery(line);
      expect(store.results.map((hit) => hit.text)).toEqual([line]);
    }
    store.dispose();
  });

  it("keeps another pane's partial search result across a pause", () => {
    const { registry, attached } = fakeSinkRegistry();
    const store = new SearchStore({
      ...registry,
      execute: () => Promise.reject(new Error("unexpected command")),
      on() {},
      off() {},
    });
    const { sink } = attached[0];
    const write = (paneId: number, text: string) =>
      sink.write({ paneId, data: new TextEncoder().encode(text) });
    write(5, "LOST");
    write(6, "KEPT");
    sink.gap?.(5);
    write(5, "GOING\n");
    write(6, "GOING\n");
    vi.advanceTimersByTime(200);
    store.setQuery("GOING");
    expect(store.results.map((hit) => hit.text).sort()).toEqual([
      "GOING",
      "KEPTGOING",
    ]);
    store.dispose();
  });

  it("indexes the lines a pane's server-scope sink receives, and detaches on dispose", () => {
    const { registry, attached } = fakeSinkRegistry();
    const store = new SearchStore({
      ...registry,
      execute: () => Promise.reject(new Error("not used by this case")),
      on: () => {},
      off: () => {},
    });
    expect(attached).toHaveLength(1);
    expect(attached[0].options).toEqual({ scope: serverScope });

    attached[0].sink.write({
      paneId: 7,
      data: new TextEncoder().encode("needle in a haystack\r\n"),
    });
    vi.advanceTimersByTime(200);
    store.setQuery("needle");

    expect(store.results.map((h) => [h.paneId, h.text])).toEqual([
      [7, "needle in a haystack"],
    ]);

    store.dispose();
    expect(attached[0].detached).toBe(true);
  });
});

/** A connection whose one pane, %7, holds `history`; records every command
 *  and the `reconnected` handlers currently subscribed. */
function historyConnection(history: string[]): {
  conn: SearchConnection;
  commands: string[];
  reconnect(): void;
  subscribed(): number;
} {
  const commands: string[] = [];
  const reconnected = new Set<(ev: never) => void>();
  const conn: SearchConnection = {
    ...fakeSinkRegistry().registry,
    execute: (command) => {
      commands.push(command);
      if (command.startsWith("list-panes")) {
        return Promise.resolve({ ...OK, output: ["%7", "%7"] });
      }
      if (command.startsWith("display-message -p -t '%7' ")) {
        return Promise.resolve({
          ...OK,
          output: [`80\t1\t${history.length}\t`],
        });
      }
      if (command.startsWith("if-shell -F -t %7 ")) {
        return Promise.resolve({ ...OK, output: [...history, "", "0\t"] });
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    },
    on: (event: string, h: (ev: never) => void) => {
      expect(event).toBe("reconnected");
      reconnected.add(h);
    },
    off: (event: string, h: (ev: never) => void) => {
      expect(event).toBe("reconnected");
      reconnected.delete(h);
    },
  };
  return {
    conn,
    commands,
    reconnect: () =>
      reconnected.forEach((h) => h({ type: "reconnected" } as never)),
    subscribed: () => reconnected.size,
  };
}

describe("SearchStore backfill", () => {
  it("re-runs the backfill after a reconnect, and unsubscribes on dispose", async () => {
    const { conn, commands, reconnect, subscribed } = historyConnection([
      "old history",
    ]);
    const store = new SearchStore(conn);

    const backfillCommands = [
      expect.stringContaining("list-panes -a"),
      expect.stringContaining("display-message -p -t '%7' "),
      expect.stringContaining("capture-pane -pqN -S - -t %7"),
    ];
    await store.ensureBackfilled();
    expect(commands).toEqual(backfillCommands);
    store.setQuery("history");
    expect(store.results.map(({ paneId, text }) => [paneId, text])).toEqual([
      [7, "old history"],
    ]);

    reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(commands).toEqual([...backfillCommands, ...backfillCommands]);
    expect(store.backfilled).toBe(true);

    store.dispose();
    expect(subscribed()).toBe(0);
  });

  it("does not backfill on a reconnect before search mode was entered", async () => {
    const { conn, commands, reconnect } = historyConnection([]);
    const store = new SearchStore(conn);

    reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(commands).toEqual([]);
    store.dispose();
  });
});

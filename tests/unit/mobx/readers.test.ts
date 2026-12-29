// tests/unit/mobx/readers.test.ts
// What the model reads from tmux's reports, where a client shows a pane, and
// which client is looked at — tmux-reactive-51u.s60.

import { describe, expect, it } from "vitest";
import {
  CLIENTS,
  CURSOR,
  fieldSpec,
  PANE_GEOMETRY,
  PROCESS,
  readListing,
  STATUS_LINES,
  TITLE,
} from "../../../src/mobx/feeds.js";
import { choose } from "../../../src/mobx/focus.js";
import { onScreen, placement } from "../../../src/mobx/placement.js";
import { readRecords } from "../../../src/mobx/records.js";
import { parseVariableName } from "../../../src/mobx/variable.js";

// A report as tmux writes it: every field followed by a tab.
const report = (...fields: (string | number)[]): string =>
  fields.map((field) => `${field}\t`).join("");

describe("readListing", () => {
  it("reads sessions, their windows in order and each window's panes", () => {
    const listing = readListing(
      report(
        ...["S", 0, "main"],
        ...["W", 0, 0, 0],
        ...["P", 0, 0, "P", 1, 1],
        ...["W", 2, 1, 1],
        ...["P", 2, 1],
      ),
    );
    expect(listing?.sessions.get(0)).toEqual({
      name: "main",
      links: [
        { index: 0, windowId: 0 },
        { index: 1, windowId: 2 },
      ],
      currentWindowId: 2,
    });
    expect(listing?.windows.get(0)).toEqual({
      paneIds: [0, 1],
      activePaneId: 1,
      sessionIds: [0],
    });
    expect([...(listing?.panes ?? [])]).toEqual([
      [0, 0],
      [1, 0],
      [2, 2],
    ]);
  });

  it("reads a window linked into two sessions once, with both sessions", () => {
    const listing = readListing(
      report(
        ...["S", 0, "a", "W", 5, 0, 1, "P", 7, 1],
        ...["S", 1, "b", "W", 5, 3, 1, "P", 7, 1],
      ),
    );
    expect(listing?.windows.get(5)).toEqual({
      paneIds: [7],
      activePaneId: 7,
      sessionIds: [0, 1],
    });
    expect(listing?.sessions.get(1)?.links).toEqual([
      { index: 3, windowId: 5 },
    ]);
  });

  it("decodes a session name tmux escaped", () => {
    const listing = readListing(
      report("S", 0, "tab\\there", "W", 0, 0, 1, "P", 0, 1),
    );
    expect(listing?.sessions.get(0)?.name).toBe("tab\there");
  });

  it.each([
    ["a record of an unknown kind", report("X", 0)],
    [
      "a linked window missing its pane report",
      report(
        ...["S", 0, "a", "W", 5, 0, 1, "P", 7, 1],
        ...["S", 1, "b", "W", 5, 3, 1],
      ),
    ],
    [
      "a linked window with conflicting active panes",
      report(
        ...["S", 0, "a", "W", 5, 0, 1, "P", 7, 1, "P", 8, 0],
        ...["S", 1, "b", "W", 5, 3, 1, "P", 7, 0, "P", 8, 1],
      ),
    ],
    ["a record short of fields", report("S", 0, "a", "W", 0, 0)],
    ["a window before any session", report("W", 0, 0, 1, "P", 0, 1)],
    [
      "a session with no current window",
      report("S", 0, "a", "W", 0, 0, 0, "P", 0, 1),
    ],
    [
      "a window with no active pane",
      report("S", 0, "a", "W", 0, 0, 1, "P", 0, 0),
    ],
    [
      "a session with two current windows",
      report("S", 0, "a", "W", 0, 0, 1, "P", 0, 1, "W", 1, 1, 1, "P", 1, 1),
    ],
    [
      "a window with two active panes",
      report("S", 0, "a", "W", 0, 0, 1, "P", 0, 1, "P", 1, 1),
    ],
    [
      "a pane in two windows",
      report(
        ...["S", 0, "a", "W", 0, 0, 1, "P", 0, 1],
        ...["W", 1, 1, 0, "P", 2, 1, "P", 0, 0],
      ),
    ],
    ["a value not ending in a tab", "S\t0\ta"],
    [
      "a session name with a backslash the escape never writes",
      report("S", 0, "a\\q", "W", 0, 0, 1, "P", 0, 1),
    ],
  ])("reads nothing from %s", (_, value) => {
    expect(readListing(value)).toBeUndefined();
  });
});

describe("the clients report", () => {
  const clients = (value: string) => CLIENTS.read(value)?.get(0);

  it("lists a client on a terminal with its focus and its view of its window", () => {
    const listed = clients(
      report(
        ...[41, "/dev/ttys3", "/dev/ttys3", "attached,focused,UTF-8"],
        ...[2, 7, 120, 40, 0, 5],
      ),
    );
    expect(listed?.get("terminal 41 /dev/ttys3")).toEqual({
      kind: "terminal",
      name: "/dev/ttys3",
      pid: 41,
      tty: "/dev/ttys3",
      flags: ["attached", "focused", "UTF-8"],
      sessionId: 2,
      focused: true,
      view: {
        window: { id: 7, offset: { offsetX: 0, offsetY: 5 } },
        width: 120,
        height: 40,
      },
    });
  });

  it("reads an empty offset, for a window that fits, as 0", () => {
    const listed = clients(
      report(41, "c", "t", "attached", 0, 0, 80, 24, "", ""),
    );
    expect(listed?.get("terminal 41 c")).toMatchObject({
      focused: false,
      view: { window: { id: 0, offset: { offsetX: 0, offsetY: 0 } } },
    });
  });

  it("lists a control client, whose height tmux leaves empty, with no tty", () => {
    const listed = clients(
      report(
        9,
        "client-9",
        "",
        "attached,control-mode,UTF-8",
        0,
        0,
        80,
        "",
        "",
        "",
      ),
    );
    expect(listed?.get("control 9 client-9")).toEqual({
      kind: "control",
      name: "client-9",
      pid: 9,
      tty: null,
      flags: ["attached", "control-mode", "UTF-8"],
      sessionId: 0,
    });
  });

  it("lists a client on a terminal tmux has not started, or has stopped, with no view", () => {
    const listed = clients(
      report(
        ...[41, "c", "t", "attached", 0, 0, 80, "", "", ""],
        ...[42, "d", "u", "attached", 0, 0, 80, 24, "", ""],
      ),
    );
    expect(listed?.get("terminal 41 c")).toMatchObject({
      kind: "terminal",
      view: null,
    });
    expect(listed?.get("terminal 42 d")).toMatchObject({
      view: { height: 24 },
    });
  });

  it("reads nothing when a client's view is unreadable", () => {
    expect(
      clients(report(41, "c", "t", "attached", 0, "", 80, 24, "", "")),
    ).toBeUndefined();
  });
});

describe("field groups", () => {
  it("read a value per id, the first record of an id winning", () => {
    const values = fieldSpec(TITLE).read(
      report(3, "vim", 4, "zsh", 3, "again"),
    );
    expect([...(values ?? [])]).toEqual([
      [3, "vim"],
      [4, "zsh"],
    ]);
  });

  it("read nothing when any record is unreadable", () => {
    expect(
      fieldSpec(CURSOR).read(report(0, 1, 2, 1, 1, "x", 0, 1)),
    ).toBeUndefined();
  });

  it("read a pane's process with tmux's stand-ins for none, and how it ended", () => {
    const read = (dead: number, pid: string, status: string, signal: string) =>
      fieldSpec(PROCESS)
        .read(report(0, dead, pid, status, signal))
        ?.get(0);
    expect(read(0, "42", "", "")).toEqual({
      status: { state: "running", pid: 42 },
      exit: null,
    });
    expect(read(1, "42", "3", "")).toEqual({
      status: { state: "dead" },
      exit: { kind: "status", status: 3 },
    });
    expect(read(1, "", "", "kill")).toEqual({
      status: { state: "dead" },
      exit: { kind: "signal", signal: "kill" },
    });
    expect(read(1, "42", "", "")).toEqual({
      status: { state: "dead" },
      exit: null,
    });
    // tmux before 3.8 writes 0 for a pane that never had a process, and 3.8
    // writes nothing.
    expect(read(0, "0", "", "")?.status).toEqual({ state: "empty" });
    expect(read(1, "0", "", "")?.status).toEqual({ state: "empty" });
    expect(read(0, "", "", "")?.status).toEqual({ state: "empty" });
  });

  it("read nothing from an exit that is neither a status nor a signal", () => {
    const process = fieldSpec(PROCESS);
    expect(process.read(report(0, 1, 42, "x", ""))).toBeUndefined();
    expect(process.read(report(0, 1, 42, "3", "kill"))).toBeUndefined();
  });

  it("read a pane's geometry with its id", () => {
    expect(
      fieldSpec(PANE_GEOMETRY)
        .read(report(5, 1, 2, 30, 10))
        ?.get(5),
    ).toEqual({
      paneId: 5,
      x: 1,
      y: 2,
      width: 30,
      height: 10,
    });
  });

  it("read the status option as a number of lines", () => {
    const read = (status: string, position: string) =>
      fieldSpec(STATUS_LINES)
        .read(report(0, status, position))
        ?.get(0);
    expect(read("on", "bottom")).toEqual({ lines: 1, top: false });
    expect(read("off", "top")).toEqual({ lines: 0, top: true });
    expect(read("3", "top")).toEqual({ lines: 3, top: true });
    expect(read("on", "middle")).toBeUndefined();
  });
});

describe("readRecords", () => {
  it("reads an empty report as no values", () => {
    expect(readRecords("pane", "", 1, (f) => f[0])?.size).toBe(0);
  });

  it("applies the resource ID range to resource records", () => {
    const value = report(0x100000000, "value");
    expect(readRecords("pane", value, 1, (f) => f[0])).toBeUndefined();
  });
});

describe("placement", () => {
  const view = {
    width: 80,
    height: 24,
    offsetX: 0,
    offsetY: 0,
    status: { lines: 1, top: false },
  };

  it("places a pane at its place in the window, below status lines at the top", () => {
    const pane = { paneId: 1, x: 41, y: 3, width: 39, height: 10 };
    expect(placement(view, pane)).toEqual({ row: 3, column: 41 });
    expect(
      placement({ ...view, status: { lines: 2, top: true } }, pane),
    ).toEqual({
      row: 5,
      column: 41,
    });
  });

  it("places a pane relative to the client's view of a larger window", () => {
    const pane = { paneId: 1, x: 100, y: 30, width: 20, height: 10 };
    expect(placement({ ...view, offsetX: 90, offsetY: 25 }, pane)).toEqual({
      row: 5,
      column: 10,
    });
  });

  it("counts a pane on screen while any of it is inside the view", () => {
    const larger = { ...view, offsetX: 90, offsetY: 0 };
    const at = (x: number, y: number, width: number, height: number) => ({
      paneId: 1,
      x,
      y,
      width,
      height,
    });
    expect(onScreen(larger, at(0, 0, 80, 23))).toBe(false);
    expect(onScreen(larger, at(81, 0, 20, 23))).toBe(true);
    expect(onScreen(view, at(0, 23, 80, 5))).toBe(false);
  });
});

describe("choose", () => {
  const activity = new Map([
    ["a", 100],
    ["b", 200],
    ["c", 200],
  ]);
  const read: string[] = [];
  const lastInput = (client: string) => {
    read.push(client);
    return activity.get(client);
  };
  // Each client looks at its own pane, named after it.
  const flagged = (...clients: string[]) =>
    clients.map((client) => ({
      client,
      looking: { pane: `${client}'s pane` },
    }));

  it("is none with no client flagged", () => {
    expect(choose([], lastInput)).toEqual({ kind: "none" });
  });

  it("is the one flagged client, at what it looks at, reading no activity", () => {
    read.length = 0;
    expect(choose(flagged("z"), lastInput)).toEqual({
      kind: "client",
      client: "z",
      pane: "z's pane",
    });
    expect(read).toEqual([]);
  });

  it("is the flagged client with the latest input", () => {
    expect(choose(flagged("a", "b"), lastInput)).toEqual({
      kind: "client",
      client: "b",
      pane: "b's pane",
    });
  });

  it("is ambiguous between flagged clients with input at the same time", () => {
    expect(choose(flagged("a", "b", "c"), lastInput)).toEqual({
      kind: "ambiguous",
      clients: ["b", "c"],
    });
  });

  it("is unknown while a flagged client's activity is unreported", () => {
    expect(choose(flagged("a", "z"), lastInput)).toBeUndefined();
  });

  it("is unknown while what the chosen client looks at is unreported", () => {
    const unreported = [
      { client: "a", looking: { pane: "a's pane" } },
      { client: "b", looking: undefined },
    ];
    expect(choose(unreported, lastInput)).toBeUndefined();
  });
});

describe("parseVariableName", () => {
  it("takes a format variable or user option name", () => {
    expect(parseVariableName("@my-option")).toBe("@my-option");
    expect(parseVariableName("pane_in_mode")).toBe("pane_in_mode");
  });

  it.each(["", "#{pane_id}", "a,b", "a:b", "@", "x}"])(
    "refuses %j, which is not a name",
    (name) => {
      expect(() => parseVariableName(name)).toThrow(RangeError);
    },
  );
});

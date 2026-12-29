import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  NullSink,
  scriptedTmux,
  world,
  type World,
} from "../../helpers/scripted-window.js";
import {
  ONE_PANE,
  layoutString,
  THREE_PANES,
  TWO_PANES,
  ZOOMED_0,
} from "../../helpers/layout.js";
import {
  TmuxCommandError,
  TransportClosedError,
  TransportSendError,
} from "../../../src/errors.js";
import {
  WindowEngine,
  type PaneSurfaces,
} from "../../../src/window-terminal/engine/window-engine.js";
import type {
  WindowTerminalError,
  WindowTerminalState,
} from "../../../src/window-terminal/engine/window-model.js";
import type { PaneId } from "../../../src/window-terminal/ids.js";
import { captureHostErrors } from "../_helpers/host-errors.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

interface Surfaces extends PaneSurfaces {
  readonly live: Map<PaneId, (bytes: Uint8Array) => void>;
  readonly created: PaneId[];
  readonly disposed: PaneId[];
}

// `failures`: why a pane's surface failed to open, as a renderer says so.
function surfaces(
  failures: (pane: PaneId) => readonly unknown[] = () => [],
): Surfaces {
  const live = new Map<PaneId, (bytes: Uint8Array) => void>();
  const created: PaneId[] = [];
  const disposed: PaneId[] = [];
  return {
    live,
    created,
    disposed,
    create(pane, keys) {
      created.push(pane);
      live.set(pane, keys);
      return {
        sink: new NullSink(),
        failures: failures(pane),
        dispose() {
          disposed.push(pane);
          live.delete(pane);
        },
      };
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
}

function useScriptedReplyTimers(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function mount(w: World = world(), ready = true, s: Surfaces = surfaces()) {
  const client = scriptedTmux(w);
  if (ready) client.setConnectionState({ status: "ready" });
  let t = 100;
  const engine = new WindowEngine({
    connection: client,
    windowId: "@1",
    history: 50,
    surfaces: s,
    now: () => t,
  });
  const states: WindowTerminalState[] = [];
  const errors: WindowTerminalError[] = [];
  engine.onState((st) => states.push(st));
  engine.onError((e) => errors.push(e));
  return {
    client,
    s,
    engine,
    states,
    errors,
    tick: (ms: number) => {
      t += ms;
    },
  };
}

function live(state: WindowTerminalState) {
  if (state.phase !== "live") throw new Error(`not live: ${state.phase}`);
  return state.window;
}

describe("WindowEngine — arrival", () => {
  it.each(["", "\r"])(
    "bootstraps a ready connection into a live view with membership suffix %j",
    async (suffix) => {
      const { client, s, engine } = mount(
        world({
          attached: [`@1${suffix}`],
          all: [`@1${suffix}`, `@2${suffix}`],
        }),
      );
      expect(engine.state).toEqual({ phase: "connecting" });
      await settle();
      const view = live(engine.state);
      expect(view.id).toBe("@1");
      expect(view.name).toBe("editor");
      expect(view.active).toBe("%1");
      expect(view.focus).toBe("%1");
      expect(view.panes.map((p) => [p.id, p.title, p.rect])).toEqual([
        ["%0", "left", { x: 0, y: 0, cols: 40, rows: 24 }],
        ["%1", "right", { x: 41, y: 0, cols: 39, rows: 24 }],
      ]);
      expect(s.created).toEqual(["%0", "%1"]);
      const captures = client
        .commands()
        .filter((c) => c.includes("capture-pane"));
      expect(captures).toEqual([
        expect.stringContaining("capture-pane -peqN -S -50 -t %0"),
        expect.stringContaining("capture-pane -peqN -S -50 -t %1"),
      ]);
      expect(client.subscriptionNamed("@1")).toMatch(/^wt-.*-flags-@1$/);
      expect(client.subscriptionNamed("%*")).toMatch(/^wt-.*-panes-@1$/);
      engine.dispose();
    },
  );

  it("waits in connecting for the connection, then bootstraps when it is ready", async () => {
    const { client, engine } = mount(world(), false);
    await settle();
    expect(engine.state.phase).toBe("connecting");
    expect(client.commands()).toEqual([]);
    client.setConnectionState({ status: "ready" });
    await settle();
    expect(engine.state.phase).toBe("live");
    engine.dispose();
  });

  it("onState calls back with the current state first and returns an unsubscribe", async () => {
    const { engine } = mount();
    await settle();
    const seen: string[] = [];
    const off = engine.onState((st) => seen.push(st.phase));
    expect(seen).toEqual(["live"]);
    off();
    engine.dispose();
  });

  it("replays the window events that arrive while it bootstraps", async () => {
    const { client, engine } = mount();
    client.injectLayoutChange(1, THREE_PANES, THREE_PANES, "*");
    await settle();
    expect(live(engine.state).panes.map((p) => p.id)).toEqual([
      "%0",
      "%1",
      "%2",
    ]);
    engine.dispose();
  });

  it("two engines use their own subscription names", async () => {
    const client = scriptedTmux(world());
    client.setConnectionState({ status: "ready" });
    const a = new WindowEngine({
      connection: client,
      windowId: "@1",
      history: 0,
      surfaces: surfaces(),
      now: () => 0,
    });
    await settle();
    const nameA = client.subscriptionNamed("@1");
    const b = new WindowEngine({
      connection: client,
      windowId: "@1",
      history: 0,
      surfaces: surfaces(),
      now: () => 0,
    });
    await settle();
    expect(client.subscriptionNamed("@1")).not.toBe(nameA);
    a.dispose();
    b.dispose();
  });

  it("a window outside the attached session is gone(window-unreachable), with nothing subscribed", async () => {
    const { client, engine, s } = mount(
      world({ attached: ["@2"], all: ["@1", "@2"] }),
    );
    await settle();
    expect(engine.state).toEqual({
      phase: "gone",
      reason: "window-unreachable",
    });
    expect(
      client.commands().some((c) => c.startsWith("refresh-client -B")),
    ).toBe(false);
    expect(s.created).toEqual([]);
  });

  it("a window that does not exist is gone(window-closed)", async () => {
    const { engine } = mount(world({ attached: ["@2"], all: ["@2"] }));
    await settle();
    expect(engine.state).toEqual({ phase: "gone", reason: "window-closed" });
  });

  it("reports a fulfilled membership refusal as a bootstrap failure", async () => {
    const { client, engine, errors } = mount(world(), false);
    const execute = client.execute.bind(client);
    const refusal = {
      commandNumber: 1,
      timestamp: 0,
      output: ["@1"],
      success: false,
    };
    client.execute = (command) =>
      command === "list-windows -F '#{window_id}'"
        ? Promise.resolve(refusal)
        : execute(command);
    client.setConnectionState({ status: "ready" });

    await settle();
    expect(engine.state).toMatchObject({
      phase: "gone",
      reason: "bootstrap-failed",
    });
    expect(errors).toEqual([
      expect.objectContaining({
        seam: "bootstrap",
        cause: expect.any(TmuxCommandError),
      }),
    ]);
    engine.dispose();
  });

  it("reports fulfilled subscription refusals while the connection stays ready", async () => {
    const { client, engine, errors } = mount(world(), false);
    const response = {
      commandNumber: 3,
      timestamp: 1,
      output: ["subscription refused"],
      success: false,
    };
    const refusal = new TransportSendError("subscription could not be sent");
    vi.spyOn(client, "subscribeRaw")
      .mockResolvedValueOnce(response)
      .mockRejectedValueOnce(refusal);
    client.setConnectionState({ status: "ready" });

    await settle();
    expect(engine.state.phase).toBe("live");
    expect(errors).toHaveLength(2);
    expect(errors).toContainEqual({
      windowId: "@1",
      seam: "subscribe",
      cause: expect.any(TmuxCommandError),
    });
    expect(errors).toContainEqual({
      windowId: "@1",
      seam: "subscribe",
      cause: refusal,
    });
    engine.dispose();
  });

  it("accepts local results for subscriptions and teardown", async () => {
    const { client, engine, errors } = mount(world(), false);
    const subscribe = vi.spyOn(client, "subscribeRaw").mockResolvedValue(null);
    const unsubscribe = vi.spyOn(client, "unsubscribe").mockResolvedValue(null);
    client.setConnectionState({ status: "ready" });

    await settle();
    expect(engine.state.phase).toBe("live");
    expect(errors).toEqual([]);
    const registrations = subscribe.mock.calls;
    expect(registrations.map(([, target]) => target)).toEqual(
      expect.arrayContaining(["@1", "%*"]),
    );
    const registeredNames = new Set(registrations.map(([name]) => name));
    engine.dispose();
    await settle();
    expect(unsubscribe.mock.calls.flat().sort()).toEqual(
      [...registeredNames].sort(),
    );
  });

  it("a bootstrap tmux refuses is gone(bootstrap-failed), not a wait, and then reaches onError(bootstrap)", async () => {
    const client = scriptedTmux(world());
    client.setExecuteFailure((cmd) =>
      cmd.startsWith("display-message -p -t '@1'")
        ? new TmuxCommandError({
            commandNumber: 1,
            timestamp: 0,
            output: ["can't find window"],
            success: false,
          })
        : null,
    );
    client.setConnectionState({ status: "ready" });
    const errors: [string, string, string][] = [];
    const engine = new WindowEngine({
      connection: client,
      windowId: "@1",
      history: 0,
      surfaces: surfaces(),
      now: () => 0,
    });
    engine.onError((e) =>
      errors.push([e.seam, e.windowId, engine.state.phase]),
    );
    await settle();
    expect(errors).toEqual([["bootstrap", "@1", "gone"]]);
    expect(engine.state).toEqual({
      phase: "gone",
      reason: "bootstrap-failed",
      detail: "can't find window",
    });
    engine.dispose();
  });

  it("an immediate replay that fails still returns its own cancellation", async () => {
    useScriptedReplyTimers();
    const { client, engine } = mount(world(), false);
    const fault = new Error("state observer failed");
    const seen: WindowTerminalState[] = [];
    expect(
      captureHostErrors(() => {
        const off = engine.onState((state) => {
          seen.push(state);
          throw fault;
        });
        off();
      }),
    ).toEqual([fault]);
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(seen.map((state) => state.phase)).toEqual(["connecting"]);
    expect(engine.state.phase).toBe("live");
    engine.dispose();
    await vi.runAllTimersAsync();
  });

  it("disposed before any reply, it issues nothing more", async () => {
    const { client, engine, s } = mount();
    engine.dispose();
    await settle();
    expect(client.commands()).toEqual([
      "list-windows -F '#{window_id}'",
      "list-windows -a -F '#{window_id}'",
    ]);
    expect(s.created).toEqual([]);
  });
});

describe("WindowEngine — following the window", () => {
  it("a split adds a pane with its own stream; a close removes it", async () => {
    const { client, engine, s } = mount();
    await settle();
    client.injectLayoutChange(1, THREE_PANES, THREE_PANES, "*");
    expect(live(engine.state).panes.map((p) => p.id)).toEqual([
      "%0",
      "%1",
      "%2",
    ]);
    expect(s.created).toEqual(["%0", "%1", "%2"]);
    await settle();
    expect(client.commands()).toContainEqual(
      expect.stringContaining("capture-pane -peqN -S -50 -t %2"),
    );

    client.injectLayoutChange(1, ONE_PANE, ONE_PANE, "*");
    expect(live(engine.state).panes.map((p) => p.id)).toEqual(["%0"]);
    expect(s.disposed).toEqual(["%1", "%2"]);
    engine.dispose();
  });

  it("a removed surface that fails to dispose leaves the other removals and layout intact", async () => {
    useScriptedReplyTimers();
    const all = surfaces();
    const fault = new Error("renderer did not close pane %1");
    const throwing: Surfaces = {
      ...all,
      create(pane, keys) {
        const surface = all.create(pane, keys);
        return {
          ...surface,
          dispose() {
            surface.dispose();
            if (pane === "%1") throw fault;
          },
        };
      },
    };
    const w = world({ layout: THREE_PANES, visible: THREE_PANES });
    const { client, engine, errors } = mount(w, true, throwing);
    await vi.runAllTimersAsync();

    const viewsAtError: PaneId[][] = [];
    engine.onError(() =>
      viewsAtError.push(live(engine.state).panes.map((p) => p.id)),
    );
    w.layout = w.visible = ONE_PANE;
    client.injectLayoutChange(1, w.layout, w.visible, "*");

    expect(viewsAtError).toEqual([["%0"]]);
    expect(all.disposed).toEqual(["%1", "%2"]);
    expect(errors).toEqual([
      { windowId: "@1", seam: "render", paneId: "%1", cause: fault },
    ]);
    expect(client.held().sinks).toBe(1);
    engine.dispose();
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual(RELEASED);
  });

  it("reports a removal fault once when the surface ends the engine during cleanup", async () => {
    useScriptedReplyTimers();
    const all = surfaces();
    const fault = new Error("renderer failed after ending the window");
    const throwing: Surfaces = {
      ...all,
      create(pane, keys) {
        const surface = all.create(pane, keys);
        return {
          ...surface,
          dispose() {
            surface.dispose();
            if (pane === "%1") {
              engine.dispose();
              throw fault;
            }
          },
        };
      },
    };
    const w = world({ layout: THREE_PANES, visible: THREE_PANES });
    const { client, engine, errors } = mount(w, true, throwing);
    await vi.runAllTimersAsync();
    expect(all.created).toEqual(["%0", "%1", "%2"]);

    w.layout = w.visible = ONE_PANE;
    const hostErrors = captureHostErrors(() => {
      client.injectLayoutChange(1, w.layout, w.visible, "*");
    });

    expect(hostErrors).toHaveLength(1);
    expect(hostErrors[0]).toBe(fault);
    expect(errors).toEqual([]);
    expect([...all.disposed].sort()).toEqual(all.created);
    expect(all.live.size).toBe(0);
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual(RELEASED);
  });

  it("zoom hides without removing; unzoom shows them again", async () => {
    const { client, engine, s } = mount();
    await settle();
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    const zoomed = live(engine.state);
    expect(zoomed.zoomed).toBe("%0");
    expect(zoomed.focus).toBe("%0");
    expect(s.disposed).toEqual([]);
    client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "*");
    expect(live(engine.state).zoomed).toBeNull();
    engine.dispose();
  });

  it("a pane whose cell the layout resizes is taken again; a pane it leaves alone is not", async () => {
    const { client, engine } = mount();
    await settle();
    const captures = (pane: string): number =>
      client
        .commands()
        .filter((c) => c.includes("capture-pane") && c.includes(`-t ${pane}`))
        .length;
    expect([captures("%0"), captures("%1")]).toEqual([1, 1]);

    // Zoomed, %0 is the whole window; hidden, %1 keeps its cell.
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    await settle();
    expect([captures("%0"), captures("%1")]).toEqual([2, 1]);

    client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "*");
    await settle();
    expect([captures("%0"), captures("%1")]).toEqual([3, 1]);
    engine.dispose();
  });

  it("a layout that resizes one pane and adds another reaches the host whole; a host that disposes on it leaves no pane behind", async () => {
    // %0 narrows to 20 columns and %2 opens beside it.
    const narrowed = layoutString(
      "80x24,0,0{20x24,0,0,0,19x24,21,0,2,39x24,41,0,1}",
    );
    const { client, engine, s, states } = mount();
    await settle();
    const before = states.length;
    engine.onState((st) => {
      if (st.phase === "live" && st.window.panes.length === 3) engine.dispose();
    });
    client.injectLayoutChange(1, narrowed, narrowed, "*");
    await settle();

    expect(live(states[before]).panes.map((p) => p.resyncing)).toEqual([
      false,
      true,
      false,
    ]);
    expect([...s.disposed].sort()).toEqual([...s.created].sort());
  });

  it("ignores another window's events", async () => {
    const { client, engine } = mount();
    await settle();
    client.injectLayoutChange(2, ONE_PANE, ONE_PANE, "*");
    client.injectNotification({
      type: "window-renamed",
      windowId: 2,
      name: "x",
    });
    expect(live(engine.state).panes).toHaveLength(2);
    expect(live(engine.state).name).toBe("editor");
    engine.dispose();
  });

  it("follows the active pane, the name (UTF-8), the flags and pane titles", async () => {
    const { client, engine } = mount();
    await settle();
    client.injectNotification({
      type: "window-pane-changed",
      windowId: 1,
      paneId: 0,
    });
    client.injectNotification({
      type: "window-renamed",
      windowId: 1,
      name: "cafÃ©",
    });
    client.injectSubscriptionChanged(
      client.subscriptionNamed("@1"),
      null,
      "101",
      {
        windowId: 1,
      },
    );
    client.injectSubscriptionChanged(
      client.subscriptionNamed("%*"),
      1,
      "build\tmake\t",
      {
        windowId: 1,
      },
    );
    client.injectSubscriptionChanged(
      client.subscriptionNamed("%*"),
      9,
      "other\tzsh\t",
      {
        windowId: 2,
      },
    );
    const view = live(engine.state);
    expect(view.active).toBe("%0");
    expect(view.name).toBe("café");
    expect(view.flags).toEqual({ bell: true, activity: false, silence: true });
    expect(view.panes[1]).toMatchObject({ title: "build", command: "make" });
    engine.dispose();
  });

  it("a malformed layout reaches onError(layout) and leaves the view", async () => {
    const { client, engine, errors } = mount();
    await settle();
    client.injectLayoutChange(1, "0000,80x24", "0000,80x24", "*");
    expect(errors.map((e) => e.seam)).toEqual(["layout"]);
    expect(live(engine.state).panes).toHaveLength(2);
    engine.dispose();
  });

  it("reports pane metadata without an ID and leaves every pane unchanged", async () => {
    const { client, engine, errors } = mount();
    await settle();
    const previous = live(engine.state);
    client.injectSubscriptionChanged(
      client.subscriptionNamed("%*"),
      null,
      "unassigned title\tshell\t",
      { windowId: 1 },
    );
    expect(live(engine.state)).toBe(previous);
    expect(errors.map((error) => error.seam)).toEqual(["subscribe"]);
    engine.dispose();
  });

  it("a window-close re-reads membership: a closed window is gone, every pane disposed, subscriptions ended", async () => {
    const w = world();
    const { client, engine, s } = mount(w);
    await settle();
    const names = [
      client.subscriptionNamed("@1"),
      client.subscriptionNamed("%*"),
    ];
    w.attached = [];
    w.all = ["@2"];
    client.injectNotification({ type: "window-close", windowId: 1 });
    await settle();
    expect(engine.state).toEqual({ phase: "gone", reason: "window-closed" });
    expect(s.disposed).toEqual(["%0", "%1"]);
    for (const n of names) {
      expect(client.commands()).toContain(`refresh-client -B '${n}'`);
    }
  });

  it("a window unlinked from this session is gone(window-unreachable)", async () => {
    const w = world();
    const { client, engine } = mount(w);
    await settle();
    w.attached = [];
    client.injectNotification({ type: "unlinked-window-close", windowId: 1 });
    await settle();
    expect(engine.state).toEqual({
      phase: "gone",
      reason: "window-unreachable",
    });
  });

  it("switching the attached session re-reads membership", async () => {
    const w = world();
    const { client, engine } = mount(w);
    await settle();
    w.attached = ["@2"];
    client.injectNotification({
      type: "session-changed",
      sessionId: 2,
      name: "other",
    });
    await settle();
    expect(engine.state).toEqual({
      phase: "gone",
      reason: "window-unreachable",
    });
  });
});

describe("WindowEngine — keys and focus", () => {
  it("keys typed into a pane's surface go to that pane only, and nothing selects a pane", async () => {
    const { client, engine, s } = mount();
    await settle();
    s.live.get("%0")?.(enc("ls\r"));
    await settle();
    const sends = client.commands().filter((c) => c.startsWith("send-keys"));
    expect(sends).toEqual(["send-keys -H -t '%0' 6c 73 0d"]);
    expect(client.commands().some((c) => /select-pane/.test(c))).toBe(false);
    expect(live(engine.state).active).toBe("%1");
    engine.dispose();
  });

  it("reports tmux and transport refusals on a live connection but not a lost connection", async () => {
    const { client, engine, s, errors } = mount();
    await settle();
    client.setExecuteFailure((cmd) =>
      cmd.startsWith("send-keys -H -t '%0'")
        ? new TmuxCommandError({
            commandNumber: 1,
            timestamp: 0,
            output: ["no pane"],
            success: false,
          })
        : cmd.startsWith("send-keys -H -t '%1'")
          ? new TransportClosedError("gone")
          : null,
    );
    s.live.get("%0")?.(enc("a"));
    s.live.get("%1")?.(enc("b"));
    const refusal = new TransportSendError("unavailable");
    client.setExecuteFailure(() => refusal);
    s.live.get("%1")?.(enc("c"));
    client.setExecuteFailure(() => null);
    await settle();
    expect(errors.map((e) => [e.seam, e.paneId])).toEqual([
      ["send-keys", "%0"],
      ["send-keys", "%1"],
    ]);
    expect(errors[1].cause).toBe(refusal);
    engine.dispose();
  });

  it("reports a refused key reply from an adapter returning the command result", async () => {
    const { client, engine, s, errors } = mount();
    await settle();
    vi.spyOn(client, "execute").mockResolvedValueOnce({
      commandNumber: 10,
      timestamp: 1,
      success: false,
      output: ["no pane"],
    });
    s.live.get("%0")!(enc("a"));
    await settle();
    expect(errors).toEqual([
      {
        windowId: "@1",
        paneId: "%0",
        seam: "send-keys",
        cause: expect.any(TmuxCommandError),
      },
    ]);
    engine.dispose();
  });

  it("retires the old picture if a still-connected membership check is refused", async () => {
    const { client, engine, s, errors } = mount();
    await settle();
    const keys = s.live.get("%0")!;
    const refusal = new TransportSendError("membership unavailable");
    client.setExecuteFailure((cmd) =>
      cmd.startsWith("list-windows") ? refusal : null,
    );
    client.injectNotification({ type: "window-close", windowId: 1 });
    await settle();
    keys(enc("yes"));
    expect(client.commands().filter((c) => c.startsWith("send-keys"))).toEqual(
      [],
    );
    expect(engine.state).toMatchObject({
      phase: "gone",
      reason: "bootstrap-failed",
    });
    expect(errors).toContainEqual(
      expect.objectContaining({ seam: "bootstrap", cause: refusal }),
    );
    engine.dispose();
  });

  it("withholds keys for a failed or interrupted picture without disabling the other pane", async () => {
    vi.useFakeTimers();
    try {
      const { client, engine, s, errors } = mount();
      client.setExecuteFailure((cmd) =>
        cmd.includes("capture-pane") && cmd.includes("-t %1")
          ? new Error("capture refused")
          : null,
      );
      await vi.runAllTimersAsync();
      s.live.get("%1")!(enc("blind"));
      client.setExecuteFailure(() => null);
      client.injectNotification({ type: "pause", paneId: 1 });
      s.live.get("%1")!(enc("paused"));
      s.live.get("%0")!(enc("a"));
      client.injectNotification({ type: "continue", paneId: 1 });
      s.live.get("%1")!(enc("seeding"));
      await vi.runAllTimersAsync();
      s.live.get("%1")!(enc("b"));
      expect(
        client.commands().filter((c) => c.startsWith("send-keys")),
      ).toEqual(["send-keys -H -t '%0' 61", "send-keys -H -t '%1' 62"]);
      expect(errors.map((e) => [e.seam, e.paneId])).toEqual([
        ["seed", "%1"],
        ["send-keys", "%1"],
        ["send-keys", "%1"],
        ["send-keys", "%1"],
      ]);
      engine.dispose();
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a new surface with the same pane id never takes the old surface's keystrokes", async () => {
    vi.useFakeTimers();
    try {
      const { client, engine, s, errors } = mount();
      await vi.runAllTimersAsync();
      const stale = s.live.get("%1")!;
      client.injectLayoutChange(1, ONE_PANE, ONE_PANE, "*");
      client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "*");
      await vi.runAllTimersAsync();
      stale(enc("yes\r"));
      s.live.get("%1")!(enc("no\r"));
      expect(
        client.commands().filter((c) => c.startsWith("send-keys")),
      ).toEqual(["send-keys -H -t '%1' 6e 6f 0d"]);
      expect(errors.map((e) => e.seam)).toEqual(["send-keys"]);
      engine.dispose();
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it("focus() pins this browser's focus; tmux's active pane moving does not move it", async () => {
    const { client, engine } = mount();
    await settle();
    engine.focus("%0");
    expect(live(engine.state).focus).toBe("%0");
    client.injectNotification({
      type: "window-pane-changed",
      windowId: 1,
      paneId: 1,
    });
    expect(live(engine.state).focus).toBe("%0");
    expect(() => engine.focus("%9")).toThrow(RangeError);
    engine.dispose();
  });

  it("a state observer can reverse focus twice before a peer sees even the first change", async () => {
    useScriptedReplyTimers();
    const { engine } = mount();
    await vi.runAllTimersAsync();
    const observerFault = new Error("state observer failed");
    let reentered = false;
    engine.onState((state) => {
      if (live(state).focus !== "%0" || reentered) return;
      reentered = true;
      engine.focus("%1");
      engine.focus("%0");
      throw observerFault;
    });
    const seen: [PaneId, boolean][] = [];
    engine.onState((state) =>
      seen.push([live(state).focus, engine.state === state]),
    );

    expect(captureHostErrors(() => engine.focus("%0"))).toEqual([
      observerFault,
    ]);
    expect(seen).toEqual([
      ["%1", true],
      ["%0", true],
      ["%1", true],
      ["%0", true],
    ]);
    engine.dispose();
    await vi.runAllTimersAsync();
  });
});

describe("WindowEngine — the connection", () => {
  it("reconnecting is stale with the last picture; ready again re-bootstraps to live, keeping the panes", async () => {
    const { client, engine, s, tick } = mount();
    await settle();
    const before = live(engine.state);
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    expect(engine.state).toEqual({
      phase: "stale",
      window: before,
      since: 100,
      reason: "reconnecting (attempt 1)",
    });
    tick(50);
    client.setConnectionState({ status: "connecting" });
    expect(engine.state).toMatchObject({ phase: "stale", since: 100 });
    const bootstraps = () =>
      client
        .commands()
        .filter((c) => c.startsWith("display-message -p -t '@1'")).length;
    expect(bootstraps()).toBe(1);
    client.setConnectionState({ status: "ready" });
    await settle();
    expect(engine.state.phase).toBe("live");
    expect(bootstraps()).toBe(2);
    expect(s.created).toEqual(["%0", "%1"]);
    expect(s.disposed).toEqual([]);
    engine.dispose();
  });

  it("a zoom undone while the engine re-bootstraps takes the zoomed pane again", async () => {
    const { client, engine } = mount();
    await settle();
    const captures = (pane: string): number =>
      client
        .commands()
        .filter((c) => c.includes("capture-pane") && c.includes(`-t ${pane}`))
        .length;
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    // Queued behind the bootstrap: a reconnect's capture may predate them.
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "*");
    const before = captures("%0") - captures("%1");
    await settle();
    expect(engine.state.phase).toBe("live");
    expect(captures("%0") - captures("%1")).toBe(before + 1);
    engine.dispose();
  });

  it("a panes's flood shows as resyncing until it is reseeded", async () => {
    const { client, engine } = mount();
    await settle();
    client.injectNotification({ type: "pause", paneId: 1 });
    expect(live(engine.state).panes.map((p) => p.resyncing)).toEqual([
      false,
      true,
    ]);
    client.injectNotification({ type: "continue", paneId: 1 });
    await settle();
    expect(live(engine.state).panes.map((p) => p.resyncing)).toEqual([
      false,
      false,
    ]);
    engine.dispose();
  });

  it("closed is gone(connection-closed) and tears down every pane", async () => {
    const { client, engine, s } = mount();
    await settle();
    client.setConnectionState({ status: "closed", reason: "exit" });
    expect(engine.state).toEqual({
      phase: "gone",
      reason: "connection-closed",
      detail: "exit",
    });
    expect(s.disposed).toEqual(["%0", "%1"]);
  });

  it("dispose ends every pane and the window subscriptions", async () => {
    const { client, engine, s } = mount();
    await settle();
    const names = [
      client.subscriptionNamed("@1"),
      client.subscriptionNamed("%*"),
    ];
    engine.dispose();
    expect(s.disposed).toEqual(["%0", "%1"]);
    for (const n of names) {
      expect(client.commands()).toContain(`refresh-client -B '${n}'`);
    }
    await settle();
  });
});

const RELEASED = { listeners: [], sinks: 0, subscriptions: [] };

describe("WindowEngine — disposed by a listener it calls", () => {
  it("a listener disposing the engine retires peers and queued publications immediately", async () => {
    useScriptedReplyTimers();
    const { client, engine } = mount();
    await vi.runAllTimersAsync();
    engine.onState((state) => {
      if (live(state).focus !== "%0") return;
      engine.focus("%1");
      engine.dispose();
    });
    const seen: PaneId[] = [];
    engine.onState((state) => seen.push(live(state).focus));
    engine.focus("%0");
    expect(seen).toEqual(["%1"]);
    expect(live(engine.state).focus).toBe("%0");
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual(RELEASED);
  });

  it("on a layout error while live, it reports it, opens no pane and leaves nothing on the connection", async () => {
    const { client, engine, errors, s } = mount();
    await settle();
    engine.onError(() => engine.dispose());
    client.injectLayoutChange(1, "0000,80x24", "0000,80x24", "*");
    await settle();
    expect(errors.map((e) => e.seam)).toEqual(["layout"]);
    expect(s.created).toEqual(["%0", "%1"]);
    expect(s.disposed).toEqual(["%0", "%1"]);
    expect(client.held()).toEqual(RELEASED);
  });

  it("on a layout error replayed over the arrival snapshot, it leaves nothing on the connection", async () => {
    const { client, engine, errors, s } = mount();
    engine.onError(() => engine.dispose());
    client.injectLayoutChange(1, "0000,80x24", "0000,80x24", "*");
    await settle();
    expect(errors.map((e) => e.seam)).toEqual(["layout"]);
    expect(s.disposed).toEqual(s.created);
    expect(client.held()).toEqual(RELEASED);
  });

  it("on a pane that failed to open, it reports it with the pane and leaves nothing on the connection", async () => {
    const refused = new Error("addon threw");
    const { client, engine, errors, s } = mount(
      world(),
      true,
      surfaces((pane) => (pane === "%0" ? [refused] : [])),
    );
    engine.onError(() => engine.dispose());
    await settle();
    expect(errors).toEqual([
      { windowId: "@1", seam: "render", paneId: "%0", cause: refused },
    ]);
    expect(s.disposed).toEqual(["%0", "%1"]);
    expect(client.held()).toEqual(RELEASED);
  });

  it("on gone, it ends each window subscription once", async () => {
    const w = world();
    const { client, engine } = mount(w);
    await settle();
    const names = [
      client.subscriptionNamed("@1"),
      client.subscriptionNamed("%*"),
    ];
    engine.onState((st) => {
      if (st.phase === "gone") engine.dispose();
    });
    w.attached = [];
    w.all = ["@2"];
    client.injectNotification({ type: "window-close", windowId: 1 });
    await settle();
    expect(engine.state.phase).toBe("gone");
    for (const n of names) {
      expect(
        client.commands().filter((c) => c === `refresh-client -B '${n}'`),
      ).toHaveLength(1);
    }
    expect(client.held()).toEqual(RELEASED);
  });
});

describe("WindowEngine — the host hears a unit of work once it is done", () => {
  it("a focus change from an error observer follows its report, state, and immediate replays", async () => {
    useScriptedReplyTimers();
    const { client, engine } = mount();
    await vi.runAllTimersAsync();
    const seen: [string, PaneId, boolean?][] = [];
    engine.onError(() => {
      const current = engine.state;
      engine.focus("%0");
      seen.push([
        "first report after requesting focus",
        live(engine.state).focus,
        engine.state === current,
      ]);
      engine.onState((state) =>
        seen.push(["late state", live(state).focus, engine.state === state]),
      );
    });
    engine.onError(() => seen.push(["peer report", live(engine.state).focus]));
    engine.onState((state) =>
      seen.push(["state", live(state).focus, engine.state === state]),
    );
    seen.length = 0;
    client.injectLayoutChange(1, "0000,80x24", "0000,80x24", "*");
    expect(seen).toEqual([
      ["first report after requesting focus", "%1", true],
      ["late state", "%1", true],
      ["peer report", "%1"],
      ["state", "%1", true],
      ["state", "%0", true],
      ["late state", "%0", true],
    ]);
    engine.dispose();
    await vi.runAllTimersAsync();
  });

  it("a renderer that throws opening a pane leaves nothing on the connection", async () => {
    const opens = surfaces();
    const throwing: Surfaces = {
      ...opens,
      create(pane, keys) {
        if (pane === "%1") throw new Error("renderer broke");
        return opens.create(pane, keys);
      },
    };
    const { client, errors, s } = mount(world(), true, throwing);
    await settle();
    expect(errors.map((e) => e.seam)).toEqual(["bootstrap"]);
    expect(s.disposed).toEqual(s.created);
    expect(client.held()).toEqual(RELEASED);
  });
});

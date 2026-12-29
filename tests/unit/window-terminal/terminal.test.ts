// The window terminal composed: engine, renderer and size declarer over a
// scripted tmux window (@1, panes %0 and %1, %1 active), with xterm.js mocked
// and the page's effects (frames, the box, cell sizes) driven by the test.
// Asserts what the consumer and the person at the browser see: the DOM the
// panes land in, the size claim tmux receives, where keys go, and what
// dispose leaves behind.

// @vitest-environment happy-dom

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { deferred } from "../../helpers/deferred.js";
import {
  layoutString,
  ZOOMED_0,
  TWO_PANES,
  THREE_PANES,
} from "../../helpers/layout.js";
import { scriptedTmux, world } from "../../helpers/scripted-window.js";
import { captureHostErrors } from "../_helpers/host-errors.js";

// One mock Terminal per pane. `open` puts xterm's helper textarea in the pane,
// and `focus` focuses it, so DOM focus moves as it does with the real xterm.
interface MockTerminal {
  type(text: string): void;
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  element: HTMLElement | undefined;
  focus: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  loadAddon: ReturnType<typeof vi.fn>;
  options: Record<string, unknown>;
}
const terminals: MockTerminal[] = [];
// Every Terminal constructed: the panes' and the options checker's.
const constructed = { count: 0 };

vi.mock("@xterm/xterm", () => {
  class TerminalMock {
    element: HTMLElement | undefined;
    options: Record<string, unknown>;
    private textarea: HTMLTextAreaElement | null = null;
    focus = vi.fn(() => this.textarea?.focus());
    dispose = vi.fn(() => this.element?.remove());
    write = vi.fn((_bytes: Uint8Array, done?: () => void) => done?.());
    resize = vi.fn();
    clear = vi.fn();
    scrollToBottom = vi.fn();
    private readonly listeners = new Set<(text: string) => void>();
    onData(listener: (text: string) => void) {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    }
    type(text: string) {
      for (const listener of this.listeners) listener(text);
    }
    onBinary = vi.fn(() => ({ dispose: vi.fn() }));
    loadAddon = vi.fn((addon: { activate(t: unknown): void }) =>
      addon.activate(this),
    );
    unicode = { register: vi.fn(), activeVersion: "6" };
    // As xterm does: every option has a value, its default where not given,
    // and the setter refuses a cursor style it does not know.
    constructor(opts: Record<string, unknown>) {
      constructed.count += 1;
      this.options = new Proxy(
        {
          lineHeight: 1,
          letterSpacing: 0,
          cursorStyle: "block",
          cursorWidth: 1,
          theme: {},
          linkHandler: null,
          allowProposedApi: false,
          ...opts,
        },
        {
          set(o, key, value) {
            if (
              key === "cursorStyle" &&
              !["block", "underline", "bar"].includes(value as string)
            ) {
              throw new Error(`"${String(value)}" is not a valid value`);
            }
            return Reflect.set(o, key, value);
          },
        },
      );
    }
    // A pane's terminal opens; the terminal's options checker never does.
    open(container: HTMLElement) {
      terminals.push(this as unknown as MockTerminal);
      const el = container.ownerDocument.createElement("div");
      el.className = "xterm";
      const textarea = container.ownerDocument.createElement("textarea");
      textarea.className = "xterm-helper-textarea";
      el.appendChild(textarea);
      const screen = container.ownerDocument.createElement("div");
      screen.className = "xterm-screen";
      el.appendChild(screen);
      container.appendChild(el);
      this.element = el;
      this.textarea = textarea;
    }
  }
  return { Terminal: TerminalMock };
});

import {
  createWindowTerminal,
  type WindowTerminalOptions,
  type WindowTerminalPorts,
} from "../../../src/window-terminal/terminal.js";
import { TmuxCommandError } from "../../../src/errors.js";
import type { Sizing } from "../../../src/window-terminal/options.js";
import type { WindowTerminalError } from "../../../src/window-terminal/engine/window-model.js";

// ResizeObserver the test fires: the box the terminal is given.
let observed: ((width: number, height: number) => void) | null = null;
class FakeResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) {}
  observe() {
    observed = (width, height) =>
      this.cb(
        [{ contentRect: { width, height } } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
  }
  disconnect() {
    observed = null;
  }
  unobserve() {}
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
}

function fakeReplies(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function mount(
  sizing?: Sizing,
  cellAt: ReturnType<WindowTerminalPorts["measure"]>["cellAt"] = () =>
    (px) => ({
      width: px / 2,
      height: px,
    }),
  given: Pick<WindowTerminalOptions, "xterm" | "addons"> = {},
) {
  const client = scriptedTmux(world());
  client.setConnectionState({ status: "ready" });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const frames: (() => void)[] = [];
  const metrics = new Set<() => void>();
  const measureDispose = vi.fn();
  const ports: WindowTerminalPorts = {
    // A cell is 0.5em by 1em: at 16px, 8 x 16.
    measure: () => ({
      cellAt,
      onChange(cb) {
        metrics.add(cb);
        return () => metrics.delete(cb);
      },
      dispose: measureDispose,
    }),
    frame(cb) {
      frames.push(cb);
      return () => frames.splice(frames.indexOf(cb), 1);
    },
    now: () => 1000,
  };
  const terminal = createWindowTerminal(
    host,
    { connection: client, window: 1, history: 10, sizing, ...given },
    ports,
  );
  const errors: WindowTerminalError[] = [];
  terminal.onError((e) => errors.push(e));
  const flush = (): void => {
    for (const cb of frames.splice(0)) cb();
  };
  const sizeCommands = () =>
    client.commands().filter((c) => c.startsWith("refresh-client -C"));
  const pane = (id: string) =>
    host.querySelector<HTMLElement>(`[data-pane-id="${id}"]`);
  return {
    client,
    host,
    terminal,
    errors,
    frames,
    flush,
    sizeCommands,
    pane,
    metrics,
    measureDispose,
  };
}

async function live(...args: Parameters<typeof mount>) {
  const m = mount(...args);
  const drainReplies = vi.isFakeTimers()
    ? () => vi.runAllTimersAsync()
    : settle;
  await drainReplies();
  observed?.(800, 480);
  m.flush();
  await drainReplies();
  return m;
}

beforeEach(() => {
  terminals.length = 0;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("window terminal — what is drawn", () => {
  // Pane positions are `calc(n * var(--wt-cell-w))`, which happy-dom drops;
  // they are checked in a browser against the demo.
  it("each pane is an element in layout order, with tmux's active pane marked", async () => {
    const { host, pane, terminal } = await live();
    expect(terminal.state.phase).toBe("live");
    const panes = [...host.querySelectorAll<HTMLElement>(".wt-pane")];
    expect(panes.map((p) => p.dataset.paneId)).toEqual(["%0", "%1"]);
    expect(pane("%0")?.dataset.active).toBe("false");
    expect(pane("%1")?.dataset.active).toBe("true");
    expect(pane("%1")?.dataset.focused).toBe("true");
    expect(pane("%0")?.querySelector(".xterm")).not.toBeNull();
  });

  it("the grid is tmux's cols x rows at the solved cell", async () => {
    const { host } = await live({ window: "tmux", font: 16, fit: "none" });
    const grid = host.querySelector<HTMLElement>(".wt-grid");
    expect(grid?.style.getPropertyValue("--wt-cell-w")).toBe("8px");
    expect(grid?.style.getPropertyValue("--wt-cell-h")).toBe("16px");
    expect(grid?.style.getPropertyValue("--wt-cols")).toBe("80");
    expect(grid?.style.getPropertyValue("--wt-rows")).toBe("24");
    expect(terminals.every((t) => t.options.fontSize === 16)).toBe(true);
  });

  describe("panes drawn by a renderer addon are laid out in the cell that renderer draws", () => {
    // A canvas renderer's cell is narrower here: 7 wide where the DOM's is 8.
    const cellAt: ReturnType<WindowTerminalPorts["measure"]>["cellAt"] =
      (_, renderer) => (px) => ({
        width: renderer === "canvas" ? 7 : px / 2,
        height: px,
      });
    // An addon that draws on a canvas in xterm's screen, as WebGL draws its
    // links on `xterm-link-layer` and the image addon its images on
    // `xterm-image-layer`. Disposing it takes the canvas away.
    const layer = (name: string) => {
      const canvas = document.createElement("canvas");
      canvas.className = `xterm-${name}-layer`;
      return {
        activate(t: { element: HTMLElement | undefined }) {
          // Addons load after open: the terminal has its screen.
          (t.element as HTMLElement)
            .querySelector(".xterm-screen")
            ?.appendChild(canvas);
        },
        dispose: () => canvas.remove(),
      };
    };
    const webgl = () => [layer("link")];
    const cellWidth = (m: ReturnType<typeof mount>): string | undefined =>
      m.host
        .querySelector<HTMLElement>(".wt-grid")
        ?.style.getPropertyValue("--wt-cell-w");
    const laidOut = (addons: WindowTerminalOptions["addons"]) =>
      live({ window: "tmux", font: 16, fit: "none" }, cellAt, { addons });
    const widthUnder = async (
      addons: WindowTerminalOptions["addons"],
    ): Promise<string | undefined> => {
      const m = await laidOut(addons);
      const w = cellWidth(m);
      m.terminal.dispose();
      return w;
    };

    it("every pane drawn by WebGL: the canvas renderer's cell", async () => {
      expect(await widthUnder(webgl)).toBe("7px");
    });

    it("no renderer addon: the DOM renderer's cell", async () => {
      expect(await widthUnder(undefined)).toBe("8px");
    });

    it("an addon that only adds a layer is not a renderer", async () => {
      expect(await widthUnder(() => [layer("image")])).toBe("8px");
    });

    it("one pane on the DOM renderer among WebGL panes: the DOM renderer's cell, so no pane loses columns", async () => {
      let opened = 0;
      expect(await widthUnder(() => (opened++ === 0 ? webgl() : []))).toBe(
        "8px",
      );
    });

    it("a pane that failed to open draws no cell and has no say", async () => {
      let opened = 0;
      const broken = {
        activate() {
          throw new Error("no WebGL2 here");
        },
        dispose: () => undefined,
      };
      expect(
        await widthUnder(() => (opened++ === 0 ? webgl() : [broken])),
      ).toBe("7px");
    });

    it("WebGL dropped (a lost context) lays the window out again in the DOM renderer's cell", async () => {
      const loaded: { dispose(): void }[] = [];
      const m = await laidOut(() => {
        const addons = webgl();
        loaded.push(...addons);
        return addons;
      });
      expect(cellWidth(m)).toBe("7px");
      for (const addon of loaded) addon.dispose();
      await settle();
      m.flush();
      expect(cellWidth(m)).toBe("8px");
      m.terminal.dispose();
    });
  });

  it("a zoom hides the other panes without closing them", async () => {
    const { client, pane, flush } = await live();
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    await settle();
    flush();
    expect(pane("%0")?.hidden).toBe(false);
    expect(pane("%1")?.hidden).toBe(true);
    expect(terminals.some((t) => t.dispose.mock.calls.length > 0)).toBe(false);
  });

  it("a font size change through update re-solves and re-fonts every pane", async () => {
    const { terminal, flush } = await live({
      window: "tmux",
      font: 16,
      fit: "none",
    });
    terminal.update({ sizing: { window: "tmux", font: 12, fit: "none" } });
    flush();
    expect(terminals.map((t) => t.options.fontSize)).toEqual([12, 12]);
  });

  it("xterm options equal to the ones in use, in a new object, leave every xterm alone and construct none", async () => {
    const { terminal, flush } = await live();
    terminal.update({ xterm: { theme: { background: "#000" } } });
    flush();
    const themes = terminals.map((t) => t.options.theme);
    const before = constructed.count;
    terminal.update({
      xterm: { theme: { background: "#000" }, logger: undefined },
    });
    flush();
    expect(constructed.count).toBe(before);
    expect(terminals.map((t) => t.options.theme)).toEqual(themes);
    expect(terminals.every((t, i) => t.options.theme === themes[i])).toBe(true);
    terminal.update({ xterm: { theme: { background: "#111" } } });
    flush();
    expect(terminals.map((t) => t.options.theme)).toEqual([
      { background: "#111" },
      { background: "#111" },
    ]);
  });

  it("the host's xterm options and addons reach every pane, the addons made once per pane", async () => {
    const made: { activate: () => void; dispose: () => void }[] = [];
    const addons = vi.fn(() => {
      const addon = { activate: vi.fn(), dispose: vi.fn() };
      made.push(addon);
      return [addon];
    });
    const m = mount(undefined, undefined, {
      xterm: { cursorStyle: "bar", cursorWidth: 3 },
      addons,
    });
    await settle();
    expect(
      terminals.map((t) => [t.options.cursorStyle, t.options.cursorWidth]),
    ).toEqual([
      ["bar", 3],
      ["bar", 3],
    ]);
    expect(addons).toHaveBeenCalledTimes(2);
    expect(terminals.map((t) => t.loadAddon.mock.calls)).toEqual([
      [[made[0]]],
      [[made[1]]],
    ]);
    m.terminal.dispose();
  });

  it("a new link handler through update reaches every pane", async () => {
    const { terminal, flush } = await live();
    const first = vi.fn();
    terminal.update({ xterm: { linkHandler: { activate: first } } });
    const second = vi.fn();
    terminal.update({ xterm: { linkHandler: { activate: second } } });
    flush();
    expect(terminals.map((t) => t.options.linkHandler)).toEqual([
      { activate: second },
      { activate: second },
    ]);
  });

  it("a pane that refuses options xterm accepted is reported; the other panes take them", async () => {
    const { terminal, errors } = await live();
    const refused = new Error("an addon refused the theme");
    const plain = terminals[0].options;
    terminals[0].options = new Proxy(plain, {
      set(o, key, value) {
        if (key === "theme") throw refused;
        return Reflect.set(o, key, value);
      },
    });
    terminal.update({ xterm: { theme: { background: "#111" } } });
    expect(errors.map((e) => [e.seam, e.paneId, e.cause])).toEqual([
      ["render", "%0", refused],
    ]);
    expect(terminals[1].options.theme).toEqual({ background: "#111" });
  });

  it("a nested update's refusal reaches a peer after all refusals from the outer update", async () => {
    fakeReplies();
    const { terminal } = await live();
    const first = new Error("pane %0 refused the first theme");
    const second = new Error("pane %1 refused the first theme");
    const nested = new Error("pane %0 refused the second theme");
    const observerFault = new Error("error observer failed");
    terminals.forEach((term, i) => {
      term.options = new Proxy(term.options, {
        set(o, key, value: { background?: string }) {
          if (key === "theme" && value.background === "#111") {
            throw i === 0 ? first : second;
          }
          if (key === "theme" && value.background === "#222" && i === 0) {
            throw nested;
          }
          return Reflect.set(o, key, value);
        },
      });
    });
    terminal.onError(({ cause }) => {
      if (cause === first) {
        terminal.update({ xterm: { theme: { background: "#222" } } });
        throw observerFault;
      }
    });
    const reports: [string | undefined, unknown][] = [];
    terminal.onError(({ paneId, cause }) => reports.push([paneId, cause]));

    expect(
      captureHostErrors(() => {
        terminal.update({ xterm: { theme: { background: "#111" } } });
      }),
    ).toEqual([observerFault]);
    expect(reports).toEqual([
      ["%0", first],
      ["%1", second],
      ["%0", nested],
    ]);
    expect(terminals[1].options.theme).toEqual({ background: "#222" });
    terminal.dispose();
    await vi.runAllTimersAsync();
  });

  it("the cell the solver measures is the one xterm draws: family, line height and letter spacing", async () => {
    const fonts: unknown[] = [];
    const m = mount(
      { window: "tmux", font: 16, fit: "none" },
      (font) => {
        fonts.push(font);
        return (px) => ({ width: px / 2, height: px });
      },
      { xterm: { fontFamily: "Iosevka", letterSpacing: 2 } },
    );
    await settle();
    observed?.(800, 480);
    m.flush();
    expect(fonts.at(-1)).toEqual({
      fontFamily: "Iosevka",
      lineHeight: 1,
      letterSpacing: 2,
    });
    m.terminal.dispose();
  });

  it("a pane whose addon throws is reported once and drawn empty; the window's other panes draw", async () => {
    const refused = new Error("proposed API not allowed");
    let calls = 0;
    const addons = () => {
      calls += 1;
      if (calls === 2) throw refused;
      return [];
    };
    const m = mount(undefined, undefined, { addons });
    await settle();
    observed?.(800, 480);
    m.flush();
    // Later window events: neither re-open the pane nor report it again.
    m.client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    await settle();
    m.client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "*");
    await settle();
    m.flush();
    expect(m.errors.map((e) => [e.seam, e.paneId, e.cause])).toEqual([
      ["render", "%1", refused],
    ]);
    expect(calls).toBe(2);
    expect(m.pane("%0")?.querySelector(".xterm")).not.toBeNull();
    expect(m.pane("%1")).not.toBeNull();
    expect(m.pane("%1")?.querySelector(".xterm")).toBeNull();
    m.terminal.dispose();
  });

  it("an onError listener that disposes the terminal on a pane that failed to open leaves nothing behind", async () => {
    const addons = () => {
      throw new Error("proposed API not allowed");
    };
    const m = mount(undefined, undefined, { addons });
    m.terminal.onError(() => m.terminal.dispose());
    await settle();
    expect(m.errors.map((e) => [e.seam, e.paneId])).toEqual([["render", "%0"]]);
    expect(m.host.querySelector(".wt-root")).toBeNull();
    expect(m.client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
  });

  it("fonts finishing loading make every pane's xterm measure again", async () => {
    const { metrics, flush } = await live();
    const writes = terminals.map((t) => {
      const seen: unknown[] = [];
      let v = t.options.fontSize;
      Object.defineProperty(t.options, "fontSize", {
        get: () => v,
        set: (next) => {
          seen.push(next);
          v = next;
        },
      });
      return seen;
    });
    for (const cb of metrics) cb();
    flush();
    expect(writes.every((w) => w.length >= 2)).toBe(true);
  });
});

describe("window terminal — the size claim", () => {
  it("the box owns the window: it declares the grid that fits the box", async () => {
    // 800 x 480 at 14px (7 x 14 cells): 114 x 34.
    const { sizeCommands } = await live({ window: "box", font: 14 });
    expect(sizeCommands()).toEqual([
      "refresh-client -C 114x34",
      "refresh-client -C @1:114x34",
    ]);
  });

  it("a refused size is reported and the next box can declare another size", async () => {
    fakeReplies();
    const m = mount({ window: "box", font: 14 });
    const seen = deferred<WindowTerminalError>();
    const refused = new TmuxCommandError({
      commandNumber: 1,
      timestamp: 0,
      output: ["size too small or too big"],
      success: false,
    });
    m.terminal.onError(seen.resolve);
    m.client.setExecuteFailure((c) =>
      c === "refresh-client -C @1:114x34" ? refused : null,
    );
    await vi.runAllTimersAsync();
    observed?.(800, 480);
    m.flush();
    await vi.runAllTimersAsync();
    expect(await seen.promise).toMatchObject({
      seam: "declare-size",
      cause: refused,
    });

    observed?.(700, 480);
    m.flush();
    await vi.runAllTimersAsync();
    expect(m.sizeCommands()).toContain("refresh-client -C @1:100x34");
    m.terminal.dispose();
    await vi.runAllTimersAsync();
  });

  it("tmux owns the window: nothing is declared", async () => {
    const { sizeCommands } = await live({
      window: "tmux",
      font: 14,
      fit: "both",
    });
    expect(sizeCommands()).toEqual([]);
  });

  it("while stale, a new box declares nothing; live again, it does", async () => {
    const { client, flush, sizeCommands, terminal } = await live({
      window: "box",
      font: 14,
    });
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    await settle();
    expect(terminal.state.phase).toBe("stale");
    observed?.(700, 480);
    flush();
    await settle();
    expect(sizeCommands()).toHaveLength(2);
  });

  it("a bad option at mount throws before anything is measured", () => {
    const measure = vi.fn();
    expect(() =>
      createWindowTerminal(
        document.createElement("div"),
        { connection: scriptedTmux(world()), window: "3" as never },
        { measure, frame: () => () => undefined, now: () => 0 },
      ),
    ).toThrow(RangeError);
    expect(measure).not.toHaveBeenCalled();
  });

  it("a bad setting thrown by update changes nothing", async () => {
    const { terminal, flush, sizeCommands } = await live({
      window: "box",
      font: 14,
    });
    expect(() =>
      terminal.update({
        sizing: { window: "box", font: { min: 20, max: 10 } },
        xterm: { fontFamily: "Iosevka" },
      }),
    ).toThrow(RangeError);
    // A value xterm refuses, beside a good one and a good sizing.
    expect(() =>
      terminal.update({
        sizing: { window: "box", font: 30 },
        xterm: { fontFamily: "Iosevka", cursorStyle: "beam" as never },
      }),
    ).toThrow(RangeError);
    observed?.(800, 480);
    flush();
    await settle();
    expect(sizeCommands()).toHaveLength(2);
    expect(terminals.every((t) => t.options.fontFamily !== "Iosevka")).toBe(
      true,
    );
    expect(terminals.every((t) => t.options.fontSize === 14)).toBe(true);
  });

  it("an option the terminal owns is refused at mount", () => {
    const measure = vi.fn();
    expect(() =>
      createWindowTerminal(
        document.createElement("div"),
        {
          connection: scriptedTmux(world()),
          window: "@1",
          xterm: { scrollback: 5 } as never,
        },
        { measure, frame: () => () => undefined, now: () => 0 },
      ),
    ).toThrow(RangeError);
    expect(measure).not.toHaveBeenCalled();
  });
});

describe("window terminal — where keys go", () => {
  it("a frame that fails to draw reaches onError(render), not the page's handler", async () => {
    const unmeasurable = new Error("cell measured 0x0");
    const m = mount(undefined, () => () => {
      throw unmeasurable;
    });
    await settle();
    observed?.(800, 480);
    m.flush();
    expect(m.errors.map((e) => [e.seam, e.cause])).toEqual([
      ["render", unmeasurable],
    ]);
    m.terminal.dispose();
  });

  it("focus entering a pane makes it this browser's focus; tmux's active pane does not move", async () => {
    const { client, pane, terminal } = await live();
    pane("%0")?.querySelector("textarea")?.focus();
    const state = terminal.state;
    expect(state.phase === "live" && state.window.focus).toBe("%0");
    expect(state.phase === "live" && state.window.active).toBe("%1");
    expect(client.commands().some((c) => c.startsWith("select-pane"))).toBe(
      false,
    );
  });

  it("focus(pane) puts the keyboard in that pane", async () => {
    const { pane, terminal } = await live();
    terminal.focus(0);
    expect(pane("%0")?.contains(document.activeElement)).toBe(true);
    const state = terminal.state;
    expect(state.phase === "live" && state.window.focus).toBe("%0");
  });

  it("nested public focus moves the keyboard with each published pane before paint", async () => {
    fakeReplies();
    const { pane, terminal } = await live();
    terminal.onState((state) => {
      if (state.phase === "live" && state.window.focus === "%0") {
        terminal.focus(1);
      }
    });
    const seen: [string, boolean, boolean][] = [];
    terminal.onState((state) => {
      if (state.phase !== "live") return;
      const { focus } = state.window;
      seen.push([
        focus,
        terminal.state === state,
        pane(focus)?.contains(document.activeElement) === true,
      ]);
    });
    seen.length = 0;
    terminal.focus(0);
    expect(seen).toEqual([
      ["%0", true, true],
      ["%1", true, true],
    ]);
    expect(pane("%1")?.contains(document.activeElement)).toBe(true);
    terminal.dispose();
    await vi.runAllTimersAsync();
  });

  it("reports a failed focus movement before a nested focus can dispose the terminal", async () => {
    fakeReplies();
    const { errors, host, pane, terminal } = await live();
    terminal.focus(0);
    const initial = terminal.state;
    const broken = new Error("cannot focus xterm");
    const right = terminals.find((t) =>
      pane("%1")?.contains(t.element ?? null),
    );
    expect(right).toBeDefined();
    right!.focus.mockImplementationOnce(() => {
      terminal.focus(0);
      throw broken;
    });

    const seen: unknown[] = [];
    const currentFocus = () => {
      const current = terminal.state;
      return current.phase === "live" ? current.window.focus : null;
    };
    terminal.onError((error) => {
      seen.push(["error", error.paneId, currentFocus()]);
    });
    terminal.onState((state) => {
      if (state === initial || state.phase !== "live") return;
      seen.push(["state", state.window.focus, currentFocus()]);
      if (state.window.focus === "%0") terminal.dispose();
    });

    terminal.focus(1);

    expect(seen).toEqual([
      ["error", "%1", "%1"],
      ["state", "%1", "%1"],
      ["state", "%0", "%0"],
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ seam: "render", paneId: "%1" });
    expect(errors[0].cause).toBe(broken);
    expect(host.children).toHaveLength(0);
    await vi.runAllTimersAsync();
  });

  it("focus refuses an id that is not a pane id", async () => {
    const { terminal } = await live();
    expect(() => terminal.focus("@0" as never)).toThrow(RangeError);
  });

  it("a zoom onto another pane moves the keyboard there, when it was in the terminal", async () => {
    const { client, pane, terminal, flush } = await live();
    terminal.focus("%1");
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    await settle();
    flush();
    expect(pane("%0")?.contains(document.activeElement)).toBe(true);
  });

  it("a swap that reorders the panes keeps the keyboard in its pane", async () => {
    const { client, pane, terminal, flush } = await live();
    terminal.focus("%1");
    // swap-pane: %1 now left, %0 right, so %1's element moves before %0's.
    const swapped = layoutString("80x24,0,0{40x24,0,0,1,39x24,41,0,0}");
    client.injectLayoutChange(1, swapped, swapped, "*");
    await settle();
    flush();
    expect(pane("%1")?.contains(document.activeElement)).toBe(true);
  });

  it("the plan never takes the keyboard from the rest of the page", async () => {
    const { client, flush } = await live();
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    client.injectLayoutChange(1, TWO_PANES, ZOOMED_0, "*Z");
    await settle();
    flush();
    expect(document.activeElement).toBe(input);
  });
});

describe("window terminal — dispose", () => {
  it("reports an addon activation failure once even when activation disposed the window", async () => {
    fakeReplies();
    let activate: () => void = () => undefined;
    const { terminal, client, host, errors } = await live(
      undefined,
      undefined,
      {
        addons: () => [
          { activate: () => activate(), dispose: () => undefined },
        ],
      },
    );
    const fault = new Error("addon activation failed after disposal");
    activate = () => {
      terminal.dispose();
      throw fault;
    };

    const hostErrors = captureHostErrors(() => {
      client.injectLayoutChange(1, THREE_PANES, THREE_PANES, "*");
    });
    expect(hostErrors).toHaveLength(1);
    expect(hostErrors[0]).toBe(fault);
    expect(errors).toEqual([]);
    expect(terminals).toHaveLength(3);
    for (const drawn of terminals) expect(drawn.dispose).toHaveBeenCalledOnce();
    expect(host.children).toHaveLength(0);
    expect(client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
    await vi.runAllTimersAsync();
  });

  it("ends the window if an addon disposes it while the first pane is opening", async () => {
    fakeReplies();
    const activate = vi.fn(() => {
      mounted.terminal.dispose();
    });
    const addons = vi.fn(() => [{ activate, dispose: vi.fn() }]);
    const mounted = mount(undefined, undefined, { addons });

    await vi.runAllTimersAsync();
    expect(addons).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    expect(terminals).toHaveLength(1);
    expect(terminals[0].dispose).toHaveBeenCalledOnce();
    expect(mounted.host.children).toHaveLength(0);
    expect(mounted.client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
    expect(mounted.client.connectionState.status).toBe("ready");
  });

  it("reports a refused disposal cleanup and retries the pending clear", async () => {
    const { client, terminal, sizeCommands } = await live({
      window: "box",
      font: 14,
    });
    const clear = "refresh-client -C @1:";
    const refusal = new TmuxCommandError({
      commandNumber: 1,
      timestamp: 0,
      output: ["window size temporarily refused"],
      success: false,
    });
    const held = deferred<undefined>();
    const entered = deferred<undefined>();
    const recompute = deferred<undefined>();
    const seen = deferred<WindowTerminalError>();
    let first = true;
    client.setExecuteGate((command) => {
      if (command === "refresh-client -C 114x34") recompute.resolve(undefined);
      if (command !== clear || !first) return undefined;
      first = false;
      entered.resolve(undefined);
      return held.promise;
    });
    client.setExecuteFailure((command) =>
      command === clear && first ? refusal : null,
    );
    terminal.onError(seen.resolve);

    terminal.dispose();
    await entered.promise;
    held.resolve(undefined);
    expect(await seen.promise).toMatchObject({
      seam: "declare-size",
      cause: refusal,
    });
    await recompute.promise;
    expect(sizeCommands().slice(-3)).toEqual([
      clear,
      clear,
      "refresh-client -C 114x34",
    ]);
  });

  it("offers a retry that clears the disposed terminal after both automatic attempts fail", async () => {
    const { client, terminal, sizeCommands, errors } = await live({
      window: "box",
      font: 14,
    });
    const clear = "refresh-client -C @1:";
    const denied = new TmuxCommandError({
      commandNumber: 1,
      timestamp: 0,
      output: ["cleanup denied"],
      success: false,
    });
    client.setExecuteFailure((command) => (command === clear ? denied : null));
    const exhausted = deferred<() => Promise<void>>();
    terminal.onError(({ retry }) => {
      if (retry !== undefined) exhausted.resolve(retry);
    });

    terminal.dispose();
    const retry = await exhausted.promise;
    expect(sizeCommands().slice(-2)).toEqual([clear, clear]);
    expect(errors).toHaveLength(2);
    expect(errors[1]).toMatchObject({
      seam: "declare-size",
      cause: denied,
      retry,
    });
    await expect(retry()).rejects.toBe(denied);

    client.setExecuteFailure(() => null);
    await retry();
    expect(sizeCommands().slice(-2)).toEqual([
      clear,
      "refresh-client -C 114x34",
    ]);
  });

  it("a throwing pane cannot prevent siblings, subscriptions, DOM, metrics, or size from releasing", async () => {
    fakeReplies();
    const {
      client,
      host,
      terminal,
      frames,
      measureDispose,
      metrics,
      sizeCommands,
    } = await live({
      window: "box",
      font: 14,
    });
    const fault = new Error("pane disposal failed");
    terminals[0].dispose.mockImplementationOnce(() => {
      throw fault;
    });
    observed?.(900, 480);
    expect(frames).toHaveLength(1);
    let thrown: unknown;
    try {
      terminal.dispose();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(fault);
    expect(frames).toHaveLength(0);
    expect(host.children).toHaveLength(0);
    expect(terminals.every((t) => t.dispose.mock.calls.length === 1)).toBe(
      true,
    );
    expect(measureDispose).toHaveBeenCalledOnce();
    expect(metrics.size).toBe(0);
    expect(observed).toBeNull();
    await vi.runAllTimersAsync();
    expect(sizeCommands()).toContain("refresh-client -C @1:");
    expect(client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
    expect(client.connectionState.status).toBe("ready");
  });

  it("a failed renderer acquisition releases any scheduled frame and the terminal's measure", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const client = scriptedTmux(world());
    const observerFault = new Error("observer could not watch the root");
    const measureFault = new Error("measure could not release");
    const disconnect = vi.fn();
    const cancelFrame = vi.fn();
    const disposeMeasure = vi.fn(() => {
      throw measureFault;
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [
              {
                contentRect: { width: 800, height: 480 },
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
          throw observerFault;
        }
        disconnect = disconnect;
      },
    );
    let thrown: unknown;
    try {
      createWindowTerminal(
        host,
        { connection: client, window: 1 },
        {
          measure: () => ({
            cellAt: () => () => ({ width: 8, height: 16 }),
            onChange: () => () => {},
            dispose: disposeMeasure,
          }),
          frame: () => cancelFrame,
          now: () => 0,
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([
      observerFault,
      measureFault,
    ]);
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(disposeMeasure).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(host.children).toHaveLength(0);
    expect(client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
  });
});

import {
  mountPaneTerminal,
  mountWindowTerminal,
} from "@promptctl/tmux-control-mode-js/window-terminal";
import { WebSocketTmuxClient } from "../../../src/connectors/websocket/client.js";
import type { BrowserWebSocketLike } from "../../../src/connectors/websocket/types.js";
import {
  encodeServerFrame,
  parseClientFrame,
} from "../../../src/connectors/websocket/protocol.js";
import { MockWebSocketHub } from "../_helpers/websocket-hub.js";
import { seedCaptureFooter } from "../../helpers/seed-state.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";

function paneServer() {
  const server = new FakeTmuxClient();
  server.setExecuteResponse((cmd) =>
    cmd.includes("#{S:")
      ? `0\tS\t0\twork\t1\tW\t1\t0\t1\tname\t0\t${layoutString("80x24,0,0,0")}\t\tP\t0\t1\t0\t80\t24\ttitle\tend\t`
      : cmd.startsWith("display-message")
        ? seedCaptureFooter()
        : "",
  );
  return server;
}

// [LAW:behavior-not-structure] The hub records the commands that reached
// each socket. Answer them in tmux order, including the capture's %begin.
function bridge(server: FakeTmuxClient) {
  const hub = new MockWebSocketHub();
  const connection = new WebSocketTmuxClient({
    url: "ws://test/",
    reconnect: {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 1,
      factor: 1,
      jitterMs: 0,
    },
    createWebSocket(url) {
      const socket = hub.factory(url);
      const send = socket.send;
      socket.send = (data) => {
        send(data);
        const call = parseClientFrame(socket.sent.at(-1)!);
        if (call.k !== "call") return;
        const cmd = call.method === "execute" ? String(call.args[0]) : "";
        void server.execute(cmd).then((response) => {
          const { timestamp, commandNumber } = response;
          socket.fire("message", {
            data: encodeServerFrame({
              k: "event",
              msg: { type: "begin", timestamp, commandNumber, flags: 1 },
            }),
          });
          socket.fire("message", {
            data: encodeServerFrame({
              k: "result",
              id: call.id,
              ok: true,
              response,
            }),
          });
        });
      };
      return socket as unknown as BrowserWebSocketLike;
    },
  });
  hub.open();
  hub.welcome();
  return { connection, hub };
}

describe("public terminal mounts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: new EventTarget(),
    });
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return {
            measureText: () => ({
              width: 8,
              fontBoundingBoxAscent: 12,
              fontBoundingBoxDescent: 4,
            }),
          };
        }
      },
    );
  });
  afterEach(() => {
    Reflect.deleteProperty(document, "fonts");
    vi.useRealTimers();
  });

  function interactive(kind: "pane" | "window") {
    const server = kind === "pane" ? paneServer() : scriptedTmux(world());
    const { connection, hub } = bridge(server);
    const box = document.createElement("div");
    document.body.appendChild(box);
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    function mountWindow() {
      const terminal = mountWindowTerminal(box, { connection, window: 1 });
      terminal.onError(onError);
      return terminal;
    }
    const terminal =
      kind === "pane"
        ? mountPaneTerminal(box, {
            connection,
            pane: 0,
            input: "forward",
            onError,
          })
        : mountWindow();
    const sends = () =>
      server.commands().filter((c) => c.startsWith("send-keys"));
    return { connection, hub, terminal, errors, sends };
  }

  describe.each(["pane", "window"] as const)("%s input", (kind) => {
    it("refuses disconnected input before disposal and preserves an explicit queued call", async () => {
      const { connection, hub, terminal, errors, sends } = interactive(kind);
      await vi.runAllTimersAsync();
      const drawn = terminals[0];
      drawn.type("ls\r");
      await vi.runAllTimersAsync();
      expect(sends()).toEqual(["send-keys -H -t '%0' 6c 73 0d"]);
      expect(errors).toEqual([]);

      hub.fireClose();
      drawn.type("yes\r");
      terminal.dispose();
      const intentional = "send-keys -t %1 Enter";
      const queued = connection.execute(intentional);
      await vi.advanceTimersByTimeAsync(1);
      hub.open();
      hub.welcome();
      await vi.runAllTimersAsync();
      await queued;
      drawn.type("after disposal");
      expect(sends()).toEqual(["send-keys -H -t '%0' 6c 73 0d", intentional]);
      const refusal = expect.objectContaining({
        message: expect.stringMatching(/input.*live/i),
      });
      expect(errors).toEqual([
        kind === "pane"
          ? refusal
          : { seam: "send-keys", windowId: "@1", paneId: "%0", cause: refusal },
      ]);
      await connection.close();
    });

    it("resumes input only after the replacement supplies its picture", async () => {
      const { connection, hub, terminal, errors, sends } = interactive(kind);
      await vi.runAllTimersAsync();
      const drawn = terminals[0];
      hub.fireClose();
      await vi.advanceTimersByTimeAsync(1);
      hub.open();
      hub.welcome();
      expect(connection.connectionState.status).toBe("ready");
      drawn.type("yes\r");
      await vi.runAllTimersAsync();
      drawn.type("no\r");
      await vi.runAllTimersAsync();
      expect(sends()).toEqual(["send-keys -H -t '%0' 6e 6f 0d"]);
      expect(errors).toHaveLength(1);
      terminal.dispose();
      await vi.runAllTimersAsync();
      await connection.close();
    });

    it("keeps keys out until xterm has parsed the latest replacement picture", async () => {
      const { connection, hub, terminal, errors, sends } = interactive(kind);
      await vi.runAllTimersAsync();
      const drawn = terminals[0];
      const pending: (() => void)[] = [];
      drawn.write.mockImplementation((_bytes, done) => {
        if (done) pending.push(done);
      });
      hub.fireClose();
      await vi.advanceTimersByTimeAsync(1);
      hub.open();
      hub.welcome();
      await vi.runAllTimersAsync();
      const old = pending.splice(0);
      expect(old.length).toBeGreaterThan(0);
      hub.fireClose();
      await vi.advanceTimersByTimeAsync(1);
      hub.open();
      hub.welcome();
      await vi.runAllTimersAsync();
      expect(pending.length).toBeGreaterThan(0);
      for (const finish of old) finish();
      drawn.type("yes\r");
      for (const finish of pending) finish();
      drawn.type("no\r");
      await vi.runAllTimersAsync();
      expect(sends()).toEqual(["send-keys -H -t '%0' 6e 6f 0d"]);
      expect(errors).toHaveLength(1);
      terminal.dispose();
      await vi.runAllTimersAsync();
      await connection.close();
    });

    it("can answer a quiet pane after the attached session switches away and back", async () => {
      const { connection, hub, terminal, errors, sends } = interactive(kind);
      await vi.runAllTimersAsync();
      const drawn = terminals[0];
      for (const sessionId of [2, 0]) {
        hub.latest().fire("message", {
          data: encodeServerFrame({
            k: "event",
            msg: { type: "session-changed", sessionId, name: "work" },
          }),
        });
      }
      drawn.type("yes\r");
      await vi.runAllTimersAsync();
      drawn.type("no\r");
      await vi.runAllTimersAsync();
      expect(sends()).toEqual(["send-keys -H -t '%0' 6e 6f 0d"]);
      expect(errors).toHaveLength(1);
      terminal.dispose();
      await vi.runAllTimersAsync();
      await connection.close();
    });
  });

  it("tracks a forwarding pane even without a host availability listener", async () => {
    const client = paneServer();
    const errors: unknown[] = [];
    const terminal = mountPaneTerminal(document.createElement("div"), {
      connection: client,
      pane: 0,
      input: "forward",
      onError: (e) => errors.push(e),
    });
    const drawn = terminals[0];
    drawn.type("before handshake");
    expect(client.commands()).toEqual([]);
    client.setConnectionState({ status: "ready" });
    drawn.type("before capture");
    await vi.runAllTimersAsync();
    drawn.type("a");
    client.injectSubscriptionChanged(
      client.subscriptionNamed(""),
      null,
      `2\tS\t2\taway\t1\tW\t3\t0\t1\tname\t0\t${layoutString("80x24,0,0,3")}\t\tP\t3\t1\t0\t80\t24\ttitle\tS\t0\twork\t0\tW\t1\t0\t1\tname\t0\t${layoutString("80x24,0,0,0")}\t\tP\t0\t1\t0\t80\t24\ttitle\tend\t`,
    );
    await vi.runAllTimersAsync();
    drawn.type("snapshot only");
    expect(client.commands().filter((c) => c.startsWith("send-keys"))).toEqual([
      "send-keys -H -t '%0' 61",
    ]);
    expect(errors).toHaveLength(3);
    terminal.dispose();
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
  });

  function viewer(connection: FakeTmuxClient, letterSpacing = 0) {
    const box = document.createElement("div");
    document.body.appendChild(box);
    const errors: unknown[] = [];
    const terminal = mountPaneTerminal(box, {
      connection,
      pane: 0,
      xterm: { letterSpacing },
      onError: (e) => errors.push(e),
    });
    const drawn = terminals.at(-1)!;
    return { terminal, errors, drawn, box };
  }
  it("keeps writing and reports a fitting error for a zero-width font", async () => {
    const client = scriptedTmux(world());
    client.setConnectionState({ status: "ready" });
    const { drawn, errors, terminal } = viewer(client, -8);
    await vi.runAllTimersAsync();
    expect(errors[0]).toBeInstanceOf(Error);
    const bytes = new TextEncoder().encode("live");
    client.injectOutput(0, bytes);
    expect(drawn.write).toHaveBeenCalledWith(bytes);
    terminal.dispose();
  });

  it("remeasures the pane after a webfont loads at the same size", async () => {
    const client = scriptedTmux(world());
    client.setConnectionState({ status: "ready" });
    const { drawn, terminal } = viewer(client);
    await vi.runAllTimersAsync();
    const before = drawn.options.fontSize;
    let px = before;
    const writes: unknown[] = [];
    Object.defineProperty(drawn.options, "fontSize", {
      get: () => px,
      set: (v) => {
        writes.push(v);
        px = v;
      },
    });
    document.fonts.dispatchEvent(new Event("loadingdone"));
    expect(writes.length).toBeGreaterThan(0);
    expect(px).toEqual(before);
    terminal.dispose();
  });
  it("reports remote release errors even after local teardown", async () => {
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const { terminal, errors } = viewer(client);
    const refusal = new Error("refused");
    client.setExecuteFailure(() => refusal);
    terminal.dispose();
    await vi.runAllTimersAsync();
    expect(errors).toEqual([refusal]);
    expect(client.held().listeners).toEqual([]);
  });

  it("shows the snapshot plus only the selected pane's later output, even during attach", async () => {
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? seedCaptureFooter({}) : "snapshot",
    );
    const { terminal, errors, drawn } = viewer(client);
    const output = (id: number, text: string) =>
      client.injectOutput(id, new TextEncoder().encode(text));
    output(0, "snapshot");
    client.on("begin", (ev) => {
      if (client.commandNumbered(ev.commandNumber).includes("capture-pane")) {
        output(0, "during");
        output(1, "other");
      }
    });
    await vi.advanceTimersByTimeAsync(0);
    output(0, "after");
    const text = drawn.write.mock.calls
      .map(([chunk]) => new TextDecoder().decode(chunk))
      .join("");
    expect(text.match(/snapshot|during|other|after/g)).toEqual([
      "snapshot",
      "during",
      "after",
    ]);
    expect(errors).toEqual([]);
    terminal.dispose();
  });

  it("retakes a zoomed snapshot after an undo between size reports and releases only its own viewer", async () => {
    const state = world({ visible: ZOOMED_0, flags: "Z" });
    const client = scriptedTmux(state);
    client.setConnectionState({ status: "ready" });
    const before = client.held();
    const first = viewer(client);
    const second = viewer(client);
    first.terminal.dispose();
    first.terminal.dispose();
    client.on("begin", restore);
    function restore(ev: { commandNumber: number }) {
      if (
        !client.commandNumbered(ev.commandNumber).includes("capture-pane") ||
        !client.held().sinks
      )
        return;
      client.off("begin", restore);
      // The layout is restored before the pending capture settles.
      client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "");
    }
    await vi.advanceTimersByTimeAsync(0);
    state.visible = TWO_PANES;
    await vi.advanceTimersByTimeAsync(1);
    expect(first.drawn.write).not.toHaveBeenCalled();
    expect(first.box.children).toHaveLength(0);
    expect(second.drawn.resize).toHaveBeenCalledWith(80, 24);
    expect(second.drawn.resize).toHaveBeenLastCalledWith(40, 24);
    expect(second.errors).toEqual([]);
    const beforeRepeat = client.commands().length;
    client.injectLayoutChange(1, TWO_PANES, TWO_PANES, "");
    await vi.advanceTimersByTimeAsync(1);
    expect(client.commands()).toHaveLength(beforeRepeat);
    second.terminal.dispose();
    expect(client.held()).toEqual(before);
    expect(client.connectionState.status).toBe("ready");
  });
});

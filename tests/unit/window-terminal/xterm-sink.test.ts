// tests/unit/window-terminal/xterm-sink.test.ts
//
// Unit tests for XtermSink's TerminalSink contract — the mutations it
// performs against a (mocked) xterm `Terminal`, and the lifecycle invariants
// it owes its callers. Covers:
//
//   - seed(captured, trailing): writes captured bytes, then the trailing
//     ones, in order. (Gate 4 fast-path correctness.)
//   - write(Uint8Array): forwards by reference; never decodes (Gate 5).
//   - resize(cols, rows): reaches xterm when called, in order with seed()
//     and write().
//   - setFont / setOptions / remeasure / clear: in-place; never reconstruct Terminal
//     and never call terminal.dispose(). (O10.)
//   - dispose(): tears down once; idempotent; subsequent ops are no-ops.
//   - isVisible: reflects IntersectionObserver + document.visibilityState.
//
// xterm.js is mocked at the module level so these tests never touch a real
// canvas/WebGL context — XtermSink's contract with xterm is "I call these
// methods in this order"; xterm's own correctness is upstream.
//
// [LAW:behavior-not-structure] We assert call counts and argument shapes
//   against the mock; we don't reach into XtermSink's private fields.

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mountPaneTerminal } from "@promptctl/tmux-control-mode-js/window-terminal";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import { captureHostErrors } from "../_helpers/host-errors.js";

// seed() carries raw bytes (same kind as write()). These fixtures are ASCII,
// so UTF-8 encoding is a 1:1 byte mapping; the helper keeps the assertions
// readable while exercising the byte contract.
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------
// xterm.js mock — must be hoisted before importing XtermSink so the import
// resolves to this stub. The mock keeps the methods XtermSink calls and
// records them so assertions can target call shapes.
// ---------------------------------------------------------------------------

interface MockTerminal {
  options: { fontSize: number; theme: object; [k: string]: unknown };
  loaded: { addon: unknown; opened: boolean; cursorStyle: unknown }[];
  unicodeProviders: Map<string, unknown>;
  activeUnicode: string;
  element: HTMLElement | undefined;
  open: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  onData: MockEvent;
  onBinary: MockEvent;
}

// xterm's `IEvent<string>`: subscribe returns a disposable; `fire` stands in
// for xterm emitting the event, `listeners` counts live subscriptions.
interface MockEvent {
  (h: (data: string) => void): { dispose: () => void };
  fire(data: string): void;
  listeners(): number;
}

function mockEvent(): MockEvent {
  const hs = new Set<(data: string) => void>();
  const subscribe = (h: (data: string) => void) => {
    hs.add(h);
    return { dispose: () => hs.delete(h) };
  };
  return Object.assign(subscribe, {
    fire: (data: string) => hs.forEach((h) => h(data)),
    listeners: () => hs.size,
  });
}

// Single live mock instance accessible to tests; reset in beforeEach.
let lastTerm: MockTerminal | null = null;

vi.mock("@xterm/xterm", () => {
  class TerminalMock {
    options: { fontSize: number; theme: object; [k: string]: unknown };
    opened = false;
    element: HTMLElement | undefined;
    loaded: { addon: unknown; opened: boolean; cursorStyle: unknown }[] = [];
    private readonly activeAddons: { dispose(): void }[] = [];
    unicodeProviders = new Map<string, unknown>();
    activeUnicode = "6";
    // As xterm does: the Unicode API is proposed, refused without
    // allowProposedApi, and only a registered version may be made active.
    get unicode() {
      if (this.options.allowProposedApi !== true) {
        throw new Error("You must set the allowProposedApi option");
      }
      const providers = this.unicodeProviders;
      const set = (v: string) => (this.activeUnicode = v);
      const get = () => this.activeUnicode;
      return {
        register: (p: { version: string }) => providers.set(p.version, p),
        get activeVersion() {
          return get();
        },
        set activeVersion(v: string) {
          if (!providers.has(v)) throw new Error(`unknown version ${v}`);
          set(v);
        },
      };
    }
    // As xterm does: the terminal's element holds its screen.
    open = vi.fn<(el: HTMLElement) => void>((container) => {
      this.opened = true;
      const doc = container.ownerDocument;
      this.element = doc.createElement("div");
      this.element.appendChild(doc.createElement("div")).className =
        "xterm-screen";
      container.appendChild(this.element);
    });
    scrollToBottom = vi.fn();
    write = vi.fn<(d: string | Uint8Array) => void>();
    resize = vi.fn<(c: number, r: number) => void>();
    clear = vi.fn<() => void>();
    dispose = vi.fn(() => {
      this.element?.remove();
      for (const addon of [...this.activeAddons].reverse()) addon.dispose();
    });
    focus = vi.fn<() => void>();
    onData = mockEvent();
    onBinary = mockEvent();
    // As xterm does: an addon is the terminal's once loading starts, then
    // activates (and may throw).
    loadAddon(addon: { activate(t: unknown): void; dispose(): void }) {
      this.loaded.push({
        addon,
        opened: this.opened,
        cursorStyle: this.options.cursorStyle,
      });
      this.activeAddons.push(addon);
      const release = addon.dispose.bind(addon);
      let disposed = false;
      addon.dispose = () => {
        if (disposed) return;
        disposed = true;
        release();
        this.activeAddons.splice(this.activeAddons.indexOf(addon), 1);
      };
      addon.activate(this);
    }
    // As xterm does: every option has a value, its default where not given.
    constructor(opts: Record<string, unknown> = {}) {
      this.options = {
        fontSize: 15,
        theme: {},
        fontFamily: "courier-new, courier, monospace",
        lineHeight: 1,
        letterSpacing: 0,
        cursorStyle: "block",
        cursorBlink: false,
        allowProposedApi: false,
        ...opts,
      };
      lastTerm = this as unknown as MockTerminal;
    }
  }
  return { Terminal: TerminalMock };
});

// Import AFTER vi.mock so the mocked Terminal is used.
import { XtermSink } from "../../../src/window-terminal/render/xterm-sink.js";
import { TMUX_CELLS } from "../../../src/window-terminal/cells/tmux-cells.js";
import { DEFAULT_FONT_FAMILY } from "../../../src/window-terminal/render/xterm-options.js";
import type { Terminal } from "@xterm/xterm";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContainer(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
}

// Records every value assigned to `obj[key]` from now on.
function countWrites(obj: object, key: string): () => unknown[] {
  const seen: unknown[] = [];
  let backing = (obj as Record<string, unknown>)[key];
  Object.defineProperty(obj, key, {
    configurable: true,
    get: () => backing,
    set: (v) => {
      seen.push(v);
      backing = v;
    },
  });
  return () => seen;
}

function newSink(): {
  sink: XtermSink;
  container: HTMLElement;
  term: MockTerminal;
} {
  const container = makeContainer();
  const sink = new XtermSink({ scrollback: 2000, container });
  if (lastTerm === null) throw new Error("Terminal mock not constructed");
  return { sink, container, term: lastTerm };
}

function trackObserver(
  name: "MutationObserver" | "IntersectionObserver" | "ResizeObserver",
  faults: { observe?: Error; disconnect?: Error } = {},
) {
  const watched = new Set<Node>();
  const disconnect = vi.fn(() => {
    watched.clear();
    if (faults.disconnect) throw faults.disconnect;
  });
  let notify: (() => void) | undefined;
  vi.stubGlobal(
    name,
    class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe(target: Node) {
        watched.add(target);
        if (faults.observe) throw faults.observe;
      }
      disconnect = disconnect;
    },
  );
  return { watched, disconnect, emit: () => notify?.() };
}

function trackEventTarget() {
  const listeners = new Set<EventListener>();
  return {
    listeners,
    target: {
      addEventListener(_type: string, cb: EventListener) {
        listeners.add(cb);
      },
      removeEventListener(_type: string, cb: EventListener) {
        listeners.delete(cb);
      },
    },
  };
}

beforeEach(() => {
  lastTerm = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Pull any container nodes off body so the next test's makeContainer
  // works against a clean tree.
  document.body.innerHTML = "";
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("XtermSink: seed", () => {
  it("acknowledges the whole picture only after the trailing bytes are parsed", () => {
    const { sink, term } = newSink();
    sink.resize(80, 24);
    const t1 = new Uint8Array([0x41]);
    const t2 = new Uint8Array([0x42]);
    sink.seed(enc("grid"), [t1, t2]);
    expect(term.write).toHaveBeenCalledTimes(3);
    expect(term.write.mock.calls.map(([data]) => data)).toEqual([
      enc("grid"),
      t1,
      t2,
    ]);
    expect(sink.seedPending).toBe(true);
    term.write.mock.calls[2][1]();
    expect(sink.seedPending).toBe(false);
    sink.dispose();
  });

  it("seed after dispose is a no-op", () => {
    const { sink, term } = newSink();
    sink.dispose();
    sink.seed(enc("late"), []);
    expect(term.write).not.toHaveBeenCalled();
  });

  it("a seed never clears: its own bytes carry the clear, in order", () => {
    const { sink, term } = newSink();
    sink.write(enc("before"));
    sink.seed(enc("RESEED"), [enc("after")]);
    expect(term.clear).not.toHaveBeenCalled();
    expect(term.write.mock.calls.map((c) => c[0])).toEqual([
      enc("before"),
      enc("RESEED"),
      enc("after"),
    ]);
    sink.dispose();
  });
});

describe("XtermSink: write (live byte path)", () => {
  it("forwards a Uint8Array to terminal.write by reference", () => {
    const { sink, term } = newSink();
    sink.resize(80, 24);
    const bytes = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d]); // CSI 31 m
    sink.write(bytes);
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write).toHaveBeenCalledWith(bytes);
    // Identity — no copy. xterm.write accepts Uint8Array natively.
    expect(term.write.mock.calls[0][0]).toBe(bytes);
    sink.dispose();
  });

  it("post-dispose write is a no-op", () => {
    const { sink, term } = newSink();
    sink.dispose();
    sink.write(new Uint8Array([0x41]));
    expect(term.write).not.toHaveBeenCalled();
  });
});

describe("XtermSink: resize", () => {
  it("reaches xterm when called, ahead of a seed that follows it", () => {
    // A fresh sink holds nothing back: a host sizes it, then seeds it, and
    // the seed is drawn at that size.
    const { sink, term } = newSink();
    const order: string[] = [];
    term.resize.mockImplementation(() => order.push("resize"));
    term.write.mockImplementation(() => order.push("write"));
    sink.resize(80, 24);
    sink.seed(enc("snap"), []);
    sink.resize(120, 30);
    expect(term.resize.mock.calls).toEqual([
      [80, 24],
      [120, 30],
    ]);
    expect(order).toEqual(["resize", "write", "resize"]);
    sink.dispose();
  });

  it("ignores degenerate dims (zero cols or rows)", () => {
    const { sink, term } = newSink();
    sink.resize(0, 24);
    sink.resize(80, 0);
    expect(term.resize).not.toHaveBeenCalled();
    sink.dispose();
  });
});

describe("XtermSink: in-place option setters (O10)", () => {
  it("setFont writes options.fontSize without disposing the Terminal", () => {
    const { sink, term } = newSink();
    sink.setFont(20);
    expect(term.options.fontSize).toBe(20);
    expect(term.dispose).not.toHaveBeenCalled();
    sink.dispose();
  });

  it("setFont with the current size writes nothing (no xterm re-measure)", () => {
    const { sink, term } = newSink();
    sink.setFont(20);
    const writes = countWrites(term.options, "fontSize");
    sink.setFont(20);
    expect(writes()).toEqual([]);
    sink.setFont(22);
    expect(writes()).toEqual([22]);
    sink.dispose();
  });

  it("the renderer is read from the screen, and a listener hears it change until it detaches or the sink is disposed", async () => {
    const sink = new XtermSink({
      scrollback: 2000,
      container: makeContainer(),
    });
    const screen = lastTerm?.element?.querySelector(".xterm-screen");
    if (screen === null || screen === undefined) {
      throw new Error("the terminal opened no screen");
    }
    // A renderer addon's link layer, as WebGL draws it.
    const linkLayer = document.createElement("canvas");
    linkLayer.className = "xterm-link-layer";
    const mutated = () => new Promise((r) => setTimeout(r, 0));
    const heard = vi.fn();
    const off = sink.onRendererChange(heard);
    expect(sink.renderer).toBe("dom");

    screen.appendChild(linkLayer);
    await mutated();
    expect(sink.renderer).toBe("canvas");
    expect(heard).toHaveBeenCalledOnce();

    off();
    linkLayer.remove();
    await mutated();
    expect(sink.renderer).toBe("dom");
    expect(heard).toHaveBeenCalledOnce();

    const later = vi.fn();
    sink.onRendererChange(later);
    sink.dispose();
    screen.appendChild(linkLayer);
    await mutated();
    expect(later).not.toHaveBeenCalled();
  });

  it("the host's options are set before the terminal opens, and each addon loads once, after it opens", () => {
    const a = { activate: vi.fn(), dispose: vi.fn() };
    const b = { activate: vi.fn(), dispose: vi.fn() };
    const addons = vi.fn(() => [a, b]);
    new XtermSink({
      scrollback: 2000,
      container: makeContainer(),
      xterm: { cursorStyle: "bar" },
      addons,
    });
    const term = lastTerm;
    if (term === null) throw new Error("Terminal mock not constructed");
    expect(term.options).toMatchObject({
      cursorStyle: "bar",
      // The terminal's own choices beside the host's.
      fontFamily: DEFAULT_FONT_FAMILY,
      cursorBlink: true,
    });
    expect(addons).toHaveBeenCalledOnce();
    expect(term.loaded).toEqual([
      { addon: a, opened: true, cursorStyle: "bar" },
      { addon: b, opened: true, cursorStyle: "bar" },
    ]);
  });

  it("counts a character's cells as tmux does, with no option or addon from the host", () => {
    new XtermSink({ scrollback: 2000, container: makeContainer() });
    const term = lastTerm;
    if (term === null) throw new Error("Terminal mock not constructed");
    expect(term.activeUnicode).toBe(TMUX_CELLS.version);
    expect(term.unicodeProviders.get(TMUX_CELLS.version)).toBe(TMUX_CELLS);
  });

  it("an addon that makes xterm count cells another way is refused, and leaves no open terminal", () => {
    const unicode11 = {
      activate: vi.fn((t: Terminal) => {
        t.unicode.register({
          version: "11",
          wcwidth: () => 1,
          charProperties: () => 2,
        });
        t.unicode.activeVersion = "11";
      }),
      dispose: vi.fn(),
    };
    expect(
      () =>
        new XtermSink({
          scrollback: 2000,
          container: makeContainer(),
          addons: () => [unicode11],
        }),
    ).toThrow(/Unicode 11/);
    const term = lastTerm;
    if (term === null) throw new Error("Terminal mock not constructed");
    expect(term.dispose).toHaveBeenCalledOnce();
  });

  it("an addon that throws leaves no open terminal, and the addons not yet loaded are released", () => {
    const refused = new Error("proposed API not allowed");
    const a = { activate: vi.fn(), dispose: vi.fn() };
    const b = {
      activate: vi.fn(() => {
        throw refused;
      }),
      dispose: vi.fn(),
    };
    const c = { activate: vi.fn(), dispose: vi.fn() };
    expect(
      () =>
        new XtermSink({
          scrollback: 2000,
          container: makeContainer(),
          addons: () => [a, b, c],
        }),
    ).toThrow(refused);
    const term = lastTerm;
    if (term === null) throw new Error("Terminal mock not constructed");
    // The loaded addons are released through their xterm-managed wrappers.
    expect(term.dispose).toHaveBeenCalledOnce();
    expect(term.loaded.map((l) => l.addon)).toEqual([a, b]);
    expect(c.activate).not.toHaveBeenCalled();
    expect(c.dispose).toHaveBeenCalledOnce();
  });

  it("a release that throws as well loses neither error, and releases the rest", () => {
    const refused = new Error("proposed API not allowed");
    const stuck = new Error("cannot dispose");
    const b = {
      activate: vi.fn(() => {
        throw refused;
      }),
      dispose: vi.fn(),
    };
    const c = {
      activate: vi.fn(),
      dispose: vi.fn(() => {
        throw stuck;
      }),
    };
    const d = { activate: vi.fn(), dispose: vi.fn() };
    let thrown: unknown;
    try {
      new XtermSink({
        scrollback: 2000,
        container: makeContainer(),
        addons: () => [b, c, d],
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([refused, stuck]);
    expect(lastTerm?.dispose).toHaveBeenCalledOnce();
    expect(d.dispose).toHaveBeenCalledOnce();
  });

  it("setOptions writes only what changed: a theme equal in a new object is left alone, a new function is written", () => {
    const { sink, term } = newSink();
    const first = vi.fn();
    sink.setOptions({
      theme: { background: "#000" },
      linkHandler: { activate: first },
    });
    const themes = countWrites(term.options, "theme");
    const handlers = countWrites(term.options, "linkHandler");
    const second = vi.fn();
    sink.setOptions({
      theme: { background: "#000" },
      linkHandler: { activate: second },
    });
    expect(themes()).toEqual([]);
    expect(handlers()).toEqual([{ activate: second }]);
    expect(term.dispose).not.toHaveBeenCalled();
    sink.dispose();
  });

  it("an option left out returns to its value before any host option: xterm's default, or the terminal's", () => {
    const { sink, term } = newSink();
    sink.setOptions({
      fontFamily: "Iosevka",
      cursorStyle: "bar",
      lineHeight: 1.2,
    });
    sink.setOptions({ lineHeight: 1.2 });
    expect(term.options).toMatchObject({
      fontFamily: DEFAULT_FONT_FAMILY,
      cursorStyle: "block",
      lineHeight: 1.2,
    });
    sink.dispose();
  });

  it("remeasure changes the font size and back, so xterm measures again", () => {
    const { sink, term } = newSink();
    sink.setFont(16);
    const writes = countWrites(term.options, "fontSize");
    sink.remeasure();
    expect(writes()).toEqual([17, 16]);
    expect(term.options.fontSize).toBe(16);
    sink.dispose();
  });

  it("clear forwards to terminal.clear without disposing", () => {
    const { sink, term } = newSink();
    sink.clear();
    expect(term.clear).toHaveBeenCalledOnce();
    expect(term.dispose).not.toHaveBeenCalled();
    sink.dispose();
  });
});

describe("XtermSink: dispose lifecycle", () => {
  it("releases all addons, even when one throws and another has already been disposed", () => {
    const failure = new Error("renderer addon cleanup failed");
    const earlier = vi.fn();
    const alreadyDisposed = vi.fn();
    const throwing = vi.fn(() => {
      throw failure;
    });
    const dropped = { activate: vi.fn(), dispose: alreadyDisposed };
    const sink = new XtermSink({
      scrollback: 2000,
      container: makeContainer(),
      addons: () => [
        { activate: vi.fn(), dispose: earlier },
        dropped,
        { activate: vi.fn(), dispose: throwing },
      ],
    });
    dropped.dispose();

    expect(() => sink.dispose()).toThrow(failure);
    sink.dispose();
    expect(throwing).toHaveBeenCalledOnce();
    expect(earlier).toHaveBeenCalledOnce();
    expect(alreadyDisposed).toHaveBeenCalledOnce();
    expect(lastTerm?.dispose).toHaveBeenCalledOnce();
  });

  it("preserves a failed activation and its cleanup fault while releasing earlier and untaken addons", () => {
    const activation = new Error("activation failed");
    const cleanup = new Error("addon cleanup failed");
    const earlier = vi.fn();
    const later = vi.fn();
    const throwing = vi.fn(() => {
      throw cleanup;
    });
    let thrown: unknown;
    try {
      new XtermSink({
        scrollback: 2000,
        container: makeContainer(),
        addons: () => [
          { activate: vi.fn(), dispose: earlier },
          {
            activate: () => {
              throw activation;
            },
            dispose: throwing,
          },
          { activate: vi.fn(), dispose: later },
        ],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    const errors = (thrown as AggregateError).errors;
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(activation);
    expect(errors[1]).toBe(cleanup);
    expect(throwing).toHaveBeenCalledOnce();
    expect(earlier).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledOnce();
    expect(lastTerm?.dispose).toHaveBeenCalledOnce();
  });

  it("unwinds both observers and the opened terminal if visibility observation throws", () => {
    const broken = new Error("intersection observation failed");
    const renderer = trackObserver("MutationObserver");
    const visibility = trackObserver("IntersectionObserver", {
      observe: broken,
    });
    const container = makeContainer();

    let thrown: unknown;
    try {
      new XtermSink({ scrollback: 2000, container });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(broken);
    expect(renderer.watched.size).toBe(0);
    expect(renderer.disconnect).toHaveBeenCalledOnce();
    expect(visibility.watched.size).toBe(0);
    expect(visibility.disconnect).toHaveBeenCalledOnce();
    expect(lastTerm?.dispose).toHaveBeenCalledOnce();
    expect(container.children).toHaveLength(0);
  });

  it("releases renderer observation and xterm even if visibility cleanup throws", () => {
    const broken = new Error("intersection disconnect failed");
    const renderer = trackObserver("MutationObserver");
    const visibility = trackObserver("IntersectionObserver", {
      disconnect: broken,
    });
    const { sink, container, term } = newSink();
    const listener = vi.fn();
    sink.onRendererChange(listener);

    expect(() => sink.dispose()).toThrow(broken);
    sink.dispose();
    renderer.emit();
    expect(listener).not.toHaveBeenCalled();
    expect(renderer.watched.size).toBe(0);
    expect(renderer.disconnect).toHaveBeenCalledOnce();
    expect(visibility.disconnect).toHaveBeenCalledOnce();
    expect(term.dispose).toHaveBeenCalledOnce();
    expect(container.children).toHaveLength(0);
  });

  it("dispose calls terminal.dispose exactly once", () => {
    const { sink, term } = newSink();
    sink.dispose();
    expect(term.dispose).toHaveBeenCalledOnce();
    sink.dispose();
    sink.dispose();
    expect(term.dispose).toHaveBeenCalledOnce();
  });

  it("post-dispose: write, seed, resize, setFont, setOptions, remeasure all no-op", () => {
    const { sink, term } = newSink();
    sink.dispose();
    sink.seed(enc("x"), []);
    sink.write(new Uint8Array([1]));
    sink.resize(80, 24);
    sink.setFont(99);
    sink.setOptions({ theme: { background: "#abc" } });
    sink.remeasure();
    sink.clear();
    sink.focus();
    expect(term.write).not.toHaveBeenCalled();
    expect(term.resize).not.toHaveBeenCalled();
    expect(term.clear).not.toHaveBeenCalled();
    expect(term.focus).not.toHaveBeenCalled();
  });

  it("isVisible returns false after dispose", () => {
    const { sink } = newSink();
    expect(sink.isVisible()).toBe(true);
    sink.dispose();
    expect(sink.isVisible()).toBe(false);
  });
});

describe("XtermSink: isVisible (IntersectionObserver + document visibility)", () => {
  it("defaults to true before any IO callback fires", () => {
    const { sink } = newSink();
    expect(sink.isVisible()).toBe(true);
    sink.dispose();
  });
});

it("isolates a failed renderer observer and respects cancellation before delivery", () => {
  const renderer = trackObserver("MutationObserver");
  const { sink } = newSink();
  const failed = new Error("renderer listener failed");
  const retired = vi.fn();
  const peer = vi.fn();
  sink.onRendererChange(() => {
    off();
    sink.onRendererChange(retired);
    throw failed;
  });
  const off = sink.onRendererChange(retired);
  sink.onRendererChange(peer);

  expect(captureHostErrors(renderer.emit)).toEqual([failed]);
  expect(retired).not.toHaveBeenCalled();
  expect(peer).toHaveBeenCalledOnce();
  expect(captureHostErrors(renderer.emit)).toEqual([failed]);
  expect(retired).toHaveBeenCalledOnce();
  expect(peer).toHaveBeenCalledTimes(2);
  sink.dispose();
});

it("mountPaneTerminal undoes sizing listeners and the opened drawing when observing its box fails", () => {
  const broken = new Error("size observation failed");
  const renderer = trackObserver("MutationObserver");
  const visibility = trackObserver("IntersectionObserver");
  const box = trackObserver("ResizeObserver", { observe: broken });
  const fonts = trackEventTarget();
  const resolution = trackEventTarget();
  const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: fonts.target,
  });
  vi.spyOn(window, "matchMedia").mockReturnValue(
    resolution.target as MediaQueryList,
  );
  const container = makeContainer();
  const connection = new FakeTmuxClient();
  const onError = vi.fn();

  try {
    expect(() =>
      mountPaneTerminal(container, { connection, pane: 0, onError }),
    ).toThrow(broken);
    expect(box.watched.size).toBe(0);
    expect(box.disconnect).toHaveBeenCalledOnce();
    expect(renderer.watched.size).toBe(0);
    expect(renderer.disconnect).toHaveBeenCalledOnce();
    expect(visibility.watched.size).toBe(0);
    expect(visibility.disconnect).toHaveBeenCalledOnce();
    expect(fonts.listeners.size).toBe(0);
    expect(resolution.listeners.size).toBe(0);
    expect(lastTerm?.dispose).toHaveBeenCalledOnce();
    expect(container.children).toHaveLength(0);
    expect(connection.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
    expect(onError).not.toHaveBeenCalled();
  } finally {
    if (originalFonts === undefined) Reflect.deleteProperty(document, "fonts");
    else Object.defineProperty(document, "fonts", originalFonts);
  }
});

describe("XtermSink: focus + onInput", () => {
  it("focus delegates to terminal.focus when alive", () => {
    const { sink, term } = newSink();
    sink.focus();
    expect(term.focus).toHaveBeenCalledOnce();
    sink.dispose();
  });

  it("typed text arrives as its UTF-8 bytes", () => {
    const { sink, term } = newSink();
    const got: Uint8Array[] = [];
    sink.onInput((b) => got.push(b));
    term.onData.fire("a\x1b[<0;10;5Mé");
    expect(got).toEqual([enc("a\x1b[<0;10;5Mé")]);
    sink.dispose();
  });

  it("a DEFAULT-encoded mouse report (onBinary) arrives byte-exact, coordinates ≥ 0x80 included", () => {
    // xterm sends `CSI M Cb Cx Cy` on onBinary, one byte per code unit. Column
    // 129 encodes as 0xa1 (32 + 129); as text it would become UTF-8 c2 a1.
    const { sink, term } = newSink();
    const got: Uint8Array[] = [];
    sink.onInput((b) => got.push(b));
    term.onBinary.fire("\x1b[M \xa1!");
    expect(got).toEqual([new Uint8Array([0x1b, 0x5b, 0x4d, 0x20, 0xa1, 0x21])]);
    sink.dispose();
  });

  it("unsubscribing detaches from both input events", () => {
    const { sink, term } = newSink();
    const unsub = sink.onInput(() => undefined);
    expect([term.onData.listeners(), term.onBinary.listeners()]).toEqual([
      1, 1,
    ]);
    unsub();
    expect([term.onData.listeners(), term.onBinary.listeners()]).toEqual([
      0, 0,
    ]);
    sink.dispose();
  });
});

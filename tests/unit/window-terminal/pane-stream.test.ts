// tests/unit/window-terminal/pane-stream.test.ts
//
// Unit coverage for `PaneStream` — state machine transitions, paneId filter,
// activity counter coalescing, and dispose teardown. Bench gates 2/3/5/7
// exercise the same code from a measurement angle; this file asserts the
// behavioural contract directly.

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  onTestFinished,
  vi,
} from "vitest";
import { Terminal } from "@xterm/headless";
import { layoutString, TWO_PANES, ZOOMED_0 } from "../../helpers/layout.js";
import { watchTree } from "@promptctl/tmux-control-mode-js/browser";
import {
  followPane,
  PanePreviewError,
  watchPaneText,
  type PaneTextState,
} from "@promptctl/tmux-control-mode-js/pane-text";
import { watchPane } from "@promptctl/tmux-control-mode-js/pane-stream";
import { PaneAction, type TopologyError } from "../../../src/protocol.js";
import { FakeTmuxClient } from "../../helpers/fake-tmux-client.js";
import {
  observePaneFlow,
  type PaneFlowSink,
} from "../../../src/pane-output.js";
import { draw, drawnSeed, rowsOf } from "../../helpers/drawn-terminal.js";
import { deferred } from "../../helpers/deferred.js";
import {
  paneReport,
  SEED_PANE_PID,
  seedCaptureFooter,
} from "../../helpers/seed-state.js";
import { PaneStream } from "../../../src/window-terminal/engine/pane-stream.js";
import type {
  PaneActivity,
  PaneStreamError,
  PaneStreamState,
} from "../../../src/window-terminal/engine/pane-stream.js";
import type { TerminalSink } from "../../../src/window-terminal/engine/terminal-sink.js";
import { sendKeyBytes, sendKeys } from "../../../src/commands/index.js";
import {
  TmuxCommandError,
  TmuxProtocolError,
  TmuxReplyFormatError,
  TransportClosedError,
  TransportSendError,
} from "../../../src/errors.js";
import { BridgeError } from "../../../src/connectors/errors.js";
import { captureHostErrors } from "../_helpers/host-errors.js";

// A live-tmux command failure (tmux replied %error). `reportError` must SURFACE
// this class — tmux was alive, so the blank pane is a real failure.
const tmuxError = (line: string): TmuxCommandError =>
  new TmuxCommandError({
    commandNumber: 1,
    timestamp: 0,
    output: [line],
    success: false,
  });

// `refresh-client -B 'name':'what':'format'` subscribes; the bare
// `refresh-client -B 'name'` form unsubscribes.
const isSubscribe = (cmd: string): boolean =>
  /^refresh-client -B '[^']*':/.test(cmd);

class RecordingSink implements TerminalSink {
  readonly events: string[] = [];
  readonly writes: Uint8Array[] = [];
  readonly seeds: Uint8Array[] = [];
  private visible = true;
  // seed carries raw bytes (same kind as write); decode Latin-1 (lossless
  // for the ASCII fixtures these tests use) for human-readable assertions.
  get seedTexts(): string[] {
    return this.seeds.map((b) => new TextDecoder("latin1").decode(b));
  }
  seed(captured: Uint8Array, trailing: readonly Uint8Array[]): void {
    this.seeds.push(captured);
    this.events.push(`seed(${captured.byteLength} bytes)`);
    // Trailing live bytes are applied after the snapshot, in order — record
    // them as the same behavioral write events a renderer would emit.
    for (const chunk of trailing) this.write(chunk);
  }
  write(bytes: Uint8Array): void {
    this.events.push(`write(${bytes.byteLength}B)`);
    this.writes.push(bytes);
  }
  resize(cols: number, rows: number): void {
    this.events.push(`resize(${cols}x${rows})`);
  }
  clear(): void {
    this.events.push("clear");
  }
  isVisible(): boolean {
    return this.visible;
  }
  setVisible(v: boolean): void {
    this.visible = v;
  }
  dispose(): void {
    this.events.push("dispose");
  }
}

const PANE_ID = 7;

function readyTmuxClient(): FakeTmuxClient {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  return client;
}

function makeStream(
  opts: {
    client?: FakeTmuxClient;
    paneId?: number;
    capture?: string;
    state?: string;
  } = {},
): {
  client: FakeTmuxClient;
  stream: PaneStream;
} {
  const client = opts.client ?? readyTmuxClient();
  client.setExecuteResponse((cmd) => {
    if (cmd.startsWith("display-message"))
      return opts.state ?? seedCaptureFooter();
    return opts.capture ?? "";
  });
  const stream = new PaneStream({
    client,
    paneId: opts.paneId ?? PANE_ID,
  });
  return { client, stream };
}

// The pane prints `data` just after tmux begins its next capture's reply:
// behind that capture. (Bytes injected before it, tmux parsed into the grid
// before the capture ran.)
function printAfterNextBegin(client: FakeTmuxClient, data: Uint8Array): void {
  const once = (ev: { commandNumber: number }): void => {
    if (!client.commandNumbered(ev.commandNumber).includes("capture-pane"))
      return;
    client.off("begin", once);
    client.injectOutput(PANE_ID, data);
  };
  client.on("begin", once);
}

async function flushTicks(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

function attachTerminal(stream: PaneStream, term: Terminal): void {
  stream.attach({
    resize: (cols, rows) => term.resize(cols, rows),
    seed: (captured, trailing) => {
      term.write(captured);
      for (const chunk of trailing) term.write(chunk);
    },
    write: (chunk) => term.write(chunk),
  });
}

describe("PaneStream — live rendition across captures", () => {
  const bytes = new TextEncoder();

  it.each([
    {
      name: "a reset followed by later SGR",
      before: "\x1b[39m",
      after: "A\x1b[32mB",
      colors: [-1, 2],
    },
    {
      name: "an SGR split by the capture",
      before: "\x1b[3",
      after: "2mA",
      colors: [2],
    },
    {
      name: "an opaque DCS payload",
      before: "\x1bPtmux;\x1b\x1b[32m\x1b\\",
      after: "A",
      colors: [1],
    },
    {
      name: "a DCS split in the payload",
      before: "\x1bPz",
      after: "PAYLOAD\x1b\\A",
      colors: [1],
    },
    {
      name: "an OSC split in the payload",
      before: "\x1b]2;title",
      after: "tail\x07A",
      colors: [1],
    },
    {
      name: "an invalid DCS header followed by SGR",
      before: "\x1bP:q\x1b[32m",
      after: "A",
      colors: [2],
    },
    {
      name: "a cancelled DCS header before a reset",
      before: "\x1bP\x18\x1b[39m",
      after: "A",
      colors: [-1],
    },
    {
      name: "a zero-padded RGB selector",
      before: "\x1b[38;02;255;0;0m",
      after: "A",
      colors: [0xff0000],
    },
    {
      name: "an omitted indexed foreground resetting to the default",
      before: "\x1b[38;5m",
      after: "A",
      colors: [-1],
    },
    {
      name: "cursor save and restore with ignored parameters",
      before: "\x1b[1s\x1b[39m\x1b[2u",
      after: "A",
      colors: [1],
    },
    {
      name: "an overlong RGB colon parameter",
      before: "\x1b[38:2::1:2:3:4:5m",
      after: "A",
      colors: [1],
    },
    {
      name: "a CSI rejected for an overflowing parameter",
      before: "\x1b[32;2147483648m",
      after: "A",
      colors: [1],
    },
  ])(
    "uses the rendition at the matching begin ($name)",
    async ({ before, after, colors }) => {
      const { client, stream } = makeStream({
        capture: "\x1b[31;44mR",
        state: seedCaptureFooter({ cursor_x: 1, pane_height: 2 }),
      });
      const term = new Terminal({ allowProposedApi: true });
      try {
        attachTerminal(stream, term);
        await flushTicks();
        client.injectOutput(PANE_ID, bytes.encode("\x1b[31;44m"));
        const seed = stream.reseed();
        client.injectOutput(PANE_ID, bytes.encode(before));
        printAfterNextBegin(client, bytes.encode(after));
        await seed;
        await draw(term, "");

        const line = term.buffer.active.getLine(0);
        expect(line?.translateToString(true)).toBe(
          colors.length === 2 ? "RAB" : "RA",
        );
        expect(line?.getCell(0)?.getFgColor()).toBe(1);
        expect(
          colors.map((_, i) => line?.getCell(i + 1)?.getFgColor()),
        ).toEqual(colors);
        expect(line?.getCell(1)?.getBgColor()).toBe(4);
      } finally {
        stream.dispose();
        term.dispose();
      }
    },
  );

  it("rebuilds an idle alternate capture when a fresh renderer attaches", async () => {
    const { client, stream } = makeStream({
      capture: "MAIN",
      state: seedCaptureFooter({ cursor_x: 4, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    const fresh = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[31m\x1b[?1049h\x1b[32m"));
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 3,
            pane_height: 2,
            alternate_on: 1,
          });
        return cmd.includes("capture-pane") ? "\x1b[32mALT\n" : "";
      });
      await stream.reseed();
      const captures = client.capturePaneCount();
      stream.detach();
      attachTerminal(stream, fresh);
      await draw(fresh, "");
      expect(client.capturePaneCount()).toBe(captures);
      expect(fresh.buffer.active.type).toBe("alternate");

      client.injectOutput(PANE_ID, bytes.encode("\x1b[?1049lZ"));
      await draw(fresh, "");
      expect(fresh.buffer.active.getLine(0)?.getCell(0)?.getFgColor()).toBe(1);
    } finally {
      stream.dispose();
      term.dispose();
      fresh.dispose();
    }
  });

  it("uses the default when a cold alternate return pen is unobserved", async () => {
    const { client, stream } = makeStream({
      capture: "\x1b[31mALT",
      state: seedCaptureFooter({
        cursor_x: 3,
        pane_height: 2,
        alternate_on: 1,
      }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[32mG\x1b[?1049l"));
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 1,
            pane_height: 2,
            alternate_saved_x: 1,
          });
        return cmd.includes("capture-pane") ? "R\n" : "";
      });
      printAfterNextBegin(client, bytes.encode("Z"));
      await stream.reseed();
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("RZ");
      expect(line?.getCell(1)?.isFgDefault()).toBe(true);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it.each([
    { name: "an ignored request", before: "\x1b[?1049h", enabled: 0 },
    { name: "a changed option", before: "", enabled: 1 },
  ])("keeps the observed pen through $name", async ({ before, enabled }) => {
    const { client, stream } = makeStream({
      capture: "R",
      state: seedCaptureFooter({
        cursor_x: 1,
        pane_height: 2,
        "alternate-screen": enabled,
      }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode(before + "\x1b[31m"));
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 1,
            pane_height: 2,
            "alternate-screen": 0,
          });
        return cmd.includes("capture-pane") ? "R\n" : "";
      });
      printAfterNextBegin(client, bytes.encode("Z"));
      await stream.reseed();
      await draw(term, "");
      expect(term.buffer.active.type).toBe("normal");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("RZ");
      expect(line?.getCell(1)?.getFgColor()).toBe(1);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it.each([
    { afterRestore: "", expected: -1 },
    { afterRestore: "\x1b[0;32m", expected: 2 },
  ])(
    "reconciles a restore across an option change (foreground $expected)",
    async ({ afterRestore, expected }) => {
      const { client, stream } = makeStream({
        capture: "R",
        state: seedCaptureFooter({ cursor_x: 1, pane_height: 2 }),
      });
      const term = new Terminal({ allowProposedApi: true });
      try {
        attachTerminal(stream, term);
        await flushTicks();
        client.injectOutput(
          PANE_ID,
          bytes.encode("\x1b[31m\x1b[?1049h\x1b[?1049l\x1b[32m"),
        );
        client.setExecuteResponse((cmd) => {
          if (cmd.startsWith("display-message"))
            return seedCaptureFooter({
              cursor_x: 1,
              pane_height: 2,
              "alternate-screen": 0,
              alternate_saved_x: 1,
            });
          return cmd.includes("capture-pane") ? "R\n" : "";
        });
        client.injectOutput(
          PANE_ID,
          bytes.encode("\x1b[?1049l" + afterRestore),
        );
        printAfterNextBegin(client, bytes.encode("Z"));
        await stream.reseed();
        await draw(term, "");
        const line = term.buffer.active.getLine(0);
        expect(line?.translateToString(true)).toBe("RZ");
        expect(line?.getCell(1)?.getFgColor()).toBe(expected);
      } finally {
        stream.dispose();
        term.dispose();
      }
    },
  );

  it.each([
    {
      during: "live output",
      repaint: false,
      resumed: "\x1b[32mG",
      expected: 2,
    },
    { during: "a seeded DCS", repaint: true, resumed: "G", expected: -1 },
  ])(
    "recovers when a DCS expires during $during",
    async ({ repaint, resumed, expected }) => {
      const { client, stream } = makeStream({
        capture: "\x1b[31mR",
        state: seedCaptureFooter({ cursor_x: 1, pane_height: 2 }),
      });
      const term = new Terminal({ allowProposedApi: true });
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      try {
        attachTerminal(stream, term);
        await flushTicks();
        client.injectOutput(PANE_ID, bytes.encode("\x1b[31m\x1bPz"));
        if (repaint) await stream.reseed();
        const captures = client.capturePaneCount();
        client.setExecuteResponse((cmd) => {
          if (cmd.startsWith("display-message"))
            return seedCaptureFooter({ cursor_x: 2, pane_height: 2 });
          return cmd.includes("capture-pane")
            ? "\x1b[31mR\x1b[0m" + resumed + "\n"
            : "";
        });
        printAfterNextBegin(client, bytes.encode("Z"));
        now.mockReturnValue(5001);
        client.injectOutput(PANE_ID, bytes.encode(resumed));
        await flushTicks();
        await draw(term, "");
        expect(client.capturePaneCount()).toBe(captures + 1);
        const line = term.buffer.active.getLine(0);
        expect(line?.translateToString(true)).toBe("RGZ");
        expect(line?.getCell(2)?.getFgColor()).toBe(expected);
      } finally {
        stream.dispose();
        term.dispose();
        now.mockRestore();
      }
    },
  );

  it("keeps the ordinary main save when the captured alternate entry is cursorless", async () => {
    const { client, stream } = makeStream({
      state: seedCaptureFooter({ pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[31m\x1b7M"));
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 3,
            pane_height: 2,
            alternate_on: 1,
            alternate_saved_x: 0xffffffff,
          });
        return cmd.includes("capture-pane") ? "\x1b[32mALT\n" : "";
      });
      const seed = stream.reseed();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[?47h\x1b[32mALT"));
      printAfterNextBegin(client, bytes.encode("\x1b[?47l\x1b8Z"));
      await seed;
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("Z");
      expect(line?.getCell(0)?.getFgColor()).toBe(1);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it("restores tmux's independent ordinary save on repaint after alternate exit", async () => {
    const { client, stream } = makeStream({
      capture: "BASE",
      state: seedCaptureFooter({ cursor_x: 4, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(
        PANE_ID,
        bytes.encode("\x1b[31m\x1b7\x1b[32m\x1b[?1049h\x1b[?1049l"),
      );
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 4,
            pane_height: 2,
            alternate_saved_x: 4,
          });
        return cmd.includes("capture-pane") ? "BASE\n" : "";
      });
      printAfterNextBegin(client, bytes.encode("\x1b8Z"));
      await stream.reseed();
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("BASEZ");
      expect(line?.getCell(4)?.getFgColor()).toBe(1);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it("recreates the home save when a buffered RIS is covered by a capture", async () => {
    const { client, stream } = makeStream({
      state: seedCaptureFooter({ cursor_x: 10, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[31m\x1b7"));
      client.setExecuteResponse((cmd) =>
        cmd.startsWith("display-message")
          ? seedCaptureFooter({ pane_height: 2 })
          : "",
      );
      const seed = stream.reseed();
      client.injectOutput(PANE_ID, bytes.encode("\x1bc"));
      printAfterNextBegin(client, bytes.encode("\x1b8Z"));
      await seed;
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("Z");
      expect(line?.getCell(0)?.isFgDefault()).toBe(true);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it.each([false, true])(
    "keeps the program's saved rendition through repaint (buffered save: %s)",
    async (buffered) => {
      const { client, stream } = makeStream({
        capture: "BASE",
        state: seedCaptureFooter({ cursor_x: 4, pane_height: 2 }),
      });
      const term = new Terminal({ allowProposedApi: true });
      try {
        attachTerminal(stream, term);
        await flushTicks();
        const save = bytes.encode("\x1b[31m\x1b7\x1b[32m");
        client.injectOutput(
          PANE_ID,
          buffered ? bytes.encode("\x1b[33m\x1b7") : save,
        );
        printAfterNextBegin(client, bytes.encode("\x1b8Z"));
        const seed = stream.reseed();
        if (buffered) client.injectOutput(PANE_ID, save);
        await seed;
        await draw(term, "");
        const line = term.buffer.active.getLine(0);
        expect(line?.translateToString(true)).toBe("BASEZ");
        expect(line?.getCell(4)?.getFgColor()).toBe(1);
      } finally {
        stream.dispose();
        term.dispose();
      }
    },
  );

  it("preserves the alternate return pen across a terminal reset", async () => {
    const { client, stream } = makeStream({
      capture: "BASE",
      state: seedCaptureFooter({ cursor_x: 4, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(
        PANE_ID,
        bytes.encode("\x1b[31m\x1b[?1049h\x1bc\x1b[32m"),
      );
      await draw(term, "");
      expect(term.buffer.active.type).toBe("normal");
      client.setExecuteResponse((cmd) => {
        if (cmd.startsWith("display-message"))
          return seedCaptureFooter({
            cursor_x: 3,
            pane_height: 2,
            alternate_on: 1,
          });
        return cmd.includes("capture-pane") ? "\x1b[32mALT\n" : "";
      });
      printAfterNextBegin(client, bytes.encode("A"));
      await stream.reseed();
      await draw(term, "");
      expect(term.buffer.active.type).toBe("alternate");
      expect(term.buffer.active.getLine(0)?.getCell(3)?.getFgColor()).toBe(2);

      client.injectOutput(PANE_ID, bytes.encode("\x1b[?1049lZ"));
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("Z");
      expect(line?.getCell(0)?.getFgColor()).toBe(1);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it.each([false, true])(
    "restores the main rendition after a buffered alternate enter (re-entry: %s)",
    async (reenter) => {
      const { client, stream } = makeStream({
        capture: "BASE",
        state: seedCaptureFooter({ cursor_x: 4, pane_height: 2 }),
      });
      const term = new Terminal({ allowProposedApi: true });
      try {
        attachTerminal(stream, term);
        await flushTicks();
        if (reenter) {
          client.injectOutput(
            PANE_ID,
            bytes.encode("\x1b[31m\x1b[?1049h\x1b[34mOLD"),
          );
          await draw(term, "");
        }
        client.setExecuteResponse((cmd) => {
          if (cmd.startsWith("display-message"))
            return seedCaptureFooter({
              cursor_x: 3,
              pane_height: 2,
              alternate_on: 1,
            });
          return cmd.includes("capture-pane") ? "\x1b[32mALT\n" : "";
        });
        const seed = stream.reseed();
        client.injectOutput(
          PANE_ID,
          bytes.encode(
            (reenter ? "\x1b[?1049l\x1b[35m" : "\x1b[31m") +
              "\x1b[?1049h\x1b[32mALT",
          ),
        );
        printAfterNextBegin(client, bytes.encode("\x1b[?1049lZ"));
        await seed;
        await draw(term, "");
        expect(term.buffer.active.type).toBe("normal");
        const line = term.buffer.active.getLine(0);
        expect(line?.translateToString(true)).toBe("BASEZ");
        expect(line?.getCell(4)?.getFgColor()).toBe(reenter ? 5 : 1);
      } finally {
        stream.dispose();
        term.dispose();
      }
    },
  );

  it("discards an earlier rendition across a known output gap", async () => {
    const { client, stream } = makeStream({
      capture: "\x1b[31mR",
      state: seedCaptureFooter({ cursor_x: 1, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[31m\x1b7\x1b[31m"));
      client.injectGap(PANE_ID);
      printAfterNextBegin(client, bytes.encode("\x1b8A"));
      client.injectOutput(PANE_ID, bytes.encode("\x00"));
      await flushTicks();
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("RA");
      expect(line?.getCell(0)?.getFgColor()).toBe(1);
      expect(line?.getCell(1)?.isFgDefault()).toBe(true);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it("finishes a snapshot-only repaint across a gap in its resize callback", async () => {
    const { client, stream } = makeStream({ capture: "snapshot" });
    const seed = vi.fn();
    try {
      stream.attach(
        {
          resize: () => client.injectGap(PANE_ID),
          seed,
          write: vi.fn(),
        },
        true,
      );
      await flushTicks();
      expect(seed).toHaveBeenCalledOnce();
      expect(stream.state).toBe("live");
    } finally {
      stream.dispose();
    }
  });

  it("keeps the observed rendition when a failed capture is retried", async () => {
    const { client, stream } = makeStream({
      capture: "\x1b[31mR",
      state: seedCaptureFooter({ cursor_x: 1, pane_height: 2 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      attachTerminal(stream, term);
      await flushTicks();
      client.injectOutput(PANE_ID, bytes.encode("\x1b[31m"));
      client.setExecuteFailure((cmd) =>
        cmd.includes("capture-pane") ? tmuxError("temporary refusal") : null,
      );
      await stream.reseed();
      expect(stream.lastError?.phase).toBe("seed");

      client.setExecuteFailure(() => null);
      printAfterNextBegin(client, bytes.encode("A"));
      await stream.reseed();
      await draw(term, "");
      const line = term.buffer.active.getLine(0);
      expect(line?.translateToString(true)).toBe("RA");
      expect(line?.getCell(1)?.getFgColor()).toBe(1);
      expect(stream.lastError).toBeNull();
    } finally {
      stream.dispose();
      term.dispose();
    }
  });
});

describe("PaneStream — state machine", () => {
  it("starts in 'idle'", () => {
    const { stream } = makeStream();
    expect(stream.state).toBe("idle");
  });

  it("attach() → 'seeding' → 'live' (synchronous transition after seed resolves)", async () => {
    const { stream } = makeStream();
    const sink = new RecordingSink();
    const states: string[] = [];
    stream.on("state-changed", (s) => states.push(s));
    stream.attach(sink);
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(states).toEqual(["seeding", "live"]);
  });

  it("seed() drains buffered live bytes BEFORE flipping to live", async () => {
    const { client, stream } = makeStream();
    const sink = new RecordingSink();
    stream.attach(sink);
    // TWO chunks the pane prints after the capture ran.
    printAfterNextBegin(client, new Uint8Array([0x41]));
    printAfterNextBegin(client, new Uint8Array([0x42]));
    await flushTicks();
    // Sink received: seed first, then the buffered writes in order.
    const order = sink.events.filter(
      (e) => e.startsWith("seed") || e.startsWith("write"),
    );
    expect(order[0]).toMatch(/^seed/);
    expect(order[1]).toBe("write(1B)");
    expect(order[2]).toBe("write(1B)");
    expect(sink.writes.map((w) => w[0])).toEqual([0x41, 0x42]);
  });

  it("detach() → 'detached'; attach() again replays the cached seed without a fresh capture-pane", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    const sink1 = new RecordingSink();
    stream.attach(sink1);
    await flushTicks();
    expect(client.capturePaneCount()).toBe(1);
    expect(sink1.events.some((e) => e.startsWith("seed"))).toBe(true);

    stream.detach();
    expect(stream.state).toBe("detached");

    // Gate #4 contract: re-attach hands the new sink the cached seed
    // payload synchronously, no tmux round-trip.
    const sink2 = new RecordingSink();
    stream.attach(sink2);
    expect(stream.state).toBe("live"); // synchronous transition
    expect(client.capturePaneCount()).toBe(1); // no new capture
    expect(sink2.events.some((e) => e.startsWith("seed"))).toBe(true);
  });

  it("output arriving while detached invalidates the cached seed", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    const sink1 = new RecordingSink();
    stream.attach(sink1);
    await flushTicks();
    expect(client.capturePaneCount()).toBe(1);

    stream.detach();
    expect(stream.state).toBe("detached");

    // Bytes arrive for our pane while detached. PaneStream cannot buffer
    // them (would blow gate-3 memory budgets), but it can — and must —
    // mark the cached seed as stale so the next attach issues a fresh
    // capture-pane instead of painting a screen that's missing the
    // intervening output.
    client.injectOutput(7, new Uint8Array([0x41, 0x42]));

    const sink2 = new RecordingSink();
    stream.attach(sink2);
    expect(stream.state).toBe("seeding"); // slow path, not the cached fast path
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(2);
  });

  it("output a live sink received invalidates the cached seed", async () => {
    // The cache is the pane's picture as of its capture; a live byte moves
    // the pane past it, so a later sink must not be handed the older screen.
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    await flushTicks();
    client.injectOutput(7, new Uint8Array([0x41]));
    stream.detach();

    stream.attach(new RecordingSink());
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
  });

  it("bytes the pane printed before the capture's begin are not drawn again", async () => {
    // tmux parsed them into the grid before it ran the capture: the snapshot
    // holds them, however late they reach the client.
    const { client, stream } = makeStream({ capture: "first-screen" });
    const sink = new RecordingSink();
    stream.attach(sink);
    client.injectOutput(PANE_ID, new Uint8Array([0x41]));
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(sink.seedTexts).toHaveLength(1);
    expect(sink.writes).toHaveLength(0);
  });

  it("a seed whose capture was followed by trailing bytes is not cached", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    printAfterNextBegin(client, new Uint8Array([0x41]));
    await flushTicks();
    expect(stream.state).toBe("live");
    stream.detach();

    stream.attach(new RecordingSink());
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
  });

  it("a capture that resolves with no sink and bytes behind it is not cached", async () => {
    // The bytes postdate the snapshot, so it is already behind the pane.
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    stream.detach();
    printAfterNextBegin(client, new Uint8Array([0x41]));
    await flushTicks();

    stream.attach(new RecordingSink());
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
  });

  it("a sink re-attaching mid-capture is seeded with the snapshot, then exactly the bytes after its begin", async () => {
    // StrictMode's mount→cleanup→mount on a printing pane, synchronous: one
    // capture, and the bytes from before the detach are cut at the begin.
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    client.injectOutput(PANE_ID, new Uint8Array([0x41]));
    stream.detach();
    const sink = new RecordingSink();
    stream.attach(sink);
    printAfterNextBegin(client, new Uint8Array([0x42]));
    await flushTicks();

    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(1);
    expect(sink.seedTexts).toHaveLength(1);
    expect(sink.writes.map((w) => [...w])).toEqual([[0x42]]);
  });

  it("a sink attaching while a capture is in flight waits for it rather than replaying the older cache", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    await flushTicks();
    void stream.reseed(); // cache still set; a capture is now in flight
    stream.detach();

    const sink = new RecordingSink();
    stream.attach(sink);
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(sink.seedTexts).toHaveLength(1);
    expect(client.capturePaneCount()).toBe(2);
  });

  it("a failed capture hands over no seed; the bytes behind it arrive as writes", async () => {
    // A failed capture is no picture of the pane: seeding it would replace
    // what the sink shows with a blank one.
    const { client, stream } = makeStream();
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane") ? tmuxError("capture failed") : null,
    );
    const sink = new RecordingSink();
    stream.attach(sink);
    client.injectOutput(7, new Uint8Array([0x41]));
    await flushTicks();

    expect(stream.state).toBe("live");
    expect(sink.events).toEqual(["write(1B)"]);
  });

  it("a state reply with no size fails the capture as a malformed reply", async () => {
    // The capture's own size is the only size a seed is drawn at, so a reply
    // without one is no picture: the bytes go out as writes and the reply is
    // reported, then the next well-formed capture draws and clears it.
    const truncated = "0\t0\t0\t1\t0\t0\t0\t1\t0\t24\t0\t0\t23\t"; // pane_width missing
    const { client, stream } = makeStream({ state: `0\t${truncated}` });
    const sink = new RecordingSink();
    stream.attach(sink);
    client.injectOutput(PANE_ID, new Uint8Array([0x41]));
    await flushTicks();

    expect(stream.state).toBe("live");
    expect(sink.events).toEqual(["write(1B)"]);
    const cause = stream.lastError?.cause;
    expect(stream.lastError?.phase).toBe("seed");
    expect(cause).toBeInstanceOf(TmuxReplyFormatError);
    expect(cause).toMatchObject({ output: [truncated] });
    expect((cause as TmuxReplyFormatError).command).toContain("capture-pane");

    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? seedCaptureFooter() : "hello",
    );
    void stream.reseed();
    await flushTicks();
    expect(sink.seedTexts).toHaveLength(1);
    expect(stream.lastError).toBeNull();
  });

  it("reports an unframed row in a framed seed and accepts the next complete picture", async () => {
    const state = seedCaptureFooter({ pane_height: 2 }, true);
    const { client, stream } = makeStream({
      state,
      capture: "- %end\nunframed",
    });
    const sink = new RecordingSink();
    stream.attach(sink);
    try {
      await flushTicks();
      expect(sink.seedTexts).toEqual([]);
      expect(stream.lastError?.cause).toBeInstanceOf(TmuxReplyFormatError);
      client.setExecuteResponse((cmd) =>
        cmd.startsWith("display-message") ? state : "- %end\n- ",
      );
      await stream.reseed();
      expect(sink.seedTexts).toHaveLength(1);
      expect(sink.seedTexts[0]).toContain("%end");
      expect(stream.lastError).toBeNull();
    } finally {
      stream.dispose();
    }
  });

  it("a failed seed is NOT cached; the next attach retries capture-pane", async () => {
    const { client, stream } = makeStream();
    // Make execute() reject so the seed Promise.all throws.
    client.setExecuteResponse(() => {
      throw new Error("simulated capture failure");
    });

    const sink1 = new RecordingSink();
    stream.attach(sink1);
    await flushTicks();
    // State still flips to live (better than wedging), but with no seed.
    expect(stream.state).toBe("live");
    stream.detach();

    // Now wire a working capture, re-attach. The cache must be empty so
    // attach takes the slow path and recovers.
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? seedCaptureFooter() : "recovered",
    );
    const baselineCaptures = client.capturePaneCount();

    const sink2 = new RecordingSink();
    stream.attach(sink2);
    expect(stream.state).toBe("seeding"); // slow path proves cache was empty
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBeGreaterThan(baselineCaptures);
  });

  it("'reconnected' invalidates the cached seed; the next attach re-issues capture-pane", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    const sink1 = new RecordingSink();
    stream.attach(sink1);
    await flushTicks();
    expect(client.capturePaneCount()).toBe(1);
    stream.detach();

    // Drive a reconnect — PaneStream's onReconnected drops the cached seed.
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });

    const sink2 = new RecordingSink();
    stream.attach(sink2);
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(2); // fresh capture after reconnect
  });

  it("capture-pane trailing newline does not produce a trailing line feed in the seed text", async () => {
    // capture-pane -p always appends a trailing \n after the last row. The
    // parser splits on \n, producing a spurious "" tail. Joining with that
    // element emits a trailing line feed that scrolls xterm up one line, putting
    // the subsequent CUP one row too low. Stripping the trailer is the fix;
    // this test locks it in place.
    // A two-row pane: the trailer kept would make the seed three rows.
    const { stream } = makeStream({
      capture: "row-0\nrow-1\n",
      state: seedCaptureFooter({ pane_height: 2 }),
    });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(sink.seedTexts).toHaveLength(1);
    const drawn = await drawnSeed(sink.seeds[0] ?? new Uint8Array(), {
      cols: 80,
      rows: 2,
    });
    expect(drawn.rows).toEqual(["row-0", "row-1"]);
    expect(drawn.cursor).toEqual({ col: 0, row: 0 });
  });

  it("normalizes the seed to exactly pane_height rows so the cursor aligns", async () => {
    // Regression: tmux's capture-pane elides trailing blank rows, and the
    // boundary between a real blank bottom row and the trailing-\n artifact is
    // ambiguous. A short seed leaves xterm's bottom-anchored viewport pulling
    // a scrollback row into view, rendering the cursor one row above its true
    // position. PaneStream pads trailing blank rows back up to the true grid
    // height (history rows + pane_height) so the visible screen is exactly
    // pane_height rows. The state line's pane_height and history_size give
    // the rows: here 8, no scrollback, cursor on visible row 1.
    const { stream } = makeStream({
      capture: "AA\nBB", // two content rows; trailing 6 blanks elided by tmux
      state: seedCaptureFooter({ pane_height: 8, cursor_y: 1 }),
    });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(stream.state).toBe("live");
    // The seed must carry exactly 8 rows — AA, BB, then 6 padded blank rows
    // (rows 2–7). The row COUNT is the invariant the cursor alignment needs:
    // drawn into an 8-row terminal, nothing scrolls into the scrollback.
    const drawn = await drawnSeed(sink.seeds[0] ?? new Uint8Array(), {
      cols: 80,
      rows: 8,
    });
    expect(drawn.rows).toEqual(["AA", "BB", "", "", "", "", "", ""]);
    expect(drawn.cursor).toEqual({ col: 0, row: 1 });
  });

  it("draws a main-screen capture when the renderer starts in alternate", async () => {
    const { stream } = makeStream({
      capture: "row-0\nrow-1",
      state: seedCaptureFooter({ pane_height: 3 }),
    });
    const term = new Terminal({ allowProposedApi: true });
    try {
      await draw(term, "\x1b[?1049h\x1bPz");
      expect(term.buffer.active.type).toBe("alternate");
      attachTerminal(stream, term);
      await flushTicks();
      await draw(term, "");
      expect(stream.state).toBe("live");
      expect(term.buffer.active.type).toBe("normal");
      expect(rowsOf(term)).toEqual(["row-0", "row-1", ""]);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it("restores main from the first normal report, and watches another alternate capture", async () => {
    const client = readyTmuxClient();
    const target = `%${PANE_ID}`;
    let alternate = true;
    client.setExecuteResponse((cmd) => {
      if (cmd.startsWith("display-message"))
        return seedCaptureFooter({
          pane_height: 2,
          alternate_on: alternate ? 1 : 0,
        });
      if (cmd.includes("capture-pane"))
        return alternate ? "ALT\n" : "RESTORED\n";
      return "";
    });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const sink = new RecordingSink();
    try {
      stream.attach(sink);
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("ALT");
      const first = client.subscriptionNamed("%*");

      // The first sample was Normal, while a pending capture finds the pane
      // back in Alternate. That picture needs a new first sample of its own.
      const inFlight = stream.reseed();
      client.injectSubscriptionChanged(first, PANE_ID, paneReport(80, 2));
      await inFlight;
      await flushTicks();
      const next = client.subscriptionNamed("%*");
      expect(next).not.toBe(first);
      expect(client.held().subscriptions).not.toContain(first);
      alternate = false;
      client.injectSubscriptionChanged(next, PANE_ID, paneReport(80, 2));
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("RESTORED");
      expect(stream.lastError).toBeNull();
      expect(client.held().subscriptions).toEqual([
        client.subscriptionNamed(target),
      ]);

      // Closing an alternate view retires its observation before any sample.
      alternate = true;
      await stream.reseed();
      // An output gap invalidates the existing normal buffer for this view.
      client.injectGap(PANE_ID);
      client.injectOutput(PANE_ID, new Uint8Array([0]));
      await flushTicks();
      expect(client.held().subscriptions).toEqual([
        client.subscriptionNamed("%*"),
      ]);
    } finally {
      stream.dispose();
    }
    expect(client.held().subscriptions).toEqual([]);
  });

  it("keeps the live main cursor and foreground across a same-size alternate seed", async () => {
    const client = readyTmuxClient();
    let alternate = false;
    client.setExecuteResponse((command) => {
      if (command.startsWith("display-message"))
        return seedCaptureFooter({
          pane_height: 2,
          alternate_on: Number(alternate),
        });
      return command.includes("capture-pane")
        ? alternate
          ? "ALT\n"
          : "BASE\n"
        : "";
    });
    const term = new Terminal({ allowProposedApi: true });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const bytes = new TextEncoder();
    try {
      stream.attach({
        resize: (cols, rows) => term.resize(cols, rows),
        seed: (captured, trailing) => {
          term.write(captured);
          for (const chunk of trailing) term.write(chunk);
        },
        write: (chunk) => term.write(chunk),
      });
      await flushTicks();
      client.injectOutput(
        PANE_ID,
        bytes.encode("\x1b[1;5H\x1b[31m\x1b[?1049h"),
      );
      alternate = true;
      await stream.reseed();
      await draw(term, "");
      expect(term.buffer.active.type).toBe("alternate");
      client.injectOutput(PANE_ID, bytes.encode("\x1b[?1049lZ"));
      await draw(term, "");
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe(
        "BASEZ",
      );
      expect(term.buffer.active.getLine(0)?.getCell(4)?.getFgColor()).toBe(1);
      expect(client.held().subscriptions).toEqual([
        client.subscriptionNamed(`%${PANE_ID}`),
      ]);
    } finally {
      stream.dispose();
      term.dispose();
    }
  });

  it("retakes the main screen after pre-capture output delivered by a seeding listener", async () => {
    const client = readyTmuxClient();
    let alternate = false;
    let main = "OLD";
    client.setExecuteResponse((cmd) => {
      if (cmd.startsWith("display-message"))
        return seedCaptureFooter({
          pane_height: 2,
          alternate_on: Number(alternate),
        });
      return cmd.includes("capture-pane")
        ? `${alternate ? "ALT" : main}\n`
        : "";
    });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const sink = new RecordingSink();
    try {
      stream.attach(sink);
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("OLD");
      const stop = stream.on("state-changed", (state) => {
        if (state !== "seeding") return;
        main = "EDITED";
        alternate = true;
        client.injectOutput(
          PANE_ID,
          new TextEncoder().encode("EDITED\x1b[?1049h"),
        );
      });
      await stream.reseed();
      stop();
      expect(sink.seedTexts.at(-1)).toContain("ALT");
      alternate = false;
      client.injectSubscriptionChanged(
        client.subscriptionNamed("%*"),
        PANE_ID,
        paneReport(80, 2),
      );
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("EDITED");
      expect(sink.writes).toEqual([]);
    } finally {
      stream.dispose();
    }
  });

  it("recovers a retained main screen after a reconnect interrupts widening the watch", async () => {
    const client = readyTmuxClient();
    let alternate = true;
    client.setExecuteResponse((cmd) => {
      if (cmd.startsWith("display-message"))
        return seedCaptureFooter({
          pane_height: 2,
          alternate_on: Number(alternate),
          pane_dead: Number(!alternate),
        });
      return cmd.includes("capture-pane")
        ? alternate
          ? "ALT\n"
          : "RETAINED\n"
        : "";
    });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const pending = deferred<Awaited<ReturnType<typeof client.subscribeRaw>>>();
    const subscribe = vi
      .spyOn(client, "subscribeRaw")
      .mockReturnValueOnce(pending.promise);
    const sink = new RecordingSink();
    try {
      stream.attach(sink);
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("ALT");
      expect(subscribe.mock.calls[0]?.[1]).toBe("%*");

      client.setConnectionState({ status: "reconnecting", attempt: 1 });
      client.setConnectionState({ status: "ready" });
      pending.reject(new TransportClosedError("first connection closed"));
      await flushTicks();
      expect(subscribe.mock.calls.map(([, target]) => target)).toEqual([
        "%*",
        "%*",
      ]);
      alternate = false;
      const recovery = client.subscriptionNamed("%*");
      client.injectSubscriptionChanged(
        recovery,
        PANE_ID,
        paneReport(80, 2, SEED_PANE_PID, { dead: true }),
      );
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("RETAINED");
      expect(stream.lastError).toBeNull();
      expect(client.held().subscriptions).toEqual([
        client.subscriptionNamed(`%${PANE_ID}`),
      ]);
    } finally {
      stream.dispose();
    }
  });

  it("keeps a handback refusal visible until pane-only reporting recovers", async () => {
    const client = readyTmuxClient();
    let alternate = true;
    let width = 80;
    client.setExecuteResponse((cmd) => {
      if (cmd.startsWith("display-message"))
        return seedCaptureFooter({
          pane_height: 2,
          pane_width: width,
          alternate_on: Number(alternate),
        });
      return cmd.includes("capture-pane")
        ? alternate
          ? "ALT\n"
          : "MAIN\n"
        : "";
    });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const sink = new RecordingSink();
    try {
      stream.attach(sink);
      await flushTicks();
      const wildcard = client.subscriptionNamed("%*");
      const refusal = new BridgeError(
        "BRIDGE_RATE_LIMITED",
        "pane watch was not dispatched",
      );
      vi.spyOn(client, "subscribeRaw").mockRejectedValueOnce(refusal);
      alternate = false;
      client.injectSubscriptionChanged(wildcard, PANE_ID, paneReport(width, 2));
      await flushTicks();
      expect(sink.seedTexts.at(-1)).toContain("MAIN");
      expect(stream.lastError?.cause).toBe(refusal);

      width = 81;
      client.injectSubscriptionChanged(wildcard, PANE_ID, paneReport(width, 2));
      await flushTicks();
      expect(sink.events).toContain("resize(81x2)");
      expect(stream.lastError?.cause).toBe(refusal);

      client.setConnectionState({ status: "reconnecting", attempt: 1 });
      client.setConnectionState({ status: "ready" });
      await flushTicks();
      const narrow = client.subscriptionNamed(`%${PANE_ID}`);
      expect(client.held().subscriptions).toEqual([narrow]);
      client.injectSubscriptionChanged(narrow, PANE_ID, paneReport(width, 2));
      expect(stream.lastError).toBeNull();
    } finally {
      stream.dispose();
    }
  });

  it("dispose() → 'disposed' and is idempotent", () => {
    const { stream } = makeStream();
    stream.dispose();
    expect(stream.state).toBe("disposed");
    stream.dispose(); // no throw
    expect(stream.state).toBe("disposed");
  });

  it("attach during in-flight seed coalesces — second attach reuses the same capture-pane", async () => {
    // Models the React StrictMode mount→cleanup→remount sequence: the
    // second attach lands BEFORE the first capture-pane resolves. PaneStream
    // must not issue a second RPC.
    const { client, stream } = makeStream({ capture: "scrollback" });
    const sink1 = new RecordingSink();
    const sink2 = new RecordingSink();

    stream.attach(sink1);
    expect(stream.state).toBe("seeding");
    expect(client.capturePaneCount()).toBe(1);

    // Detach before the seed RPC resolves — its setTimeout(0) hasn't fired yet.
    stream.detach();
    expect(stream.state).toBe("detached");

    // Re-attach with a different sink. PaneStream must NOT issue a second
    // capture-pane: the in-flight one will pick up `this.sink` when it
    // resolves and seed sink2 directly.
    stream.attach(sink2);
    expect(stream.state).toBe("seeding");
    expect(client.capturePaneCount()).toBe(1); // still 1 — coalesced

    await flushTicks();
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(1);
    // sink1 was orphaned by detach() before the seed resolved; only sink2
    // ever received the snapshot.
    expect(sink1.events.filter((e) => e.startsWith("seed("))).toHaveLength(0);
    expect(sink2.events.filter((e) => e.startsWith("seed("))).toHaveLength(1);
  });

  it("dispose() during seeding cleans up without flipping to live", async () => {
    const { stream } = makeStream();
    const sink = new RecordingSink();
    stream.attach(sink);
    expect(stream.state).toBe("seeding");
    stream.dispose();
    await flushTicks();
    expect(stream.state).toBe("disposed");
    // Sink must NOT have been seeded after dispose.
    expect(sink.events.some((e) => e.startsWith("seed"))).toBe(false);
  });

  it("a capture the pane changed under is retaken, and the retake draws only the bytes after its own begin", async () => {
    // The pane prints a fresh byte as tmux begins each reply. Every byte
    // before the retake's begin is in the retake's snapshot; drawing any of
    // them again would double it on screen.
    const { client, stream } = makeStream({ capture: "second-screen" });
    client.setBeginAnnounced("in-execute");
    const printed: number[] = [];
    client.on("begin", () => {
      const byte = 0x41 + printed.length;
      printed.push(byte);
      client.injectOutput(PANE_ID, new Uint8Array([byte]));
    });
    const sink = new RecordingSink();
    stream.attach(sink);
    // tmux resumed the pane after the capture in flight ran: `%continue`
    // after its `%begin`.
    client.injectNotification({ type: "continue", paneId: PANE_ID });

    await flushTicks(8);
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(2);
    expect(sink.seedTexts).toHaveLength(1);
    expect(sink.writes.map((w) => [...w])).toEqual([[printed.at(-1)]]);
  });

  it("a capture whose begin follows a %continue holds the pane whole: one capture", async () => {
    // A stream's own attachment continues a paused pane, so the `%continue`
    // reaches it while its first capture is in flight, ahead of that
    // capture's `%begin`: tmux ran the capture after resuming the pane.
    const { client, stream } = makeStream({ capture: "hello" });
    const sink = new RecordingSink();
    stream.attach(sink);
    client.injectNotification({ type: "continue", paneId: PANE_ID });

    await flushTicks(8);
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(1);
    expect(sink.seedTexts).toHaveLength(1);
    stream.dispose();
  });

  it("seeds over a connection that announces the reply's begin inside execute()", async () => {
    const client = readyTmuxClient();
    client.setBeginAnnounced("in-execute");
    const { stream } = makeStream({ client, capture: "first-screen" });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(stream.lastError).toBeNull();
    expect(sink.seedTexts).toHaveLength(1);
  });

  it("a reply that outruns its begin fails the seed loudly and goes live with every buffered byte", async () => {
    const client = readyTmuxClient();
    client.setBeginAnnounced("never");
    const { stream } = makeStream({ client, capture: "first-screen" });
    const sink = new RecordingSink();
    stream.attach(sink);
    client.injectOutput(PANE_ID, new Uint8Array([0x41]));
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(stream.lastError).toMatchObject({
      phase: "seed",
      cause: { message: expect.stringMatching(/resolved before its %begin/) },
    });
    expect(sink.seedTexts).toHaveLength(0);
    expect(sink.writes.map((w) => [...w])).toEqual([[0x41]]);
  });

  it("dispose mid-capture settles the capture and reports nothing", async () => {
    const { stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    await flushTicks();
    const reseed = stream.reseed();
    stream.dispose();
    await reseed;
    expect(stream.lastError).toBeNull();
  });
});
describe("sendKeyBytes", () => {
  it("returns null for empty text or bytes without executing a command", async () => {
    const client = readyTmuxClient();
    const seen: string[] = [];
    client.setExecuteResponse((cmd) => {
      seen.push(cmd);
      return "";
    });
    await expect(sendKeys(client, PANE_ID, "")).resolves.toBeNull();
    await expect(
      sendKeyBytes(client, PANE_ID, new Uint8Array()),
    ).resolves.toBeNull();
    expect(() => sendKeys(client, -1, "")).toThrow(RangeError);
    expect(seen).toEqual([]);
  });

  it("sendKeys forwards the FULL encoded wire — no trailing-char truncation", async () => {
    // Regression: a prior version called `client.execute(wire.slice(0, -1))`,
    // believing the encoder appended a trailing LF to strip. encodeSendKeys
    // emits NO trailing LF (execute() is the sole LF-terminator), so the slice
    // dropped the final HEX DIGIT — turning "A" (send-keys … 41) into … 4,
    // i.e. byte 0x04 (Ctrl-D). Every keystroke's last byte was corrupted into a
    // stray control code; against a shell that exits on EOF this killed the
    // session outright. Assert the exact, untruncated wire reaches execute().
    const client = readyTmuxClient();
    const seen: string[] = [];
    client.setExecuteResponse((cmd) => {
      seen.push(cmd);
      return cmd.startsWith("display-message") ? seedCaptureFooter() : "";
    });
    await expect(
      sendKeyBytes(client, PANE_ID, new Uint8Array([0x41])),
    ).resolves.toMatchObject({ commandNumber: 1, success: true });
    expect(seen.find((c) => c.startsWith("send-keys"))).toBe(
      `send-keys -H -t '%${PANE_ID}' 41`,
    );
  });
});

describe("PaneStream — paneId filter & dataflow", () => {
  it("ignores output for other panes (no sink writes, no activity bump)", async () => {
    const { client, stream } = makeStream();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    const baselineActivity = stream.activity.bytesSinceLastAttach;

    client.injectOutput(PANE_ID + 1, new Uint8Array([1, 2, 3, 4]));
    client.injectOutput(PANE_ID + 2, new Uint8Array([5, 6]));

    expect(sink.writes).toHaveLength(0);
    expect(stream.activity.bytesSinceLastAttach).toBe(baselineActivity);
  });

  it("forwards live bytes by reference (no copy in the live path)", async () => {
    const { client, stream } = makeStream();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    const buf = new Uint8Array([9, 8, 7]);
    client.injectOutput(PANE_ID, buf);
    expect(sink.writes[0]).toBe(buf);
  });
});

describe("PaneStream — activity counter coalescing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("emits 'activity-changed' at most once per throttle window", async () => {
    vi.useRealTimers();
    const { client, stream } = makeStream();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    const events: number[] = [];
    stream.on("activity-changed", (a) => events.push(a.bytesSinceLastAttach));
    // 10 byte injections inside the same throttle window.
    for (let i = 0; i < 10; i++) {
      client.injectOutput(PANE_ID, new Uint8Array([0x41]));
    }
    // Counter is updated synchronously even though the event hasn't fired.
    expect(stream.activity.bytesSinceLastAttach).toBe(10);
    // Wait past the 100ms default throttle window.
    await new Promise((r) => setTimeout(r, 150));
    // Exactly ONE activity-changed should have fired, with the final count.
    expect(events).toEqual([10]);
  });

  it("subsequent writes after the flush schedule a new flush", async () => {
    vi.useRealTimers();
    const { client, stream } = makeStream();
    stream.attach(new RecordingSink());
    await flushTicks();
    const events: number[] = [];
    stream.on("activity-changed", (a) => events.push(a.bytesSinceLastAttach));

    client.injectOutput(PANE_ID, new Uint8Array([1]));
    await new Promise((r) => setTimeout(r, 150));
    client.injectOutput(PANE_ID, new Uint8Array([1, 2]));
    await new Promise((r) => setTimeout(r, 150));

    expect(events).toEqual([1, 3]);
  });
});

// ---------------------------------------------------------------------------
// kwv.3 — subscribe/seed effect failures are observable, not blank screens.
// Both seams flow through client.execute(); the fake's setExecuteFailure knob
// scripts a rejection per command. reportError classifies by error CLASS: a
// live-tmux failure surfaces on the 'error' seam; a connection-gone failure is
// the quiet, reconnect-re-driven case.
// ---------------------------------------------------------------------------

describe("PaneStream — seam failure observability (kwv.3)", () => {
  it("a failed pane-size subscribe surfaces on lastError and the 'error' event", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      isSubscribe(cmd) ? tmuxError("no such pane") : null,
    );
    const errors: PaneStreamError[] = [];
    // The subscribe fires in the constructor; a listener attached synchronously
    // after construction still catches the async rejection, and lastError is
    // retained for a consumer that subscribes even later.
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.on("error", (e) => errors.push(e));
    await flushTicks();

    expect(stream.lastError?.phase).toBe("subscribe");
    expect(stream.lastError?.paneId).toBe(PANE_ID);
    expect(errors.map((e) => e.phase)).toEqual(["subscribe"]);
    stream.dispose();
  });

  it("a connection-gone subscribe failure stays quiet (reconnect re-drives it)", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      isSubscribe(cmd) ? new TransportClosedError("socket closed") : null,
    );
    const errors: PaneStreamError[] = [];
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.on("error", (e) => errors.push(e));
    await flushTicks();

    expect(stream.lastError).toBeNull();
    expect(errors).toEqual([]);
    stream.dispose();
  });

  it("reports a subscription send refusal while the connection stays ready", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      isSubscribe(cmd)
        ? new TransportSendError("transport refused the send")
        : null,
    );
    const errors: PaneStreamError[] = [];
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.on("error", (e) => errors.push(e));
    await flushTicks();

    expect(stream.lastError?.phase).toBe("subscribe");
    expect(errors.map((error) => error.phase)).toEqual(["subscribe"]);
    stream.dispose();
  });

  it("reports BRIDGE_CLOSED when a ready bridge refuses an upstream send", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      isSubscribe(cmd)
        ? new BridgeError("BRIDGE_CLOSED", "upstream send refused")
        : cmd.includes("capture-pane")
          ? new BridgeError("BRIDGE_TIMEOUT", "slow")
          : null,
    );
    const errors: PaneStreamError[] = [];
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.on("error", (e) => errors.push(e));
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(errors.map((e) => e.phase)).toEqual(["subscribe", "seed"]);
    stream.dispose();
  });

  it("dispose's unsubscribe is done when the name holds no subscription; a live tmux refusal surfaces", async () => {
    vi.useRealTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const isUnsubscribe = (cmd: string): boolean =>
        /^refresh-client -B '[^':]*'$/.test(cmd);
      const absent = readyTmuxClient();
      // An unsubscribe made during a reconnect reaches a bridge peer that
      // never held the name.
      absent.setExecuteFailure((cmd) =>
        isUnsubscribe(cmd)
          ? new BridgeError("BRIDGE_UNKNOWN_SUBSCRIPTION", "not owned")
          : null,
      );
      new PaneStream({ client: absent, paneId: PANE_ID }).dispose();

      // A dispose while the connection is down: the subscription went with it.
      const gone = readyTmuxClient();
      gone.setExecuteFailure((cmd) =>
        isUnsubscribe(cmd) ? new TransportClosedError("socket closed") : null,
      );
      new PaneStream({ client: gone, paneId: PANE_ID }).dispose();

      const refused = readyTmuxClient();
      const refusal = tmuxError("server exited unexpectedly");
      refused.setExecuteFailure((cmd) => (isUnsubscribe(cmd) ? refusal : null));
      new PaneStream({ client: refused, paneId: PANE_ID }).dispose();

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([refusal]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a delivered pane size clears an outstanding subscribe failure, announced once as a recovery", async () => {
    // The subscribe seam's recovery point: a subscription-changed carrying a
    // valid size proves the subscription is working, so lastError must clear.
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? seedCaptureFooter() : "",
    );
    client.setExecuteFailure((cmd) =>
      isSubscribe(cmd) ? tmuxError("no such pane") : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const recovered: string[] = [];
    stream.on("recovered", (phase) => recovered.push(phase));
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(stream.lastError?.phase).toBe("subscribe");
    // The seed worked with nothing outstanding for it: no recovery.
    expect(recovered).toEqual([]);

    // tmux later reports the pane size on the same subscription name.
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(80, 24));
    expect(stream.lastError).toBeNull();
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    expect(recovered).toEqual(["subscribe"]);
    stream.dispose();
  });

  it("a failed capture-pane seed surfaces on the 'error' seam yet the stream still goes live", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane") ? tmuxError("capture failed") : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const errors: PaneStreamError[] = [];
    stream.on("error", (e) => errors.push(e));
    stream.attach(new RecordingSink());
    await flushTicks();

    expect(errors.map((e) => e.phase)).toEqual(["seed"]);
    expect(stream.lastError?.phase).toBe("seed");
    // Still went live — live bytes must render, not wedge forever in 'seeding'.
    expect(stream.state).toBe("live");
    stream.dispose();
  });

  it("does not paint a failed capture receipt that contains valid-looking rows", async () => {
    const { client, stream } = makeStream({ capture: "DO NOT PAINT" });
    const execute = client.execute.bind(client);
    vi.spyOn(client, "execute").mockImplementation(async (cmd) => {
      const reply = await execute(cmd);
      return cmd.includes("capture-pane")
        ? { ...reply, success: false }
        : reply;
    });
    const sink = new RecordingSink();
    try {
      stream.attach(sink);
      await flushTicks();
      expect(sink.seedTexts).toEqual([]);
      expect(stream.lastError?.cause).toBeInstanceOf(TmuxCommandError);
    } finally {
      stream.dispose();
    }
  });

  it("a corrupted-terminator (TmuxProtocolError) seed failure also surfaces", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane")
        ? new TmuxProtocolError(1, "%end 2 3") // truncated guard terminator
        : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const errors: PaneStreamError[] = [];
    stream.on("error", (e) => errors.push(e));
    stream.attach(new RecordingSink());
    await flushTicks();

    expect(errors.map((e) => e.phase)).toEqual(["seed"]);
    expect(stream.state).toBe("live");
    stream.dispose();
  });

  it("a connection-gone seed failure stays quiet but still transitions to live", async () => {
    vi.useRealTimers();
    const client = readyTmuxClient();
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane")
        ? new TransportClosedError("socket closed")
        : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.on("error", () => {
      throw new Error("connection-gone seed failure must not surface");
    });
    stream.attach(new RecordingSink());
    await flushTicks();

    expect(stream.lastError).toBeNull();
    expect(stream.state).toBe("live");
    stream.dispose();
  });

  it("recovers after a transient seed failure: a later reseed paints the captured screen", async () => {
    vi.useRealTimers();
    let failCapture = true;
    const client = readyTmuxClient();
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message")
        ? seedCaptureFooter()
        : "recovered-screen",
    );
    client.setExecuteFailure((cmd) =>
      failCapture && cmd.includes("capture-pane")
        ? tmuxError("transient")
        : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(stream.lastError?.phase).toBe("seed");
    expect(stream.state).toBe("live");

    // The transient failure clears; a reseed now succeeds and paints the
    // screen. The failed seed was deliberately not cached, so the retry works.
    failCapture = false;
    await stream.reseed();
    await flushTicks();
    expect(sink.seedTexts.some((t) => t.includes("recovered-screen"))).toBe(
      true,
    );
    // The seed seam recovered, so the pull-model signal must stop reporting the
    // now-moot transient failure (no stale error stranded).
    expect(stream.lastError).toBeNull();
    stream.dispose();
  });

  it("a recovered seed does not mask a still-outstanding subscribe failure", async () => {
    // Two independent seams fail. lastError is per-phase, so recovering one must
    // not erase knowledge of the other — otherwise the epic's own silent
    // failure creeps back in through the pull model.
    vi.useRealTimers();
    let failCapture = true;
    const client = readyTmuxClient();
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? seedCaptureFooter() : "screen",
    );
    client.setExecuteFailure((cmd) => {
      // subscribe fails permanently (no pane geometry will ever arrive)...
      if (isSubscribe(cmd)) return tmuxError("no such pane");
      // ...seed fails only transiently.
      if (failCapture && cmd.includes("capture-pane")) {
        return tmuxError("transient");
      }
      return null;
    });
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.attach(new RecordingSink());
    await flushTicks();
    // Both surfaced; the most-recent (seed) is on top.
    expect(stream.lastError?.phase).toBe("seed");

    // Seed recovers via reseed — but the subscribe seam is still broken.
    failCapture = false;
    await stream.reseed();
    await flushTicks();
    expect(stream.lastError?.phase).toBe("subscribe");

    // dispose() drops the retained error chain.
    stream.dispose();
    expect(stream.lastError).toBeNull();
  });
});

describe("PaneStream — pane-size subscription lifecycle", () => {
  it("two streams of one pane keep separate subscriptions: disposing one leaves the other's", async () => {
    const client = readyTmuxClient();
    const a = new PaneStream({ client, paneId: PANE_ID });
    const nameA = client.subscriptionNamed(`%${PANE_ID}`);
    const b = new PaneStream({ client, paneId: PANE_ID });
    const nameB = client.subscriptionNamed(`%${PANE_ID}`);
    expect(nameA).not.toBe(nameB);

    const sink = new RecordingSink();
    b.attach(sink);
    a.dispose();
    await flushTicks();
    const unsubscribes = client
      .commands()
      .filter((c) => /^refresh-client -B '[^']*'$/.test(c));
    expect(unsubscribes).toEqual([`refresh-client -B '${nameA}'`]);

    // b still follows its pane's size.
    const captures = client.capturePaneCount();
    client.injectSubscriptionChanged(nameB, PANE_ID, paneReport(100, 30));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    b.dispose();
  });

  it("subscribes through the connection's subscription methods", () => {
    const client = readyTmuxClient();
    const spy = vi.spyOn(client, "subscribeRaw");
    const stream = new PaneStream({ client, paneId: PANE_ID });
    expect(spy).toHaveBeenCalledWith(
      client.subscriptionNamed(`%${PANE_ID}`),
      `%${PANE_ID}`,
      "#{pane_width}\t#{pane_height}\t#{pane_pid}\t#{alternate_on}\t#{pane_dead}\t",
    );
    stream.dispose();
  });

  it("obtains a fresh report registration after reconnecting", async () => {
    const client = readyTmuxClient();
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const target = `%${PANE_ID}`;
    const first = client.subscriptionNamed(target);
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    const next = client.subscriptionNamed(target);
    expect(next).not.toBe(first);
    expect(client.held().subscriptions).toEqual([next]);
    stream.dispose();
    await flushTicks();
  });
});

describe("PaneStream — floods (pause/continue)", () => {
  it("a paused pane reads as seeding until continue, then reseeds once", async () => {
    const { client, stream } = makeStream({ capture: "hello" });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(stream.state).toBe("live");
    const captures = client.capturePaneCount();

    client.injectNotification({ type: "pause", paneId: PANE_ID });
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures);

    client.injectNotification({ type: "continue", paneId: PANE_ID });
    expect(stream.state).toBe("seeding");
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(stream.state).toBe("live");
    expect(sink.seedTexts).toHaveLength(2);
    stream.dispose();
  });

  it("a capture that lands while the pane is paused stays seeding; continue reseeds", async () => {
    const { client, stream } = makeStream({ capture: "hello" });
    const sink = new RecordingSink();
    stream.attach(sink);
    // The arrival capture is in flight when tmux pauses the pane.
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    await flushTicks();
    expect(stream.state).toBe("seeding");
    expect(sink.seedTexts).toHaveLength(0);
    const captures = client.capturePaneCount();

    client.injectNotification({ type: "continue", paneId: PANE_ID });
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(stream.state).toBe("live");
    expect(sink.seedTexts).toHaveLength(1);
    stream.dispose();
  });

  const shape = (sink: RecordingSink): string[] =>
    sink.events
      .filter((e) => !e.startsWith("write"))
      .map((e) => e.replace(/^seed\(.*/s, "seed"));

  // A pane whose capture states the size it is at now, as tmux's does.
  function makePane(cols = 80, rows = 24) {
    const pane = { cols, rows, pid: SEED_PANE_PID, failCapture: false };
    const client = readyTmuxClient();
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message")
        ? seedCaptureFooter({
            pane_width: pane.cols,
            pane_height: pane.rows,
            pane_pid: pane.pid,
          })
        : "hello",
    );
    client.setExecuteFailure((cmd) =>
      pane.failCapture && cmd.includes("capture-pane") ? tmuxError("x") : null,
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    return { client, stream, pane, name };
  }

  it("a report of a size the picture is not at takes the pane again; a report of its size does not", async () => {
    const { client, stream, pane, name } = makePane();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    const captures = client.capturePaneCount();

    client.injectSubscriptionChanged(name, PANE_ID, paneReport(80, 24));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures);

    // Border status shrank the pane with no layout change; its program
    // redrew for 79x23 before tmux said so. tmux's screen wins.
    pane.cols = 79;
    pane.rows = 23;
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(79, 23));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(stream.state).toBe("live");
    expect(shape(sink).slice(-2)).toEqual(["resize(79x23)", "seed"]);
    stream.dispose();
  });

  it("a report of another process, a respawn that printed nothing, takes the pane again", async () => {
    const { client, stream, pane, name } = makePane();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    const captures = client.capturePaneCount();

    // tmux cleared the screen for the new process and wrote no output.
    pane.pid = SEED_PANE_PID + 1;
    client.injectSubscriptionChanged(
      name,
      PANE_ID,
      paneReport(80, 24, pane.pid),
    );
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(shape(sink).at(-1)).toBe("seed");

    // The new picture is of the new process: its report takes nothing.
    client.injectSubscriptionChanged(
      name,
      PANE_ID,
      paneReport(80, 24, pane.pid),
    );
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });

  it("before tmux reports, a seed is drawn at the size it was captured at", async () => {
    // A pane outside the control client's session is never reported; any
    // other waits up to a second for its first report.
    const { stream } = makeStream({ capture: "hello" });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(shape(sink)).toEqual(["resize(80x24)", "seed"]);
    stream.dispose();
  });

  it("before tmux reports, each seed is drawn at its own capture's size", async () => {
    // A pane outside the control client's session is never reported, so a
    // resize of it is known only from the next capture.
    let state = seedCaptureFooter();
    const client = readyTmuxClient();
    client.setExecuteResponse((cmd) =>
      cmd.startsWith("display-message") ? state : "hello",
    );
    const stream = new PaneStream({ client, paneId: PANE_ID });
    stream.attach(new RecordingSink());
    await flushTicks();
    stream.detach();
    state = seedCaptureFooter({ pane_width: 100, pane_height: 30 });
    client.injectOutput(PANE_ID, new TextEncoder().encode("x")); // drops the cache
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(shape(sink)).toEqual(["resize(100x30)", "seed"]);
    stream.dispose();
  });

  it("a failed capture leaves the sink's size; tmux's first report captures again", async () => {
    // The bytes behind the failed capture reached the sink at whatever size
    // it had; nothing else would redraw them at tmux's.
    const { stream, pane, name, client } = makePane(100, 30);
    pane.failCapture = true;
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(shape(sink)).toEqual([]);
    pane.failCapture = false;
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    await flushTicks();
    expect(shape(sink)).toEqual(["resize(100x30)", "seed"]);
    stream.dispose();
  });

  it("a report while the first capture is in flight draws it, then takes the pane again", async () => {
    // The capture may have run before the resize the report says.
    const { client, stream, pane, name } = makePane();
    const sink = new RecordingSink();
    stream.attach(sink);
    pane.cols = 100;
    pane.rows = 30;
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
    expect(shape(sink)).toEqual([
      "resize(100x30)",
      "seed",
      "resize(100x30)",
      "seed",
    ]);
    stream.dispose();
  });

  it("a pane resized again and again while its capture flies is drawn that capture, then taken once more", async () => {
    // A drag: layout changes faster than a capture's round trip. Dropping
    // each capture would freeze the pane until the drag stopped.
    const { client, stream, pane } = makePane();
    const sink = new RecordingSink();
    const states: PaneStreamState[] = [];
    stream.on("state-changed", (s) => states.push(s));
    stream.attach(sink);
    for (const cols of [90, 100, 110]) {
      pane.cols = cols;
      stream.resized();
    }
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
    expect(shape(sink).filter((e) => e === "seed")).toHaveLength(2);
    expect(shape(sink).at(-2)).toBe("resize(110x24)");
    // Seeding throughout: never live for an instant between the two.
    expect(states).toEqual(["seeding", "live"]);
    stream.dispose();
  });

  it("an attach while tmux has the pane paused takes nothing until %continue", async () => {
    const { client, stream } = makePane();
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(client.capturePaneCount()).toBe(0);
    expect(stream.state).toBe("seeding");
    client.injectNotification({ type: "continue", paneId: PANE_ID });
    await flushTicks();
    expect(client.capturePaneCount()).toBe(1);
    expect(stream.state).toBe("live");
    stream.dispose();
  });

  it("after a failed capture, a report of the size the sink was last drawn at takes the pane again", async () => {
    // The bytes behind the failed capture reached the sink at no known size.
    const { client, stream, pane, name } = makePane();
    stream.attach(new RecordingSink());
    await flushTicks();
    pane.failCapture = true;
    pane.cols = 100;
    stream.resized();
    await flushTicks();
    pane.failCapture = false;
    pane.cols = 80;
    const captures = client.capturePaneCount();
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(80, 24));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });

  it("a resize while tmux has the pane paused takes nothing until %continue", async () => {
    const { client, stream } = makePane();
    stream.attach(new RecordingSink());
    await flushTicks();
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    const captures = client.capturePaneCount();
    stream.resized();
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures);
    client.injectNotification({ type: "continue", paneId: PANE_ID });
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(stream.state).toBe("live");
    stream.dispose();
  });

  it("a seed is drawn at the size it was captured at, not at tmux's last report", async () => {
    // tmux said 100;30, the pane went back to 80x24 inside one check, and
    // tmux will not report 80x24 again: only the capture knows.
    const { client, stream } = makeStream({ capture: "hello" });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(shape(sink)).toEqual(["resize(80x24)", "seed"]);
    stream.dispose();
  });

  it("tmux's first report recaptures when it differs from the size the seed was drawn at", async () => {
    // The pane moved on before tmux's first check; its program's redraw
    // reached the sink at 80x24.
    const { client, stream } = makeStream({ capture: "hello" });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    stream.attach(new RecordingSink());
    await flushTicks();
    const captures = client.capturePaneCount();
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(120, 40));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });

  it("tmux's first report does not recapture when it is the size the seed was drawn at", async () => {
    const { client, stream } = makeStream({ capture: "hello" });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    stream.attach(new RecordingSink());
    await flushTicks();
    const captures = client.capturePaneCount();
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(80, 24));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures);
    stream.dispose();
  });

  it("a seed resolved with no sink attached still sets the size a first report is compared with", async () => {
    const { client, stream } = makeStream({ capture: "hello" });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    stream.attach(new RecordingSink());
    stream.detach(); // the capture resolves into the cache
    await flushTicks();
    const captures = client.capturePaneCount();
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(120, 40));
    await flushTicks();
    const sink = new RecordingSink();
    stream.attach(sink);
    expect(stream.state).toBe("seeding"); // the cached 80x24 picture is gone
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });

  it("after a reconnect, a seed is drawn at its own size, not the old connection's report", async () => {
    // The new control client may never report this pane (not in its
    // session), so the old report says nothing about the pane now.
    const { client, stream } = makeStream({ capture: "hello" });
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    stream.attach(new RecordingSink());
    await flushTicks();
    stream.detach();
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(shape(sink)).toEqual(["resize(80x24)", "seed"]);
    stream.dispose();
  });

  it("reports malformed geometry, process or screen state in a pane report", () => {
    const { client, stream } = makeStream();
    const name = client.subscriptionNamed(`%${PANE_ID}`);
    const sink = new RecordingSink();
    stream.attach(sink);
    const errors: unknown[] = [];
    stream.on("error", ({ phase, cause }) => errors.push([phase, cause]));
    const values = [
      "0x50\t24\t4242\t0\t0\t",
      "1e2\t24\t4242\t0\t0\t",
      "80\t24\t",
      "80\t24\t4242\t1\t2\t",
      "80\t0\t4242\t0\t0\t",
      " 80\t24\t4242\t0\t0\t",
      "80\t24\t-1\t0\t0\t",
      "80\t24\t4242\t0\t0",
    ];
    for (const value of values) {
      client.injectSubscriptionChanged(name, PANE_ID, value);
    }
    expect(sink.events.filter((e) => e.startsWith("resize"))).toEqual([]);
    expect(errors).toEqual(
      values.map((value) => [
        "subscribe",
        expect.objectContaining({
          name: "TmuxReplyFormatError",
          output: [value],
        }),
      ]),
    );
    stream.dispose();
  });

  it("a size change while detached invalidates the cached seed and reaches the next sink, with no output", async () => {
    // A program that prints nothing on SIGWINCH leaves no byte to clear the
    // cache; the size change alone moves the pane past the cached picture.
    const { client, stream, pane, name } = makePane();
    stream.attach(new RecordingSink());
    await flushTicks();
    const captures = client.capturePaneCount();
    stream.detach();

    pane.cols = 100;
    pane.rows = 30;
    client.injectSubscriptionChanged(name, PANE_ID, paneReport(100, 30));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures); // nobody to capture for

    const sink = new RecordingSink();
    stream.attach(sink);
    expect(stream.state).toBe("seeding"); // not the cached fast path
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    expect(shape(sink)).toEqual(["resize(100x30)", "seed"]);
    stream.dispose();
  });

  it("a layout change takes the pane again, attached or detached, even when tmux's report stays quiet", async () => {
    // A zoom undone inside one check: tmux reports nothing, %layout-change
    // twice.
    const { client, stream, pane } = makePane();
    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    pane.cols = 100;
    pane.rows = 30;
    stream.resized();
    await flushTicks();
    pane.cols = 80;
    pane.rows = 24;
    stream.resized();
    await flushTicks();
    expect(shape(sink)).toEqual([
      "resize(80x24)",
      "seed",
      "resize(100x30)",
      "seed",
      "resize(80x24)",
      "seed",
    ]);

    stream.detach();
    const captures = client.capturePaneCount();
    stream.resized();
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures); // nobody to capture for
    stream.attach(new RecordingSink());
    expect(stream.state).toBe("seeding"); // the cached picture is gone
    stream.dispose();
  });

  it("a continue for a pane with no sink drops a capture still in flight", async () => {
    const { client, stream } = makeStream({ capture: "hello" });
    stream.attach(new RecordingSink());
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    stream.detach();
    client.injectNotification({ type: "continue", paneId: PANE_ID });
    await flushTicks();
    // The capture missed what tmux dropped while paused, so it is not cached:
    // the next attach captures again.
    const captures = client.capturePaneCount();
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });

  it("ignores another pane's pause and continue", async () => {
    const { client, stream } = makeStream();
    stream.attach(new RecordingSink());
    await flushTicks();
    const captures = client.capturePaneCount();
    client.injectNotification({ type: "pause", paneId: PANE_ID + 1 });
    client.injectNotification({ type: "continue", paneId: PANE_ID + 1 });
    await flushTicks();
    expect(stream.state).toBe("live");
    expect(client.capturePaneCount()).toBe(captures);
    stream.dispose();
  });

  it("output while detached mid-capture is not kept: the next attach captures again", async () => {
    const { client, stream } = makeStream({ capture: "first-screen" });
    stream.attach(new RecordingSink());
    stream.detach();
    client.injectOutput(PANE_ID, new Uint8Array([0x41, 0x42]));
    await flushTicks();
    expect(client.capturePaneCount()).toBe(1);

    const sink = new RecordingSink();
    stream.attach(sink);
    await flushTicks();
    expect(client.capturePaneCount()).toBe(2);
    expect(sink.seedTexts).toHaveLength(1);
    expect(sink.writes).toEqual([]);
    stream.dispose();
  });

  it("a detached stream recaptures on its next attach after a flood", async () => {
    const { client, stream } = makeStream();
    stream.attach(new RecordingSink());
    await flushTicks();
    stream.detach();
    const captures = client.capturePaneCount();
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    client.injectNotification({ type: "continue", paneId: PANE_ID });
    expect(stream.state).toBe("detached");
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(client.capturePaneCount()).toBe(captures + 1);
    stream.dispose();
  });
});

describe("PaneStream — event listeners", () => {
  it("takes each event's own listener shape", () => {
    // The @ts-expect-error lines are the assertions; `pnpm run typecheck`
    // fails if any of them compiles.
    const calls = (stream: PaneStream) => [
      () => stream.on("state-changed", (s: PaneStreamState) => s),
      () => stream.on("activity-changed", (a: PaneActivity) => a),
      () => stream.on("error", (e: PaneStreamError) => e),
      () => stream.on("reconnected", () => undefined),
      // @ts-expect-error a state-changed listener receives a state, not an error
      () => stream.on("state-changed", (e: PaneStreamError) => e),
      // @ts-expect-error an error listener receives an error, not activity
      () => stream.on("error", (a: PaneActivity) => a),
      // @ts-expect-error a reconnected listener receives nothing
      () => stream.on("reconnected", (s: PaneStreamState) => s),
    ];
    expect(calls).toBeTypeOf("function");
  });

  it("the returned unsubscribe stops delivery to that listener only", async () => {
    const { stream } = makeStream();
    const kept: string[] = [];
    const dropped: string[] = [];
    stream.on("state-changed", (s) => kept.push(s));
    const off = stream.on("state-changed", (s) => dropped.push(s));
    off();
    stream.attach(new RecordingSink());
    await flushTicks();
    expect(kept).toEqual(["seeding", "live"]);
    expect(dropped).toEqual([]);
    stream.dispose();
  });

  it("a throwing peer can replace another registration without repeating the current event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { stream } = makeStream();
    const fault = new Error("pane observer failed");
    const replaced: PaneStreamState[] = [];
    const peer: PaneStreamState[] = [];
    const replaceable = (state: PaneStreamState) => replaced.push(state);
    stream.on("state-changed", (state) => {
      if (state !== "seeding") return;
      off();
      stream.on("state-changed", replaceable);
      throw fault;
    });
    const off = stream.on("state-changed", replaceable);
    stream.on("state-changed", (state) => peer.push(state));

    expect(captureHostErrors(() => stream.attach(new RecordingSink()))).toEqual(
      [fault],
    );
    off();
    await vi.runAllTimersAsync();
    expect(peer).toEqual(["seeding", "live"]);
    expect(replaced).toEqual(["live"]);
    stream.dispose();
    await vi.runAllTimersAsync();
  });
});

describe("public watchPane", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("keeps borrowed bytes in order through reentrant renderer callbacks", async () => {
    const client = readyClient();
    const sink = new RecordingSink();
    const shared = new Uint8Array([1]);
    const emit = (n: number) => {
      shared[0] = n;
      client.injectOutput(PANE_ID, shared);
      shared[0] = 0;
    };
    sink.resize = () => emit(2);
    const seed = sink.seed.bind(sink);
    sink.seed = (snapshot, trailing) => {
      seed(snapshot, trailing);
      emit(3);
    };
    const watch = watchPane(client, PANE_ID, { sink, onError: vi.fn() });
    printAfterNextBegin(client, shared);
    await vi.runAllTimersAsync();
    client.injectOutput(PANE_ID, new Uint8Array([4]));
    expect(sink.writes.map((bytes) => bytes[0])).toEqual([1, 2, 3, 4]);
    watch.dispose();
  });

  it("stops painting the old screen as soon as a new connection is ready", async () => {
    const client = readyClient();
    const sink = new RecordingSink();
    const watch = watchPane(client, PANE_ID, { sink, onError: vi.fn() });
    await vi.runAllTimersAsync();
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    client.injectOutput(PANE_ID, new Uint8Array([1]));
    await vi.runAllTimersAsync();
    expect(sink.seeds).toHaveLength(2);
    expect(sink.writes).toHaveLength(0);
    watch.dispose();
  });
  function readyClient() {
    const client = readyTmuxClient();
    client.setExecuteResponse((c) =>
      c.startsWith("display-message")
        ? seedCaptureFooter({ cursor_x: 3 })
        : "abc",
    );
    return client;
  }
  it.each([PANE_ID, undefined])(
    "restores an ordinary viewer after suppressed output (%s)",
    async (id) => {
      const client = readyClient();
      const sink = new RecordingSink();
      const onError = vi.fn();
      const watch = watchPane(client, PANE_ID, { sink, onError });
      await vi.runAllTimersAsync();
      client.injectGap(id);
      client.setExecuteFailure((cmd) =>
        cmd.includes("capture-pane") ? new Error("capture failed") : null,
      );
      client.injectOutput(PANE_ID, new Uint8Array([1]));
      await vi.runAllTimersAsync();
      expect(onError).toHaveBeenCalled();
      expect(sink.writes).toEqual([]);
      client.setExecuteFailure(() => null);
      client.setExecuteResponse((c) =>
        c.startsWith("display-message") ? seedCaptureFooter() : "PRELOSTPOST",
      );
      client.injectOutput(PANE_ID, new Uint8Array([2]));
      await vi.runAllTimersAsync();
      expect(sink.seedTexts.at(-1)).toContain("PRELOSTPOST");
      client.injectOutput(PANE_ID, new Uint8Array([3]));
      expect(sink.writes).toEqual([new Uint8Array([3])]);
      watch.dispose();
    },
  );

  function previewClient(
    screen = { alternate: false, text: "picture" },
    local = true,
  ) {
    const client = readyClient();
    const pane =
      `W\t0\t0\t1\tname\t0\t${layoutString("80x24,0,0,7")}\t\t` +
      "P\t7\t1\t0\t80\t24\ttitle\t";
    const listing = local
      ? "0\tS\t0\twork\t1\t" + pane
      : `0\tS\t0\twork\t1\tW\t5\t0\t1\tspare\t0\t${layoutString("80x24,0,0,8")}\t\t` +
        "P\t8\t1\t0\t80\t24\tspare\tS\t1\tother\t0\t" +
        pane;
    client.setExecuteResponse((cmd) =>
      cmd.includes("#{S:")
        ? listing + "end\t"
        : cmd.startsWith("list-commands")
          ? "0\t"
          : cmd.startsWith("display-message")
            ? seedCaptureFooter({ alternate_on: Number(screen.alternate) })
            : screen.text,
    );
    return client;
  }
  const textCapture = (command: string) =>
    command.includes("capture-pane -p -t");

  function liveRows(states: readonly PaneTextState[]) {
    return states.flatMap((state) =>
      state.status === "live" ? [state.rows[0]] : [],
    );
  }

  it("shares captures and releases the pane report with the last text viewer", async () => {
    const screen = { alternate: false, text: "initial" };
    const client = previewClient(screen);
    const left: PaneTextState[] = [];
    const right: PaneTextState[] = [];
    const first = watchPaneText(client, PANE_ID, (state) => left.push(state));
    const second = watchPaneText(client, PANE_ID, (state) => right.push(state));
    const output = async (text: string) => {
      screen.text = text;
      client.injectOutput(PANE_ID, Buffer.from(text));
      await vi.runAllTimersAsync();
    };

    await vi.runAllTimersAsync();
    expect(client.capturePaneCount()).toBe(1);
    expect(liveRows(left)).toEqual(["initial"]);
    expect(right).toEqual(left);
    expect(
      client.commands().filter((c) => isSubscribe(c) && c.includes("':'%7':")),
    ).toHaveLength(1);
    const report = client.subscriptionNamed("%7");
    const releases = () =>
      client.commands().filter((c) => c === `refresh-client -B '${report}'`);

    await output("both");
    expect(client.capturePaneCount()).toBe(2);
    expect(right).toEqual(left);
    first.dispose();
    await output("second");
    expect(client.capturePaneCount()).toBe(3);
    expect(liveRows(left)).toEqual(["initial", "both"]);
    expect(liveRows(right)).toEqual(["initial", "both", "second"]);
    expect(releases()).toHaveLength(0);

    second.dispose();
    await output("neither");
    expect(client.capturePaneCount()).toBe(3);
    expect(releases()).toHaveLength(1);
    expect(liveRows(right)).toEqual(["initial", "both", "second"]);
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
  });

  it("reuses a settled picture for a late reader and samples one resize", async () => {
    const screen = { alternate: false, text: "initial" };
    const client = previewClient(screen);
    const first: PaneTextState[] = [];
    const second: PaneTextState[] = [];
    const duringDelivery: PaneTextState[] = [];
    let fromCallback: ReturnType<typeof watchPaneText> | undefined;
    const original = watchPaneText(client, PANE_ID, (state) => {
      first.push(state);
      if (state.status === "live" && state.rows[0] === "resized") {
        fromCallback = watchPaneText(client, PANE_ID, (next) =>
          duringDelivery.push(next),
        );
      }
    });
    await vi.runAllTimersAsync();
    const late = watchPaneText(client, PANE_ID, (state) => {
      second.push(state);
      if (liveRows(second).at(-1) === "resized") late.dispose();
    });
    await vi.runAllTimersAsync();
    expect(liveRows(second)).toEqual(["initial"]);
    expect(client.capturePaneCount()).toBe(1);

    screen.text = "resized";
    const layout = layoutString("90x24,0,0,7");
    client.injectLayoutChange(0, layout, layout, "");
    await vi.runAllTimersAsync();
    expect(liveRows(first)).toEqual(["initial", "resized"]);
    expect(liveRows(second)).toEqual(["initial", "resized"]);
    expect(liveRows(duringDelivery)).toEqual(["resized"]);
    expect(client.capturePaneCount()).toBe(2);
    fromCallback?.dispose();
    original.dispose();
    await vi.runAllTimersAsync();
  });

  it.each(["before", "after"] as const)(
    "only gives a late reader fresh rows when it joins %s invalidation",
    async (join) => {
      const screen = { alternate: false, text: "cached" };
      const client = previewClient(screen);
      const first = watchPaneText(client, PANE_ID, () => {});
      await vi.runAllTimersAsync();

      const inFlight = deferred<undefined>();
      const pending = deferred<undefined>();
      client.setExecuteGate((command) =>
        textCapture(command) ? inFlight.promise : undefined,
      );
      const invalidate = () => {
        client.injectOutput(PANE_ID, Buffer.from("start capture"));
        client.injectOutput(PANE_ID, Buffer.from("queue refresh"));
      };
      if (join === "after") invalidate();
      const states: PaneTextState[] = [];
      const late = watchPaneText(client, PANE_ID, (state) =>
        states.push(state),
      );
      if (join === "before") invalidate();
      await vi.runAllTimersAsync();
      expect(states).toEqual([{ status: "acquiring" }]);
      expect(client.capturePaneCount()).toBe(2);

      screen.text = "intermediate";
      client.setExecuteGate((command) =>
        textCapture(command) ? pending.promise : undefined,
      );
      inFlight.resolve(undefined);
      await vi.runAllTimersAsync();
      expect(states).toEqual([{ status: "acquiring" }]);
      expect(client.capturePaneCount()).toBe(3);

      screen.text = "current";
      pending.resolve(undefined);
      await vi.runAllTimersAsync();
      expect(states).toEqual([
        { status: "acquiring" },
        { status: "live", rows: ["current"] },
      ]);
      expect(client.capturePaneCount()).toBe(3);
      late.dispose();
      first.dispose();
      await vi.runAllTimersAsync();
    },
  );

  it("shares a remote capture in flight and refreshes for a later viewer", async () => {
    const screen = { alternate: false, text: "initial" };
    const client = previewClient(screen, false);
    const left: PaneTextState[] = [];
    const right: PaneTextState[] = [];
    const first = watchPaneText(client, PANE_ID, (state) => left.push(state));
    const second = watchPaneText(client, PANE_ID, (state) => right.push(state));
    await vi.runAllTimersAsync();
    expect(left.at(-1)).toEqual({ status: "snapshot-only", rows: ["initial"] });
    expect(right).toEqual(left);
    expect(client.capturePaneCount()).toBe(1);

    screen.text = "changed outside this session";
    const late: PaneTextState[] = [];
    const third = watchPaneText(client, PANE_ID, (state) => late.push(state));
    await vi.runAllTimersAsync();
    expect(late).toEqual([
      { status: "acquiring" },
      { status: "snapshot-only", rows: ["changed outside this session"] },
    ]);
    expect(client.capturePaneCount()).toBe(2);
    first.dispose();
    second.dispose();
    third.dispose();
    await vi.runAllTimersAsync();
  });

  it("reports the pane subscription refusal to late readers until a fresh registration", async () => {
    const client = previewClient();
    const refused = deferred<undefined>();
    const paneReport = (command: string) =>
      isSubscribe(command) && command.includes("':'%7':");
    const cause = new Error("pane report refused");
    const error = { status: "error", phase: "subscribe", cause };
    client.setExecuteGate((command) =>
      paneReport(command) ? refused.promise : undefined,
    );
    client.setExecuteFailure((command) => (paneReport(command) ? cause : null));
    const active: PaneTextState[] = [];
    const first = watchPaneText(client, PANE_ID, (state) => active.push(state));
    await vi.runAllTimersAsync();
    expect(liveRows(active)).toEqual(["picture"]);

    refused.resolve(undefined);
    await vi.runAllTimersAsync();
    expect(active.at(-1)).toEqual(error);
    const states: PaneTextState[] = [];
    const later = watchPaneText(client, PANE_ID, (state) => states.push(state));
    await expect(
      followPane(
        { sessionId: 0, windowId: 0, paneId: PANE_ID },
        { connection: client, onText: () => {} },
      ),
    ).rejects.toMatchObject({ state: error, cause });
    client.injectOutput(PANE_ID, Buffer.from("quiet failure"));
    await vi.runAllTimersAsync();
    expect(states).toEqual([{ status: "acquiring" }, error]);
    expect(client.commands().filter(paneReport)).toHaveLength(1);
    expect(client.capturePaneCount()).toBe(1);

    client.setExecuteFailure(() => null);
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(liveRows(states)).toEqual(["picture"]);
    expect(client.commands().filter(paneReport)).toHaveLength(2);
    first.dispose();
    later.dispose();
    await vi.runAllTimersAsync();
  });

  it("retires a held shared capture across an output gap", async () => {
    const screen = { alternate: false, text: "initial" };
    const client = previewClient(screen);
    const left: PaneTextState[] = [];
    const right: PaneTextState[] = [];
    const first = watchPaneText(client, PANE_ID, (state) => left.push(state));
    const second = watchPaneText(client, PANE_ID, (state) => right.push(state));
    await vi.runAllTimersAsync();

    const obsolete = deferred<undefined>();
    const replacement = deferred<undefined>();
    client.setExecuteGate((command) =>
      textCapture(command) ? obsolete.promise : undefined,
    );
    screen.text = "obsolete";
    client.injectOutput(PANE_ID, Buffer.from("before gap"));
    client.injectGap(PANE_ID);
    client.setExecuteGate((command) =>
      textCapture(command) ? replacement.promise : undefined,
    );
    client.injectOutput(PANE_ID, Buffer.from("after gap"));
    obsolete.resolve(undefined);
    await vi.runAllTimersAsync();
    expect(left.at(-1)).toEqual({ status: "acquiring" });
    expect(right).toEqual(left);
    expect(liveRows(left)).toEqual(["initial"]);
    expect(client.capturePaneCount()).toBe(3);

    screen.text = "fresh";
    replacement.resolve(undefined);
    await vi.runAllTimersAsync();
    expect(liveRows(left)).toEqual(["initial", "fresh"]);
    expect(right).toEqual(left);
    first.dispose();
    second.dispose();
    await vi.runAllTimersAsync();
  });

  it("waits for the first ready connection before capturing text or streaming a pane", async () => {
    const client = previewClient();
    client.setConnectionState({ status: "connecting" });
    const before = client.held();
    const states: PaneTextState[] = [];
    const sink = new RecordingSink();
    const onError = vi.fn();
    const stream = watchPane(client, PANE_ID, { sink, onError });
    const text = watchPaneText(client, PANE_ID, (s) => states.push(s));
    expect(states).toEqual([{ status: "acquiring" }]);
    expect(client.commands()).toEqual([]);
    expect(sink.events).toEqual([]);
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(states.map((s) => s.status)).toEqual(["acquiring", "live"]);
    expect(states.at(-1)).toMatchObject({ rows: ["picture"] });
    expect(sink.seedTexts[0]).toContain("picture");
    expect(onError).not.toHaveBeenCalled();
    text.dispose();
    stream.dispose();
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual(before);
    expect(client.connectionState.status).toBe("ready");
  });
  it("captures a quiet pane after a session gap during initial membership lookup", async () => {
    const client = previewClient();
    const states: PaneTextState[] = [];
    const watch = watchPaneText(client, PANE_ID, (state) => states.push(state));
    expect(client.capturePaneCount()).toBe(0);
    client.injectGap();
    client.injectNotification({
      type: "session-changed",
      sessionId: 0,
      name: "work",
    });
    await vi.runAllTimersAsync();
    expect(liveRows(states)).toEqual(["picture"]);
    expect(client.capturePaneCount()).toBe(1);
    watch.dispose();
    await vi.runAllTimersAsync();
  });

  it("releases pending watches before a late handshake", async () => {
    const client = new FakeTmuxClient();
    const before = client.held();
    const states: string[] = [];
    const stream = watchPane(client, PANE_ID, {
      sink: new RecordingSink(),
      onError: vi.fn(),
      onAvailability: (s) => states.push(s),
    });
    const text = watchPaneText(client, PANE_ID, (s) => states.push(s.status));
    text.dispose();
    stream.dispose();
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(states).toEqual(["acquiring", "acquiring"]);
    expect(client.commands()).toEqual([]);
    expect(client.held()).toEqual(before);
  });
  it("retains the bridge's refusal before the first picture and releases its listeners", async () => {
    const client = new FakeTmuxClient();
    const before = client.held();
    const states: PaneTextState[] = [];
    const errors: unknown[] = [];
    const stream = watchPane(client, PANE_ID, {
      sink: new RecordingSink(),
      onError: (cause) => errors.push(cause),
    });
    const text = watchPaneText(client, PANE_ID, (s) => states.push(s));
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      { connection: client, onText: () => {} },
    );
    const error = new Error("target does not exist");
    const refusal = { status: "closed", reason: "refused", error } as const;
    client.setConnectionState(refusal);
    const failure = { status: "disconnected", connection: refusal };
    await expect(pending).rejects.toBeInstanceOf(PanePreviewError);
    await expect(pending).rejects.toMatchObject({
      state: failure,
      cause: error,
    });
    expect(states).toEqual([{ status: "acquiring" }, failure]);
    expect(errors).toEqual([error]);
    expect(client.held()).toEqual(before);
    text.dispose();
    stream.dispose();
  });
  it("preserves a terminal connection diagnostic when the preview starts after close", async () => {
    const client = new FakeTmuxClient();
    const closed = {
      status: "closed",
      reason: "startup-error",
      detail: "attach failed",
    } as const;
    client.setConnectionState(closed);
    const before = client.held();
    await expect(
      followPane(
        { sessionId: 0, windowId: 0, paneId: PANE_ID },
        { connection: client, onText: () => {} },
      ),
    ).rejects.toMatchObject({
      state: { status: "disconnected", connection: closed },
      cause: new Error("attach failed"),
    });
    expect(client.held()).toEqual(before);
  });
  it("preserves the original cause if the selected session cannot be opened", async () => {
    const cause = new Error("cannot attach");
    await expect(
      followPane(
        { sessionId: 0, windowId: 0, paneId: PANE_ID },
        {
          open: async () => {
            throw cause;
          },
          onText: () => {},
        },
      ),
    ).rejects.toMatchObject({
      name: "PanePreviewError",
      state: { status: "error", phase: "connection", cause },
      cause,
    });
  });
  it("distinguishes a missing selection from connection loss at startup", async () => {
    const client = previewClient();
    const before = client.held();
    const pending = followPane(
      { sessionId: 0, windowId: 1, paneId: PANE_ID },
      { connection: client, onText: () => {} },
    );
    const result = expect(pending).rejects.toMatchObject({
      name: "PanePreviewError",
      state: { status: "gone" },
    });
    await vi.runAllTimersAsync();
    await result;
    expect(client.held()).toEqual(before);
    expect(client.connectionState.status).toBe("ready");
  });
  function disabledOutput() {
    const client = previewClient();
    const attach = client.attachBytesSink.bind(client);
    let blocked = true;
    vi.spyOn(client, "attachBytesSink").mockImplementation(
      (sink: PaneFlowSink, opts) => {
        sink[observePaneFlow]?.(() => (blocked ? "write" : undefined));
        return attach(sink, opts);
      },
    );
    return {
      client,
      resume() {
        blocked = false;
        client.injectOutput(PANE_ID, Buffer.from("new"));
      },
    };
  }
  it("reports acquiring immediately for new text readers on a current tree with disabled output", async () => {
    const { client, resume } = disabledOutput();
    const before = client.held();
    const treeStates: string[] = [];
    const tree = watchTree(client, (s) => treeStates.push(s.status));
    await vi.runAllTimersAsync();
    expect(treeStates.at(-1)).toBe("current");

    const text: PaneTextState[] = [];
    const selected: PaneTextState[] = [];
    const view = watchPaneText(client, PANE_ID, (s) => text.push(s));
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      { connection: client, onText: (s) => selected.push(s) },
    );
    expect(text).toEqual([{ status: "acquiring" }]);
    expect(selected).toEqual(text);
    await vi.runAllTimersAsync();
    const follow = await pending;
    resume();
    await vi.runAllTimersAsync();
    expect(text).toEqual([
      { status: "acquiring" },
      { status: "live", rows: ["picture"] },
    ]);
    expect(selected).toEqual(text);
    view.dispose();
    follow.dispose();
    const released = tree.dispose();
    await vi.runAllTimersAsync();
    await released;
    expect(client.held()).toEqual(before);
  });
  it("recovers a renderer and a text reader attached during disabled output", async () => {
    const { client, resume } = disabledOutput();
    const sink = new RecordingSink();
    const watch = watchPane(client, PANE_ID, {
      sink,
      onError: (error) => {
        throw error;
      },
    });
    const states: string[] = [];
    const view = watchPaneText(client, PANE_ID, (s) => states.push(s.status));
    await vi.runAllTimersAsync();
    expect(states).toEqual(["acquiring"]);
    expect(sink.seeds).toHaveLength(0);
    resume();
    await vi.runAllTimersAsync();
    expect(sink.seeds).toHaveLength(1);
    expect(states).toEqual(["acquiring", "live"]);
    view.dispose();
    watch.dispose();
  });
  it("retires the tree when the first acquiring listener closes the client", async () => {
    const client = previewClient();
    const view = watchPaneText(client, PANE_ID, (s) => {
      if (s.status === "acquiring")
        client.setConnectionState({ status: "closed", reason: "disposed" });
    });
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
    view.dispose();
  });
  it("ends the selected pane before replacement output can reuse its IDs", async () => {
    const client = previewClient();
    const states: string[] = [];
    const lines: string[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        connection: client,
        onText: (s) => states.push(s.status),
        onLine: (e) => lines.push(e.line),
        onGap: () => lines.push("gap"),
      },
    );
    await vi.runAllTimersAsync();
    const watch = await pending;
    expect(states.at(-1)).toBe("live");
    client.injectOutput(PANE_ID, Buffer.from("before\npartial"));
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    client.injectOutput(PANE_ID, Buffer.from("after\n"));
    await vi.runAllTimersAsync();
    expect(lines).toEqual(["before", "gap"]);
    expect(states.at(-1)).toBe("disconnected");
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
    watch.dispose();
  });
  it("flushes the observed line tail when the preview is disposed", async () => {
    const client = previewClient();
    const lines: string[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        connection: client,
        onText: () => {},
        onLine: ({ line }) => lines.push(line),
      },
    );
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(PANE_ID, Buffer.from("first\nobserved tail"));
    expect(lines).toEqual(["first"]);
    view.dispose();
    view.dispose();
    client.injectOutput(PANE_ID, Buffer.from("later\n"));
    await vi.runAllTimersAsync();
    expect(lines).toEqual(["first", "observed tail"]);
  });
  it("stops within a chunk when a line closes the preview", async () => {
    const client = previewClient();
    const log: string[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        connection: client,
        onText: () => {},
        onLine: ({ line }) => {
          log.push(line);
          if (line === "done") view.dispose();
        },
      },
    );
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(
      PANE_ID,
      Buffer.from("first\ndone\nextra\nunread tail"),
    );
    expect(log).toEqual(["first", "done"]);
    await vi.runAllTimersAsync();
    expect(log).toEqual(["first", "done"]);
  });

  it("reports the routed session gap only once when a selected view also loses coverage", async () => {
    const client = previewClient();
    const log: string[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        connection: client,
        onText: (s) => log.push(s.status),
        onLine: ({ line }) => log.push(line),
        onGap: () => log.push("gap"),
      },
    );
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(PANE_ID, Buffer.from("partial"));
    client.injectGap(PANE_ID);
    client.injectNotification({
      type: "session-changed",
      sessionId: 1,
      name: "other",
    });
    expect(log.at(-1)).toBe("gone");
    expect(
      log.filter((value) => value === "gap" || value === "partial"),
    ).toEqual(["gap"]);
    view.dispose();
  });

  it("withholds obsolete main rows after a gap in an alternate program", async () => {
    const screen = { alternate: false, text: "old main" };
    const client = previewClient(screen);
    const rows: string[] = [];
    const watch = watchPaneText(client, PANE_ID, (s) => {
      if (s.status === "live") rows.push(s.rows[0].trimEnd());
    });
    await vi.runAllTimersAsync();
    client.injectGap(PANE_ID);
    screen.alternate = true;
    screen.text = "alternate";
    client.injectOutput(PANE_ID, Buffer.from("resume"));
    await vi.runAllTimersAsync();
    screen.alternate = false;
    screen.text = "fresh main";
    client.injectOutput(PANE_ID, Buffer.from("\x1b[?1049l"));
    await vi.runAllTimersAsync();
    watch.dispose();
    expect(rows).toEqual(["old main", "alternate", "fresh main"]);
  });
  function linkedPreview(
    linksIn:
      | "same-session"
      | "other-session"
      | "added-after-listing" = "same-session",
  ) {
    const client = readyTmuxClient();
    const screen = { text: "picture" };
    // One window at two locations. Only its first two panes have tiled cells.
    const link = (index: number, active: number) =>
      `W\t5\t${index}\t${active}\twindow\t0\t${TWO_PANES}\t\t` +
      "P\t0\t1\t0\t40\t24\tleft\tP\t1\t0\t1\t39\t24\tright\t" +
      "P\t2\t0\t2\t12\t6\tfloating\t";
    const work = "0\tS\t0\twork\t1\t";
    const other = "S\t1\tother\t0\t";
    const fallback =
      `W\t9\t0\t1\tspare\t0\t${layoutString("80x24,0,0,7")}\t\t` +
      "P\t7\t1\t0\t80\t24\tspare\t";
    let listing = work + link(8, 1);
    if (linksIn === "same-session") listing += link(5, 0);
    if (linksIn === "other-session") listing += other + fallback + link(5, 0);
    listing += "end\t";
    client.setExecuteResponse((cmd) =>
      cmd.includes("#{S:")
        ? listing
        : cmd.startsWith("list-commands")
          ? "0\t"
          : cmd.startsWith("display-message")
            ? "5\t0\t40\t24\t1\t39\t24\t2\t12\t6\tend\t"
            : screen.text,
    );
    const states: string[] = [];
    const lines: string[] = [];
    const follow = (paneId: number) =>
      followPane(
        { sessionId: 0, windowId: 5, windowIndex: 8, paneId },
        {
          connection: client,
          onText: (s) => states.push(s.status),
          onLine: ({ line }) => lines.push(line),
          onGap: () => lines.push("gap"),
        },
      );
    function unlink() {
      const held = deferred<undefined>();
      const execute = client.execute.bind(client);
      const gate = vi
        .spyOn(client, "execute")
        .mockImplementation((command) =>
          command.startsWith("display-message") && command.includes("#{S:")
            ? held.promise.then(() => execute(command))
            : execute(command),
        );
      listing =
        (linksIn === "other-session"
          ? work + link(8, 1) + other + fallback
          : work + link(5, 1)) + "end\t";
      if (linksIn === "added-after-listing")
        client.injectNotification({ type: "window-add", windowId: 5 });
      client.injectNotification({ type: "window-close", windowId: 5 });
      return () => {
        gate.mockRestore();
        held.resolve(undefined);
      };
    }
    return { client, follow, screen, states, lines, unlink };
  }
  it("keeps sampling for a pane reader when a selected link loses coverage", async () => {
    const { client, follow, screen, states, lines, unlink } = linkedPreview();
    const physical: PaneTextState[] = [];
    const view = watchPaneText(client, 2, (state) => physical.push(state));
    const pending = follow(2);
    await vi.runAllTimersAsync();
    const selected = await pending;
    expect(states).toEqual(["acquiring", "live"]);
    expect(client.capturePaneCount()).toBe(1);

    client.injectOutput(2, Buffer.from("before\nprefix"));
    const finish = unlink();
    screen.text = "still here";
    client.injectOutput(2, Buffer.from("suffix\n"));
    await vi.runAllTimersAsync();
    expect(liveRows(physical)).toEqual(["picture", "still here"]);
    expect(states).toEqual(["acquiring", "live", "acquiring"]);
    expect(lines).toEqual(["before", "gap"]);

    finish();
    await vi.runAllTimersAsync();
    screen.text = "again";
    client.injectOutput(2, Buffer.from("after\n"));
    await vi.runAllTimersAsync();
    expect(liveRows(physical)).toEqual(["picture", "still here", "again"]);
    expect(states).toEqual(["acquiring", "live", "acquiring", "gone"]);
    expect(lines).toEqual(["before", "gap"]);
    selected.dispose();
    view.dispose();
    await vi.runAllTimersAsync();
  });

  it("keeps a floating pane's lines through a zoom and resize of the tiled panes", async () => {
    const { client, follow, states, lines } = linkedPreview();
    const pending = follow(2);
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(2, Buffer.from("first\nsec"));
    client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
    client.injectOutput(2, Buffer.from("ond\n"));
    const resized = layoutString("80x24,0,0{31x24,0,0,0,48x24,32,0,1}");
    client.injectLayoutChange(5, resized, resized, "");
    client.injectOutput(2, Buffer.from("third\n"));
    await vi.runAllTimersAsync();
    expect(lines).toEqual(["first", "second", "third"]);
    expect(states).toEqual(["acquiring", "live"]);
    view.dispose();
    await vi.runAllTimersAsync();
  });
  it("reports a failed listing once and resumes selected output only on a verified link", async () => {
    const { client, follow, states, lines } = linkedPreview();
    const pending = follow(2);
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(2, Buffer.from("first\nprefix"));
    client.setExecuteFailure((cmd) =>
      cmd.includes("#{S:") && cmd.startsWith("display-message")
        ? new Error("listing unavailable")
        : null,
    );
    client.injectNotification({ type: "sessions-changed" });
    await vi.runAllTimersAsync();
    expect(states.at(-1)).toBe("error");
    client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
    client.injectLayoutChange(5, TWO_PANES, TWO_PANES, "");
    client.injectOutput(2, Buffer.from("suffix\n"));
    await vi.runAllTimersAsync();
    expect(lines).toEqual(["first", "gap"]);
    expect(states.filter((state) => state === "error")).toHaveLength(1);
    client.setExecuteFailure(() => null);
    client.injectNotification({ type: "sessions-changed" });
    await vi.runAllTimersAsync();
    expect(states.at(-1)).toBe("live");
    client.injectOutput(2, Buffer.from("resumed\n"));
    expect(lines).toEqual(["first", "gap", "resumed"]);
    view.dispose();
    await vi.runAllTimersAsync();
    expect(client.connectionState.status).toBe("ready");
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
  });
  it("stops a zoom-hidden tiled pane as soon as it leaves the source layout", async () => {
    const { client, follow, states, lines } = linkedPreview();
    const pending = follow(1);
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
    client.injectOutput(1, Buffer.from("first\nprefix"));
    client.injectLayoutChange(5, ZOOMED_0, ZOOMED_0, "");
    client.injectOutput(1, Buffer.from("suffix\n"));
    expect(lines).toEqual(["first", "gap"]);
    expect(states.at(-1)).toBe("acquiring");
    view.dispose();
    await vi.runAllTimersAsync();
  });
  it.each(["same-session", "added-after-listing"] as const)(
    "never readmits a floating pane from an unverified slot (%s)",
    async (linksIn) => {
      const { client, follow, states, lines, unlink } = linkedPreview(linksIn);
      const pending = follow(2);
      await vi.runAllTimersAsync();
      const view = await pending;
      client.injectOutput(2, Buffer.from("first\nprefix"));
      const reply = unlink();
      client.injectLayoutChange(5, TWO_PANES, ZOOMED_0, "Z");
      const rejected = expect(follow(2)).rejects.toMatchObject({
        state: { status: "gone" },
      });
      client.injectNotification({
        type: "window-renamed",
        windowId: 5,
        name: "other",
      });
      client.injectOutput(2, Buffer.from("suffix\n"));
      await vi.runAllTimersAsync();
      expect(lines).toEqual(["first", "gap"]);
      reply();
      await vi.runAllTimersAsync();
      await rejected;
      client.injectOutput(2, Buffer.from("later\n"));
      expect(states.filter((s) => s === "live")).toHaveLength(1);
      expect(states.at(-1)).toBe("gone");
      expect(lines).toEqual(["first", "gap"]);
      view.dispose();
      expect(client.held()).toEqual({
        listeners: [],
        subscriptions: [],
        sinks: 0,
      });
    },
  );
  it("keeps the selected pane's lines while another session removes its link", async () => {
    const { client, follow, states, lines, unlink } =
      linkedPreview("other-session");
    const pending = follow(2);
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectOutput(2, Buffer.from("first\npre"));
    const reply = unlink();
    await vi.runAllTimersAsync();
    client.injectOutput(2, Buffer.from("fix\nsecond\n"));
    expect(lines).toEqual(["first", "prefix", "second"]);
    expect(states).toEqual(["acquiring", "live"]);
    reply();
    await vi.runAllTimersAsync();
    client.injectOutput(2, Buffer.from("third\n"));
    expect(lines).toEqual(["first", "prefix", "second", "third"]);
    expect(states).toEqual(["acquiring", "live"]);
    view.dispose();
    await vi.runAllTimersAsync();
  });
  it("withdraws selected coverage on a destination layout before the source layout", async () => {
    const client = previewClient();
    const log: string[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        connection: client,
        onText: () => {},
        onLine: ({ line }) => log.push(line),
        onGap: () => log.push("gap"),
      },
    );
    await vi.runAllTimersAsync();
    const watch = await pending;
    client.injectOutput(PANE_ID, Buffer.from("prefix"));
    client.injectLayoutChange(
      9,
      layoutString("80x24,0,0,7"),
      layoutString("80x24,0,0,7"),
      "",
    );
    client.injectOutput(PANE_ID, Buffer.from("suffix\n"));
    expect(log).toEqual(["gap"]);
    watch.dispose();
    await vi.runAllTimersAsync();
  });
  it("releases a borrowed client when the byte attachment is refused", async () => {
    const client = previewClient();
    const error = new Error("attachment refused");
    vi.spyOn(client, "attachBytesSink").mockImplementation(() => {
      throw error;
    });
    await expect(
      followPane(
        { sessionId: 0, windowId: 0, paneId: PANE_ID },
        { connection: client, onText: () => {} },
      ),
    ).rejects.toMatchObject({
      name: "PanePreviewError",
      state: { status: "error", phase: "subscribe", cause: error },
      cause: error,
    });
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
  });
  it("keeps a replacement sampler when a reentrant reader of a refused attachment leaves", async () => {
    const client = previewClient();
    const refused = new Error("attachment refused");
    let retired: ReturnType<typeof watchPaneText> | undefined;
    const attach = vi
      .spyOn(client, "attachBytesSink")
      .mockImplementationOnce(() => {
        retired = watchPaneText(client, PANE_ID, () => {});
        throw refused;
      });

    expect(() => watchPaneText(client, PANE_ID, () => {})).toThrow(refused);
    expect(retired).toBeDefined();
    const replacement = watchPaneText(client, PANE_ID, () => {});
    await vi.runAllTimersAsync();
    retired?.dispose();

    const states: PaneTextState[] = [];
    const late = watchPaneText(client, PANE_ID, (state) => states.push(state));
    await vi.runAllTimersAsync();
    expect(attach).toHaveBeenCalledTimes(2);
    expect(client.capturePaneCount()).toBe(1);
    expect(liveRows(states)).toEqual(["picture"]);
    late.dispose();
    replacement.dispose();
    await vi.runAllTimersAsync();
  });

  it("reports a flow failure for the selected pane and ignores its lookup failure", async () => {
    const client = previewClient();
    const states: PaneTextState[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      {
        open: async () => client,
        onText: (s) => states.push(s),
      },
    );
    await vi.runAllTimersAsync();
    const view = await pending;
    client.injectGap(PANE_ID);
    const lookup: TopologyError = Object.assign(new Error("lookup refused"), {
      kind: "pane-lookup" as const,
      paneId: PANE_ID,
    });
    client.injectNotification({ type: "topology-error", error: lookup });
    expect(states.at(-1)).toEqual({ status: "acquiring" });

    const error: TopologyError = Object.assign(new Error("continue refused"), {
      kind: "flow" as const,
      paneId: PANE_ID,
      action: PaneAction.Continue,
    });
    client.injectNotification({ type: "topology-error", error });
    expect(states.at(-1)).toEqual({
      status: "error",
      phase: "subscribe",
      cause: error,
    });
    view.dispose();
    await vi.runAllTimersAsync();
  });
  it("reports failed release on a borrowed client", async () => {
    const client = previewClient();
    const states: PaneTextState[] = [];
    const pending = followPane(
      { sessionId: 0, windowId: 0, paneId: PANE_ID },
      { connection: client, onText: (s) => states.push(s) },
    );
    await vi.runAllTimersAsync();
    const watch = await pending;
    const refused = new Error("unsubscribe failed");
    vi.spyOn(client, "unsubscribe").mockRejectedValueOnce(refused);
    watch.dispose();
    await vi.runAllTimersAsync();
    expect(states.at(-1)).toEqual({
      status: "error",
      phase: "cleanup",
      cause: refused,
    });
  });
  it("coalesces reads, retries on output and retires stale replies across a gap", async () => {
    const screen = { alternate: false, text: "picture" };
    const client = previewClient(screen);
    const states: PaneTextState[] = [];
    const watch = watchPaneText(client, PANE_ID, (s) => states.push(s));
    expect(states).toEqual([{ status: "acquiring" }]);
    await vi.runAllTimersAsync();
    const current = () => {
      const s = states.at(-1);
      return s?.status === "live" ? s.rows[0].trimEnd() : s?.status;
    };
    expect(current()).toBe("picture");
    expect(
      client.commands().filter((c) => c.includes("capture-pane")),
    ).toHaveLength(1);
    client.injectOutput(PANE_ID, Buffer.from("uncertain"));
    await vi.runAllTimersAsync();
    const reads = () =>
      client.commands().filter((c) => c.includes("capture-pane -p -t")).length;
    const before = reads();
    screen.text = "new";
    for (const s of ["1", "2", "3"])
      client.injectOutput(PANE_ID, Buffer.from(s));
    expect(reads()).toBe(before + 1);
    await vi.runAllTimersAsync();
    expect(reads()).toBe(before + 2);
    expect(current()).toBe("new");
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane -p -t") ? new Error("text refused") : null,
    );
    client.injectOutput(PANE_ID, Buffer.from("4"));
    await vi.runAllTimersAsync();
    expect(current()).toBe("error");
    client.setExecuteFailure(() => null);
    client.injectOutput(PANE_ID, Buffer.from("5"));
    await vi.runAllTimersAsync();
    expect(current()).toBe("new");
    screen.text = "stale";
    client.injectOutput(PANE_ID, Buffer.from(" stale"));
    client.injectGap(PANE_ID);
    expect(current()).toBe("acquiring");
    const afterGap = states.length;
    client.setExecuteFailure((cmd) =>
      cmd.includes("capture-pane") ? new Error("failed") : null,
    );
    client.injectOutput(PANE_ID, Buffer.from("lost"));
    await vi.runAllTimersAsync();
    expect(states.slice(afterGap)).toMatchObject([
      { status: "error", phase: "seed" },
    ]);
    client.setExecuteFailure(() => null);
    screen.text = "picture";
    client.injectOutput(PANE_ID, Buffer.from("retry"));
    await vi.runAllTimersAsync();
    expect(current()).toBe("picture");
    client.injectOutput(PANE_ID, Buffer.from("late"));
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    expect(current()).toBe("disconnected");
    const count = states.length;
    watch.dispose();
    await vi.runAllTimersAsync();
    expect(states).toHaveLength(count);
    expect(client.held()).toEqual({
      listeners: [],
      subscriptions: [],
      sinks: 0,
    });
  });

  it("replaces the picture when a link disappears and returns between snapshots", async () => {
    const client = previewClient();
    const sink = new RecordingSink();
    const states: string[] = [];
    const watch = watchPane(client, PANE_ID, {
      sink,
      onError: vi.fn(),
      onAvailability: (state) => states.push(state),
    });
    await vi.runAllTimersAsync();
    client.injectNotification({ type: "window-close", windowId: 99 });
    await vi.runAllTimersAsync();
    expect(sink.seeds).toHaveLength(1);
    client.injectNotification({ type: "unlinked-window-close", windowId: 0 });
    client.injectNotification({ type: "window-add", windowId: 0 });
    expect(states.at(-1)).toBe("acquiring");
    await vi.runAllTimersAsync();
    expect(sink.seeds).toHaveLength(2);
    expect(states.at(-1)).toBe("live");
    watch.dispose();
  });

  it("keeps rendering through a rename but suspends immediately on a session switch", async () => {
    const client = previewClient();
    const sink = new RecordingSink();
    const states: string[] = [];
    const watch = watchPane(client, PANE_ID, {
      sink,
      onError: vi.fn(),
      onAvailability: (s) => states.push(s),
    });
    await vi.runAllTimersAsync();
    client.injectNotification({
      type: "window-renamed",
      windowId: 99,
      name: "unrelated",
    });
    await vi.runAllTimersAsync();
    expect(states).toEqual(["acquiring", "live"]);
    expect(sink.seeds).toHaveLength(1);
    client.injectNotification({
      type: "session-changed",
      sessionId: 1,
      name: "away",
    });
    expect(states.at(-1)).toBe("acquiring");
    client.injectNotification({
      type: "session-changed",
      sessionId: 0,
      name: "work",
    });
    await vi.runAllTimersAsync();
    expect(states.at(-1)).toBe("live");
    expect(sink.seeds).toHaveLength(2);
    watch.dispose();
  });
  it.each(["first write", "resume", "output gap"])(
    "recovers a failed preview capture on %s without painting stale bytes",
    async (trigger) => {
      const client = previewClient();
      const sink = new RecordingSink();
      const states: string[] = [];
      const onError = vi.fn();
      const watch = watchPane(client, PANE_ID, {
        sink,
        onError,
        onAvailability: (s) => states.push(s),
      });
      await vi.runAllTimersAsync();
      expect(states.at(-1)).toBe("live");
      if (trigger !== "first write") {
        // Move past the special first write. A later pause can still lose output.
        client.injectOutput(PANE_ID, new Uint8Array([0]));
        await vi.runAllTimersAsync();
        if (trigger === "resume")
          client.injectNotification({ type: "pause", paneId: PANE_ID });
        else client.injectGap(PANE_ID);
        expect(states.at(-1)).toBe("acquiring");
      }
      const before = sink.seeds.length;
      client.setExecuteFailure((cmd) =>
        cmd.includes("capture-pane") ? new Error("failed") : null,
      );
      if (trigger === "resume")
        client.injectNotification({ type: "continue", paneId: PANE_ID });
      client.injectOutput(PANE_ID, new Uint8Array([1]));
      client.injectOutput(PANE_ID, new Uint8Array([2]));
      await vi.runAllTimersAsync();
      expect(states.at(-1)).toBe("acquiring");
      expect(onError).toHaveBeenCalled();
      expect(sink.writes).toHaveLength(0);
      client.setExecuteFailure(() => null);
      client.injectOutput(PANE_ID, new Uint8Array([3]));
      await vi.runAllTimersAsync();
      expect(states.at(-1)).toBe("live");
      client.injectOutput(PANE_ID, new Uint8Array([4]));
      expect(sink.writes).toEqual([new Uint8Array([4])]);
      client.setConnectionState({ status: "reconnecting", attempt: 1 });
      expect(states.at(-1)).toBe("disconnected");
      client.setConnectionState({ status: "ready" });
      watch.dispose();
      await vi.runAllTimersAsync();
      expect(sink.seeds).toHaveLength(before + 1);
      expect(client.held()).toEqual({
        listeners: [],
        subscriptions: [],
        sinks: 0,
      });
    },
  );
  it("cuts the capture at its own reply and restores cursor before live output", async () => {
    const client = readyClient();
    const sink = new RecordingSink();
    const onError = vi.fn();
    const watch = watchPane(client, PANE_ID, { sink, onError });
    client.injectOutput(PANE_ID, new Uint8Array([97]));
    printAfterNextBegin(client, new Uint8Array([255]));
    await vi.runAllTimersAsync();
    client.injectOutput(PANE_ID, new Uint8Array([128]));
    expect(sink.events[0]).toBe("resize(80x24)");
    expect(sink.seeds).toHaveLength(1);
    vi.useRealTimers();
    const screen = await drawnSeed(sink.seeds[0], { cols: 80, rows: 24 });
    expect(screen.cursor).toEqual({ row: 0, col: 3 });
    expect(screen.rows[0]).toBe("abc");
    expect(sink.writes).toEqual([new Uint8Array([255]), new Uint8Array([128])]);
    expect(onError).not.toHaveBeenCalled();
    watch.dispose();
  });

  it("replaces a stale capture, resizes and recovers after dropped output", async () => {
    const client = readyClient();
    const sink = new RecordingSink();
    const onError = vi.fn();
    let count = 0;
    client.setExecuteResponse((c) =>
      c.startsWith("display-message")
        ? seedCaptureFooter({ pane_width: count <= 2 ? 80 : 90 })
        : c.includes("capture-pane")
          ? `picture-${++count}`
          : "",
    );
    const watch = watchPane(client, PANE_ID, { sink, onError });
    client.setConnectionState({ status: "reconnecting", attempt: 1 });
    client.setConnectionState({ status: "ready" });
    await vi.runAllTimersAsync();
    expect(sink.seedTexts).toHaveLength(1);
    expect(sink.seedTexts[0]).toContain("picture-2");
    client.injectLayoutChange(
      1,
      layoutString("90x24,0,0,7"),
      layoutString("90x24,0,0,7"),
      "",
    );
    await vi.runAllTimersAsync();
    expect(sink.events[2]).toBe("resize(90x24)");
    client.injectNotification({ type: "pause", paneId: PANE_ID });
    client.injectNotification({ type: "continue", paneId: PANE_ID });
    await vi.runAllTimersAsync();
    expect(sink.seedTexts.at(-1)).toContain("picture-4");
    expect(onError).not.toHaveBeenCalled();
    watch.dispose();
  });

  it.each(["resize", "seed"] as const)(
    "can dispose inside %s without continuing the handoff",
    async (phase) => {
      const client = readyClient();
      const first = new RecordingSink();
      const second = new RecordingSink();
      const onError = vi.fn();
      const watch = watchPane(client, PANE_ID, { sink: first, onError });
      first[phase] = () => watch.dispose();
      const peer = watchPane(client, PANE_ID, { sink: second, onError });
      client.injectLayoutChange(
        1,
        layoutString("90x24,0,0,7"),
        layoutString("90x24,0,0,7"),
        "",
      );
      await vi.runAllTimersAsync();
      client.injectOutput(PANE_ID, new Uint8Array([3]));
      expect(first.seeds).toHaveLength(0);
      expect(first.writes).toHaveLength(0);
      expect(second.writes).toHaveLength(1);
      expect(client.held().sinks).toBe(1);
      expect(onError).not.toHaveBeenCalled();
      peer.dispose();
      watch.dispose();
      await vi.runAllTimersAsync();
      expect(client.held()).toEqual({
        listeners: [],
        subscriptions: [],
        sinks: 0,
      });
    },
  );
  it("reports a synchronous adapter refusal and still releases the watch", async () => {
    const client = readyClient();
    const error = new Error("subscription unavailable");
    client.subscribeRaw = () => {
      throw error;
    };
    const onError = vi.fn();
    const watch = watchPane(client, PANE_ID, {
      sink: new RecordingSink(),
      onError,
    });
    await vi.runAllTimersAsync();
    expect(onError).toHaveBeenCalledWith(error, "subscribe");
    watch.dispose();
    expect(client.held().sinks).toBe(0);
  });
  it("stops a broken renderer and reports that the failure is terminal", async () => {
    const client = readyClient();
    const error = new Error("render failed");
    const sink = new RecordingSink();
    sink.seed = () => {
      throw error;
    };
    const onError = vi.fn();
    const watch = watchPane(client, PANE_ID, { sink, onError });
    await vi.runAllTimersAsync();
    expect(onError).toHaveBeenCalledWith(error, "renderer");
    expect(client.held()).toEqual({
      listeners: [],
      sinks: 0,
      subscriptions: [],
    });
    watch.dispose();
  });
  it("reports registration and capture failures independently", async () => {
    const client = readyClient();
    const onError = vi.fn();
    const sub = new Error("subscription refused");
    const capture = new Error("capture refused");
    client.setExecuteFailure((c) =>
      isSubscribe(c) ? sub : c.includes("capture-pane") ? capture : null,
    );
    const watch = watchPane(client, PANE_ID, {
      sink: new RecordingSink(),
      onError,
    });
    await vi.runAllTimersAsync();
    expect(onError).toHaveBeenCalledWith(sub, "subscribe");
    expect(onError).toHaveBeenCalledWith(capture, "seed");
    watch.dispose();
  });
});

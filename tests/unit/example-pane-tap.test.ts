// tests/unit/example-pane-tap.test.ts
//
// tapPaneToFifo reads a pane's FIFO on the event loop, whatever else is
// tapped, and lets go of it when disposed. It owns its failure policy: every
// way a tap dies reaches the owner as ONE `onReadError`, always after the call
// has returned (so an owner mid-construction never sees it), with the FIFO
// path cleaned up so a retry can succeed. PaneFirehose's reaction — re-tap
// with backoff — is checked here too, through a fake `execute`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CommandResponse } from "../../src/protocol/types.js";
// The demo resolves the package to dist/, so its errors come from there too.
import {
  TmuxCommandError,
  TransportClosedError,
} from "@promptctl/tmux-control-mode-js/protocol";
import { tapPaneToFifo } from "../../examples/web-multiplexer/server/pane-tap.js";
import { PaneFirehose } from "../../examples/web-multiplexer/server/pane-firehose.js";
import { deferred } from "../../examples/web-multiplexer/web/test-utils.js";
import { ManualClock } from "../../src/chaos/index.js";

function response(success: boolean, output: string[] = []): CommandResponse {
  return { commandNumber: 0, timestamp: 0, output, success };
}

/** Let queued microtasks and already-settled promise chains run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pane-tap-test-"));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Open pane `paneId`'s FIFO as tmux's `cat` does, without waiting: it
 *  throws ENXIO when no reader holds the FIFO open. */
function openAsTmux(paneId: number): number {
  return openSync(
    join(dir, String(paneId)),
    constants.O_WRONLY | constants.O_NONBLOCK,
  );
}

const answered = (): Promise<CommandResponse> =>
  Promise.resolve(response(true));

describe("tapPaneToFifo reads", () => {
  it("delivers a pane's bytes however many other taps sit idle", async () => {
    // More idle taps than libuv has pool threads, so a tap that read its FIFO
    // on the pool would leave none for the next tap.
    const pool = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
    const idle = Array.from({ length: pool + 1 }, (_, i) =>
      tapPaneToFifo(answered, dir, i, () => undefined),
    );
    const got = deferred<string>();
    const live = tapPaneToFifo(answered, dir, 99, (bytes) =>
      got.resolve(Buffer.from(bytes).toString()),
    );
    try {
      const writer = openAsTmux(99);
      writeSync(writer, "hello");
      closeSync(writer);
      expect(await got.promise).toBe("hello");
    } finally {
      live();
      idle.forEach((dispose) => dispose());
    }
  });

  it("lets go of the FIFO when disposed, so tmux's writer is not left writing to nobody", () => {
    const dispose = tapPaneToFifo(answered, dir, 7, () => undefined);
    const writer = openAsTmux(7);
    try {
      dispose();
      expect(() => writeSync(writer, "after")).toThrow(
        expect.objectContaining({ code: "EPIPE" }),
      );
    } finally {
      closeSync(writer);
    }
  });
});

describe("tapPaneToFifo failure policy", () => {
  it("reports a failed mkfifo through onReadError, after returning", async () => {
    const onReadError = vi.fn();
    const execute = vi.fn(() => Promise.resolve(response(true)));
    const missingDir = join(dir, "missing");

    const dispose = tapPaneToFifo(execute, missingDir, 7, () => undefined, {
      onReadError,
    });
    expect(onReadError).not.toHaveBeenCalled();
    await settle();
    expect(onReadError).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("cat >>"));
    dispose();
  });

  it("reports a rejected pipe-pane and removes the FIFO", async () => {
    const onReadError = vi.fn();
    const execute = vi.fn((command: string) =>
      command.includes("cat >>")
        ? Promise.reject(new Error("can't find pane: %7"))
        : Promise.resolve(response(true)),
    );

    tapPaneToFifo(execute, dir, 7, () => undefined, { onReadError });
    expect(statSync(join(dir, "7")).isFIFO()).toBe(true);
    await settle();
    expect(onReadError).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, "7"))).toBe(false);
  });

  it("reports a pipe-pane %error", async () => {
    const onReadError = vi.fn();
    const execute = vi.fn((command: string) =>
      Promise.resolve(response(!command.includes("cat >>"))),
    );

    tapPaneToFifo(execute, dir, 7, () => undefined, { onReadError });
    await settle();
    expect(onReadError).toHaveBeenCalledTimes(1);
  });

  it("replaces a stale path left where the FIFO goes", async () => {
    writeFileSync(join(dir, "7"), "leftover");
    const onReadError = vi.fn();
    const execute = vi.fn(() => Promise.resolve(response(true)));

    const dispose = tapPaneToFifo(execute, dir, 7, () => undefined, {
      onReadError,
    });
    await settle();
    expect(onReadError).not.toHaveBeenCalled();
    expect(statSync(join(dir, "7")).isFIFO()).toBe(true);
    dispose();
  });
});

describe("PaneFirehose tap retry", () => {
  it("re-taps a pane whose tap died, after a backoff", async () => {
    const clock = new ManualClock();
    const execute = vi.fn((command: string) => {
      if (command.startsWith("list-panes")) {
        return Promise.resolve(response(true, ["%1"]));
      }
      if (command.includes("cat >>")) return Promise.reject(new Error("gone"));
      return Promise.resolve(response(true));
    });
    const pipeAttempts = (): number =>
      execute.mock.calls.filter(([c]) => c.includes("cat >>")).length;

    const firehose = new PaneFirehose(execute, () => undefined, {
      refreshIntervalMs: 5,
      clock,
    });
    try {
      await firehose.start();
      await settle();
      expect(pipeAttempts()).toBe(1);

      // The first death waits one interval: the refresh at 5ms re-taps.
      clock.advance(4);
      await settle();
      expect(pipeAttempts()).toBe(1);
      clock.advance(1);
      await settle();
      expect(pipeAttempts()).toBe(2);

      // The second death doubles the wait: the refresh at 10ms is too soon.
      clock.advance(5);
      await settle();
      expect(pipeAttempts()).toBe(2);
      clock.advance(5);
      await settle();
      expect(pipeAttempts()).toBe(3);
    } finally {
      firehose.stop();
    }
  });
});

describe("PaneFirehose refresh failures", () => {
  it("rejects start when the first enumeration fails", async () => {
    const firehose = new PaneFirehose(
      () =>
        Promise.reject(new TmuxCommandError(response(false, ["no server"]))),
      () => undefined,
    );
    try {
      await expect(firehose.start()).rejects.toBeInstanceOf(TmuxCommandError);
    } finally {
      firehose.stop();
    }
  });

  // The refresh timer fires and forgets: a rejection there would be unhandled
  // and end the host process.
  it("warns of a failed timed refresh and leaves the taps alone", async () => {
    let lists = 0;
    const execute = vi.fn((command: string) => {
      if (!command.startsWith("list-panes")) {
        return Promise.resolve(response(true));
      }
      lists += 1;
      return lists === 1
        ? Promise.resolve(response(true, ["%1"]))
        : Promise.reject(new TmuxCommandError(response(false, ["no server"])));
    });
    const clock = new ManualClock();
    const firehose = new PaneFirehose(execute, () => undefined, {
      refreshIntervalMs: 5,
      clock,
    });
    try {
      await firehose.start();
      clock.advance(5);
      await settle();
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^\[firehose\] refresh failed: /),
      );
      // Untapping %1 would turn its pipe-pane off.
      expect(execute).not.toHaveBeenCalledWith("pipe-pane -t %1");
    } finally {
      firehose.stop();
    }
  });

  it("ends on a lost connection, leaving the report to the connection's owner", async () => {
    let lists = 0;
    const clock = new ManualClock();
    const firehose = new PaneFirehose(
      () => {
        lists += 1;
        return Promise.reject(new TransportClosedError("server exited"));
      },
      () => undefined,
      { refreshIntervalMs: 5, clock },
    );
    try {
      await expect(firehose.start()).rejects.toBeInstanceOf(
        TransportClosedError,
      );
      // Many refresh intervals pass; a dead connection is not polled again.
      clock.advance(50);
      await settle();
      expect(lists).toBe(1);
      expect(console.warn).not.toHaveBeenCalled();
      // A host still holding it hears that it has ended, not a silent success.
      await expect(firehose.start()).rejects.toThrow("firehose has ended");
    } finally {
      firehose.stop();
    }
  });
});

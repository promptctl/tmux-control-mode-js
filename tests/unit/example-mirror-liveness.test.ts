// tests/unit/example-mirror-liveness.test.ts
//
// A mirror whose pane leaves tmux ends: the registry polls `list-panes` on the
// bridge's clock, and tells each viewer of a pane no longer listed that it is
// gone.

import { afterEach, describe, expect, it, vi } from "vitest";
// The demo resolves the package to dist/; its client must come from there too.
import { TmuxClient } from "@promptctl/tmux-control-mode-js/protocol";
import { MockTmuxServer } from "../../src/mock/index.js";
import { ManualClock } from "../../src/chaos/index.js";
import {
  LIVENESS_INTERVAL_MS,
  MirrorRegistry,
  type MirrorViewer,
} from "../../examples/web-multiplexer/server/mirror-registry.js";
import type { MirrorControlFrame } from "../../examples/web-multiplexer/shared/mirror-frame.js";

/** Let queued microtasks and already-settled promise chains run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MirrorRegistry liveness", () => {
  it("ends a mirror at the first poll after its pane leaves tmux", async () => {
    let listed = ["%3"];
    const spawn = (): TmuxClient => {
      const server = new MockTmuxServer({
        respond: (command) => {
          if (command.startsWith("list-panes")) {
            return { kind: "ok", output: listed };
          }
          if (command.startsWith("display-message -p -t '%3' "))
            return { kind: "ok", output: ["80\t24\t0\t"] };
          if (
            command.startsWith("if-shell -F -t %3 ") &&
            command.includes("capture-pane")
          )
            return {
              kind: "ok",
              output: [...Array<string>(24).fill(""), "0\t"],
            };
          return undefined;
        },
      });
      const client = new TmuxClient(server);
      server.start();
      return client;
    };
    const clock = new ManualClock();
    const registry = new MirrorRegistry(spawn, clock);
    const frames: MirrorControlFrame[] = [];
    let closed = false;
    const viewer: MirrorViewer = {
      sendControl: (frame) => frames.push(frame),
      sendBytes: () => undefined,
      close: () => {
        closed = true;
      },
    };
    try {
      await registry.addViewer(3, viewer);
      expect(frames).toEqual([
        { kind: "size", cols: 80, rows: 24 },
        { kind: "viewers", count: 1 },
      ]);

      clock.advance(LIVENESS_INTERVAL_MS);
      await settle();
      expect(closed).toBe(false);

      listed = [];
      clock.advance(LIVENESS_INTERVAL_MS - 1);
      await settle();
      expect(closed).toBe(false);

      clock.advance(1);
      await settle();
      expect(frames.at(-1)).toEqual({ kind: "gone" });
      expect(closed).toBe(true);
    } finally {
      registry.close();
    }
  });
});

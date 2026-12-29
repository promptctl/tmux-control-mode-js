import { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { TmuxClient, TransportClosedError } from "../../src/protocol.js";
import {
  spawnTmux,
  type TmuxTransport,
  type TransportClose,
} from "../../src/transport/index.js";
import { deferred } from "../helpers/deferred.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";

const WATCHDOG_MS = 5_000;
const CHILD_WATCHDOG = `setTimeout(() => process.exit(124), ${WATCHDOG_MS * 2});`;
const FINAL_OUTPUT = "final output\n";

function shell(script: string, ...args: string[]): TmuxTransport {
  // The prepended -C and -u are valid POSIX sh options.
  return spawnTmux(["-c", script, "transport-fixture", ...args], {
    tmuxPath: "/bin/sh",
  });
}

function nodeChild(script: string): TmuxTransport {
  return shell('exec "$1" -e "$2"', process.execPath, script);
}

function startupChild(beforeGreeting = ""): TmuxTransport {
  return nodeChild(`
    const { closeSync, writeSync } = require("node:fs");
    ${CHILD_WATCHDOG}
    process.on("SIGTERM", () => {
      writeSync(1, ${JSON.stringify(FINAL_OUTPUT)});
      process.exit(0);
    });
    ${beforeGreeting}
    writeSync(1, ${JSON.stringify(STARTUP_GREETING)});
  `);
}

function observe(transport: TmuxTransport) {
  interface CloseObservation {
    end: TransportClose;
    output: string;
  }
  const closed = deferred<CloseObservation>();
  const closes: CloseObservation[] = [];
  let output = "";
  transport.onData((chunk) => {
    output += chunk;
  });
  transport.onClose((end) => {
    const observation = { end, output };
    closes.push(observation);
    closed.resolve(observation);
  });
  return {
    closed: closed.promise,
    closes,
    get output() {
      return output;
    },
  };
}

async function withinWatchdog<T>(promise: Promise<T>, description: string) {
  const timeout = deferred<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error(`Timed out waiting for ${description}`)),
    WATCHDOG_MS,
  );
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function stopStreamHolder(output: string): void {
  const holderPid = /^([1-9]\d*)\n/u.exec(output)?.[1];
  if (holderPid === undefined) return;
  try {
    process.kill(Number(holderPid), "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

describe("spawnTmux", () => {
  it("accepts a send on a live transport", async () => {
    const transport = shell("exec cat >/dev/null");
    const { closed } = observe(transport);
    try {
      expect(transport.send("list-windows")).toEqual({ ok: true });
    } finally {
      transport.close();
      await withinWatchdog(closed, "the fixture to close");
    }
  });

  it("settles an accepted command after stdin fails without a second send", async ({
    onTestFinished,
  }) => {
    const diagnostics = "@promptctl/tmux-control-mode-js/transport";
    const events: unknown[] = [];
    const record = (event: unknown) => {
      events.push(event);
    };
    subscribe(diagnostics, record);
    onTestFinished(() => {
      unsubscribe(diagnostics, record);
    });

    // Receiving startup proves that the still-running child's stdin was closed.
    const stderr = "diagnostic fixture: café\n";
    const transport = startupChild(`
      closeSync(0);
      writeSync(2, ${JSON.stringify(stderr)});
    `);
    const observed = observe(transport);
    const send = vi.spyOn(transport, "send");
    const client = new TmuxClient(transport);
    try {
      await client.waitForStartup(AbortSignal.timeout(WATCHDOG_MS));
      const pending = client
        .execute("display-message -p test")
        .catch((error: unknown) => error);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveReturnedWith({ ok: true });

      const [error, close] = await withinWatchdog(
        Promise.all([pending, observed.closed]),
        "the accepted command to reject and the transport to close",
      );
      expect(error).toBeInstanceOf(TransportClosedError);
      expect(error).toMatchObject({
        reason: expect.stringMatching(/transport write failed/u),
      });
      expect(close.end).toMatchObject({ kind: "error", operation: "write" });
      expect(close.output).toBe(STARTUP_GREETING + FINAL_OUTPUT);
      expect(client.connectionState).toMatchObject({
        status: "closed",
        reason: "transport-error",
      });
      expect(send).toHaveBeenCalledTimes(1);
      transport.close();
      expect(transport.send("list-windows")).toMatchObject({
        ok: false,
        closing: true,
        reason: expect.stringMatching(/transport write failed/u),
      });
      expect(observed.closes).toEqual([close]);
      const pid = expect.any(Number);
      expect(events).toHaveLength(4);
      expect(events).toEqual(
        expect.arrayContaining([
          { event: "spawn", pid },
          { event: "stdin-failure", pid },
          { event: "exit", pid, code: 0, signal: null },
          { event: "stderr-discarded", pid, codeUnits: stderr.length },
        ]),
      );
    } finally {
      send.mockRestore();
      client.close();
    }
  });

  it("refuses admission and reports a typed spawn failure", async () => {
    // An executable file cannot be a directory containing another executable.
    const transport = spawnTmux([], { tmuxPath: `${process.execPath}/tmux` });
    const { closed } = observe(transport);
    expect(transport.send("list-windows")).toMatchObject({
      ok: false,
      closing: true,
    });
    const { end } = await withinWatchdog(closed, "the spawn failure");
    expect(end).toMatchObject({
      kind: "error",
      operation: "spawn",
      cause: expect.any(Error),
    });
  });

  it("gives the caller the nonzero exit and readable startup stderr", async () => {
    const stderr = "échec au démarrage — 東京";
    const transport = shell('printf "%s\\n" "$1" >&2; exit 9', stderr);
    const { closed } = observe(transport);
    const client = new TmuxClient(transport);

    await expect(
      client.waitForStartup(AbortSignal.timeout(WATCHDOG_MS)),
    ).rejects.toThrow(stderr);
    const { end } = await withinWatchdog(closed, "the nonzero exit");
    expect(end).toEqual({ kind: "exit", code: 9, stderr });
  });

  it("reports a signal that killed the child", async () => {
    const transport = shell('kill -s TERM "$$"');
    const { closed } = observe(transport);
    const { end } = await withinWatchdog(closed, "the signaled exit");
    expect(end).toEqual({ kind: "signal", signal: "SIGTERM" });
  });

  it("refuses sends immediately on local close and delivers final stdout", async () => {
    const transport = startupChild();
    const observed = observe(transport);
    const client = new TmuxClient(transport);
    try {
      await client.waitForStartup(AbortSignal.timeout(WATCHDOG_MS));
      transport.close();
      transport.close();
      expect(transport.send("list-windows")).toMatchObject({
        ok: false,
        closing: true,
      });
      const close = await withinWatchdog(observed.closed, "local shutdown");
      expect(close).toEqual({
        end: { kind: "exit", code: 0 },
        output: STARTUP_GREETING + FINAL_OUTPUT,
      });
      expect(observed.closes).toEqual([close]);
    } finally {
      transport.close();
    }
  });

  it("delivers queued bytes and closes while a descendant holds the streams", async () => {
    const transport = shell(
      `"$1" -e "$2" &
       printf '%s\\n\\200\\237final stdout\\n' "$!"
       exit 9`,
      process.execPath,
      `${CHILD_WATCHDOG}
       process.on("exit", () => require("node:fs").writeSync(1, "holder watchdog\\n"));`,
    );
    const observed = observe(transport);
    try {
      const close = await withinWatchdog(
        observed.closed,
        "the owning process to exit",
      );
      expect(close.output).toMatch(/^\d+\n\x80\x9ffinal stdout\n$/u);
      expect(close.end).toEqual({ kind: "exit", code: 9 });
    } finally {
      transport.close();
      stopStreamHolder(observed.output);
    }
  });

  it("reports a close error when signaling fails and the child does not exit", () => {
    const transport = nodeChild(CHILD_WATCHDOG);
    const observed = observe(transport);
    const denied = Object.assign(new Error("Fixture refused termination"), {
      code: "EPERM",
    });
    const kill = vi
      .spyOn(ChildProcess.prototype, "kill")
      .mockImplementation(function (this: ChildProcess) {
        this.emit("error", denied);
        return false;
      });
    vi.useFakeTimers();
    try {
      transport.close();
      expect(transport.send("list-windows")).toMatchObject({
        ok: false,
        closing: true,
      });
      expect(observed.closes).toEqual([]);
      vi.runAllTimers();
      expect(observed.closes).toEqual([
        {
          end: { kind: "error", operation: "close", cause: denied },
          output: "",
        },
      ]);
    } finally {
      const child = kill.mock.contexts.at(0);
      kill.mockRestore();
      vi.useRealTimers();
      if (child instanceof ChildProcess) child.kill("SIGKILL");
      transport.close();
    }
  });
});

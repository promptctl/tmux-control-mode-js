import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import {
  createTransportGate,
  describeTransportClose,
} from "../protocol/transport.js";
import { rejectCompetingSocketArgs, tmuxInvocation } from "./address.js";
import type {
  SendResult,
  SpawnOptions,
  TmuxTransport,
  TransportClose,
} from "./types.js";

const STDERR_TAIL_LENGTH = 4096;
const PIPE_DRAIN_MS = 100;
const TERMINATE_GRACE_MS = 1_000;
const KILL_GRACE_MS = 100;

// [LAW:nothing-unseen] Process lifecycle evidence carries no command, environment or output text.
const diagnostics = channel("@promptctl/tmux-control-mode-js/transport");

type TransportGate = ReturnType<typeof createTransportGate>;
type ChildExit = Extract<TransportClose, { kind: "exit" | "signal" }>;
type TransportFailure = Extract<TransportClose, { kind: "error" }>;

export function spawnTmux(
  args: string[],
  options?: SpawnOptions,
): TmuxTransport {
  return spawnTmuxIn(args, options);
}

// [LAW:no-ambient-temporal-coupling] A later attachment resolves relative
// launcher and socket paths from the original working directory.
export function spawnTmuxIn(
  args: string[],
  options?: SpawnOptions,
  cwd?: string,
): TmuxTransport {
  const { binary, socketArgs, env } = tmuxInvocation(options, cwd);
  if (socketArgs.length > 0) rejectCompetingSocketArgs(args);
  const gate = createTransportGate();

  function spawnFailed(cause: unknown): void {
    gate.finish({ kind: "error", operation: "spawn", cause });
    if (diagnostics.hasSubscribers)
      diagnostics.publish({ event: "spawn-failure" });
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    // -C works with pipes. -u keeps tmux from replacing UTF-8 reply bytes.
    child = spawn(binary, ["-C", "-u", ...socketArgs, ...args], {
      stdio: "pipe",
      cwd,
      env,
    });
  } catch (cause) {
    spawnFailed(cause);
    return stoppedTransport(gate);
  }
  // A failed spawn can return without a PID or pipe streams, then emit error.
  if (!child.pid) {
    gate.stop("tmux process failed to spawn");
    child.once("error", spawnFailed);
    return stoppedTransport(gate);
  }

  return ownChild(child, gate);
}

function stoppedTransport(gate: TransportGate): TmuxTransport {
  return {
    send() {
      const refusal = gate.refusal();
      if (refusal === undefined) {
        throw new Error("Transport without a child must stop admission");
      }
      return refusal;
    },
    onData: gate.onData,
    onClose: gate.onClose,
    close() {
      // A failed launch has no process to release.
    },
  };
}

function ownChild(
  child: ChildProcessWithoutNullStreams,
  gate: TransportGate,
): TmuxTransport {
  let deadline: NodeJS.Timeout | undefined;
  let failure: TransportFailure | undefined;
  const sentSignals = new Set<string>();

  let spoke = false;
  let stderrTail = "";
  let discardedStderr = 0;

  child.once("spawn", () => {
    if (diagnostics.hasSubscribers) {
      diagnostics.publish({ event: "spawn", pid: child.pid });
    }
  });

  // [LAW:single-enforcer] exception: Node's latin1 maps each stdout byte to
  // the same code unit as bytesToLatin1. Only stderr is decoded as text.
  child.stdout.setEncoding("latin1");
  child.stdout.on("data", (chunk: string) => {
    spoke = true;
    discardedStderr += stderrTail.length;
    stderrTail = "";
    gate.data(chunk);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (spoke) {
      discardedStderr += chunk.length;
      return;
    }
    const text = stderrTail + chunk;
    stderrTail = text.slice(-STDERR_TAIL_LENGTH);
    discardedStderr += text.length - stderrTail.length;
  });

  function finish(end: TransportClose): void {
    clearTimeout(deadline);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();

    const keptStderr =
      (end.kind === "exit" || end.kind === "signal") &&
      end.stderr !== undefined;
    if (!keptStderr) discardedStderr += stderrTail.length;
    stderrTail = "";
    gate.finish(end);

    if (discardedStderr !== 0 && diagnostics.hasSubscribers) {
      diagnostics.publish({
        event: "stderr-discarded",
        pid: child.pid,
        codeUnits: discardedStderr,
      });
    }
  }

  function signalChild(signal: NodeJS.Signals): void {
    try {
      if (child.kill(signal)) sentSignals.add(signal);
    } catch (cause) {
      failure ??= { kind: "error", operation: "close", cause };
    }
  }

  function forceKill(): void {
    deadline = setTimeout(() => {
      finish(
        failure ?? {
          kind: "error",
          operation: "close",
          cause: new Error("tmux did not exit after SIGKILL"),
        },
      );
    }, KILL_GRACE_MS);
    signalChild("SIGKILL");
  }

  // [LAW:no-ambient-temporal-coupling] Stopping admission and starting the
  // owned child's shutdown are one transition. Even a broken stdin can
  // belong to a live child, so EOF and signals have a bounded escalation.
  function stop(reason: string, error?: TransportFailure): void {
    if (gate.closed) return;
    failure ??= error;
    if (!gate.stop(reason)) return;

    deadline = setTimeout(forceKill, TERMINATE_GRACE_MS);
    try {
      child.stdin.end();
    } catch (cause) {
      failure ??= { kind: "error", operation: "close", cause };
    }
    signalChild("SIGTERM");
  }

  function stdinFailed(cause: unknown): void {
    if (gate.closed) return;
    const firstFailure = failure === undefined;
    const error: TransportFailure = {
      kind: "error",
      operation: "write",
      cause,
    };
    stop(describeTransportClose(error).detail ?? "stdin failed", error);
    if (firstFailure && diagnostics.hasSubscribers) {
      diagnostics.publish({ event: "stdin-failure", pid: child.pid });
    }
  }

  child.stdin.on("error", stdinFailed);
  child.stdout.on("error", (cause: Error) => {
    stop("stdout failed", { kind: "error", operation: "read", cause });
  });
  child.stderr.on("error", (cause: Error) => {
    stop("stderr failed", { kind: "error", operation: "read", cause });
  });
  child.on("error", (cause) => {
    // After a successful launch Node can emit an error when signaling fails.
    // The exit event, or the shutdown deadline, still owns termination.
    const operation = gate.refusal() === undefined ? "transport" : "close";
    stop("tmux process error", { kind: "error", operation, cause });
  });

  child.once("exit", (code, signal) => {
    if (!gate.closed) {
      gate.stop("tmux process exited");
      clearTimeout(deadline);
      // [LAW:no-ambient-temporal-coupling] exit stops admission immediately.
      // close follows after the pipes drain, unless another process owns a copy.
      const completeDrain = () => {
        child.off("close", completeDrain);
        const end: ChildExit | undefined =
          signal !== null
            ? { kind: "signal", signal }
            : code !== null
              ? { kind: "exit", code }
              : undefined;
        if (end === undefined) {
          finish(
            failure ?? {
              kind: "error",
              operation: "transport",
              cause: new Error("tmux exited without a status"),
            },
          );
          return;
        }
        const cleanOrInducedExit =
          end.kind === "exit" ? end.code === 0 : sentSignals.has(end.signal);
        if (cleanOrInducedExit && failure !== undefined) {
          finish(failure);
          return;
        }
        // A silent child's stderr can explain startup failure. Once stdout
        // carries control traffic a wrapper's stderr can be unrelated.
        const stderr =
          end.kind === "signal" || end.code !== 0 ? stderrTail.trim() : "";
        finish(stderr === "" ? end : { ...end, stderr });
      };
      deadline = setTimeout(completeDrain, PIPE_DRAIN_MS);
      child.once("close", completeDrain);
    }
    if (diagnostics.hasSubscribers) {
      diagnostics.publish({ event: "exit", pid: child.pid, code, signal });
    }
  });

  return {
    send(command: string): SendResult {
      const line = gate.prepare(command);
      if (typeof line !== "string") return line;
      try {
        child.stdin.write(line, (cause) => {
          if (cause != null) stdinFailed(cause);
        });
      } catch (cause) {
        stdinFailed(cause);
      }
      return gate.refusal() ?? { ok: true };
    },
    onData: gate.onData,
    onClose: gate.onClose,
    close() {
      stop("transport closing");
    },
  };
}

// src/connectors/websocket/heartbeat.ts
// [LAW:decomposition] One heartbeat owns the interval and the current
// probe for both transport-level and application-level ping/pong.
import type { DurationMs, HeartbeatInterval } from "./limits.js";

export interface HeartbeatCadence {
  readonly intervalMs: HeartbeatInterval;
  readonly timeoutMs: DurationMs;
}

export interface HeartbeatHandlers<Token> {
  /** Allocate the correlation token the matching pong echoes. */
  nextToken(): Token;
  /** Send the probe. A transport with asynchronous write errors reports
   *  them through the callback for this probe. */
  ping(token: Token, reportFailure: (cause: unknown) => void): void;
  /** Observe a send refusal immediately. The pong deadline still applies. */
  onPingError?(cause: unknown): void;
  onTimeout(): void;
}

interface Probe<Token> {
  readonly deadline: ReturnType<typeof setTimeout>;
  status:
    | { readonly kind: "preparing" }
    | { readonly kind: "awaiting-pong"; readonly token: Token }
    | { readonly kind: "refused" };
}

interface RunningHeartbeat<Token> {
  readonly interval: ReturnType<typeof setInterval>;
  probe: Probe<Token> | undefined;
}

export class Heartbeat<Token> {
  private running: RunningHeartbeat<Token> | undefined;

  constructor(
    private readonly cadence: HeartbeatCadence,
    private readonly handlers: HeartbeatHandlers<Token>,
  ) {}

  start(): void {
    if (this.running !== undefined || this.cadence.intervalMs === 0) return;
    const running: RunningHeartbeat<Token> = {
      interval: setInterval(() => this.ping(running), this.cadence.intervalMs),
      probe: undefined,
    };
    running.interval.unref?.();
    this.running = running;
  }

  onPong(token: Token): void {
    const running = this.running;
    const probe = running?.probe;
    if (running === undefined || probe?.status.kind !== "awaiting-pong") return;
    if (probe.status.token !== token) return;
    running.probe = undefined;
    clearTimeout(probe.deadline);
  }

  stop(): void {
    const running = this.running;
    if (running === undefined) return;
    this.running = undefined;
    clearInterval(running.interval);
    if (running.probe !== undefined) clearTimeout(running.probe.deadline);
  }

  private ping(running: RunningHeartbeat<Token>): void {
    if (this.running !== running || running.probe !== undefined) return;
    // [LAW:no-ambient-temporal-coupling] Own the deadline before entering
    // the transport. It can echo a pong or stop and restart synchronously.
    const probe: Probe<Token> = {
      deadline: setTimeout(() => {
        if (this.running !== running || running.probe !== probe) return;
        running.probe = undefined;
        this.handlers.onTimeout();
      }, this.cadence.timeoutMs),
      status: { kind: "preparing" },
    };
    running.probe = probe;
    probe.deadline.unref?.();

    const reportFailure = (cause: unknown) => {
      if (this.running !== running || running.probe !== probe) return;
      if (probe.status.kind === "refused") return;
      // [LAW:no-silent-failure] Record the refusal before reporting it. Keep
      // the existing deadline for liveness, and stop accepting this token.
      probe.status = { kind: "refused" };
      this.handlers.onPingError?.(cause);
    };
    try {
      const token = this.handlers.nextToken();
      if (this.running !== running) return;
      probe.status = { kind: "awaiting-pong", token };
      this.handlers.ping(token, reportFailure);
    } catch (cause) {
      reportFailure(cause);
    }
  }
}

// [LAW:decomposition] Owns the outstanding tickets, capacity and deadlines
// for one connection.

import type { DurationMs, PositiveInt } from "./limits.js";

export interface CallTicket {
  readonly id: string;
  readonly startedAt: number;
  readonly ended: Promise<undefined>;
}

interface PendingCall {
  readonly ticket: CallTicket;
  readonly deadline: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly end: () => void;
}

type Admission =
  | { readonly kind: "capacity" }
  | { readonly kind: "rate" }
  | { readonly kind: "admitted"; readonly ticket: CallTicket };

export class CallPump {
  private readonly inflight = new Map<string, PendingCall>();

  constructor(
    private readonly maxInflight: PositiveInt,
    private readonly requestTimeoutMs: DurationMs,
    private readonly onTimeout: (ticket: CallTicket) => void,
  ) {}

  has(id: string): boolean {
    return this.inflight.has(id);
  }

  admit(id: string, withinRate: () => boolean): Admission {
    if (this.inflight.has(id)) {
      throw new Error("Duplicate calls must be rejected before admission");
    }
    if (this.inflight.size >= this.maxInflight) return { kind: "capacity" };
    if (!withinRate()) return { kind: "rate" };

    const startedAt = performance.now();
    let end!: () => void;
    const ended = new Promise<undefined>((resolve) => {
      end = () => resolve(undefined);
    });
    const ticket: CallTicket = { id, startedAt, ended };
    const timer = setTimeout(() => this.expire(pending), this.requestTimeoutMs);
    timer.unref?.();
    const pending = {
      ticket,
      deadline: startedAt + this.requestTimeoutMs,
      timer,
      end,
    };
    this.inflight.set(id, pending);
    return { kind: "admitted", ticket };
  }

  isActive(ticket: CallTicket): boolean {
    return this.active(ticket) !== undefined;
  }

  complete(ticket: CallTicket): boolean {
    const pending = this.active(ticket);
    if (pending === undefined) return false;
    this.remove(pending);
    return true;
  }

  drain(): CallTicket[] {
    const tickets: CallTicket[] = [];
    for (const pending of this.inflight.values()) {
      this.remove(pending);
      tickets.push(pending.ticket);
    }
    return tickets;
  }

  // [LAW:no-ambient-temporal-coupling] The ticket carries this admission's
  // identity through awaits and reentry. A reused wire id is a new ticket.
  // Check the clock as well as the timer: synchronous host code may have
  // already passed the deadline before the event loop can fire the timer.
  private active(ticket: CallTicket): PendingCall | undefined {
    const pending = this.inflight.get(ticket.id);
    if (pending?.ticket !== ticket) return undefined;
    if (performance.now() >= pending.deadline) {
      this.expire(pending);
      return undefined;
    }
    return pending;
  }

  private expire(pending: PendingCall): void {
    if (this.inflight.get(pending.ticket.id) !== pending) return;
    this.remove(pending);
    this.onTimeout(pending.ticket);
  }

  private remove({ ticket, timer, end }: PendingCall): void {
    this.inflight.delete(ticket.id);
    clearTimeout(timer);
    end();
  }
}

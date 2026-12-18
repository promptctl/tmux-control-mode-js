// examples/web-multiplexer/web/firehose-feed.ts
// The page's firehose: share one tap across consumers while capture is enabled.
//
// [LAW:single-enforcer] The one owner of whether a tap is open. The first
//   subscription opens one, the last disposer closes it, and a tap that ends
//   without being asked is reopened here, after a backoff, for as long as it
//   is still wanted. No consumer opens, closes or re-arms the taps itself.

import { StateChannel, subscribe, type Subscribers } from "./fan-out.ts";
import type {
  FirehoseHandler,
  FirehoseStatus,
  FirehoseStatusHandler,
} from "./bridge.ts";
import type { Clock } from "../shared/clock.ts";
import { describeError } from "../shared/describe-error.ts";

/** One open tap, as a transport serves it. The feed closes every tap it
 *  opens exactly once: when the last handler goes, or when the tap ends. */
export interface FirehoseTap {
  close(): void;
}

/** How a tap ended without being asked. */
export type TapEnd =
  /** The tap went away (its socket closed, its tmux connection ended); a new
   *  one may work. */
  | { readonly kind: "lost"; readonly reason: string }
  /** The tap broke the firehose protocol, as any tap from the same server
   *  would. */
  | { readonly kind: "protocol-error"; readonly reason: string };

/** What a tap tells its owner, from the moment `OpenFirehose` is called. */
export interface FirehoseTapEvents {
  /** The tap's transport is open: the tap delivers from now on. */
  readonly opened: () => void;
  /** One chunk of a pane's bytes. */
  readonly bytes: FirehoseHandler;
  /** The tap ended without being asked. */
  readonly ended: (end: TapEnd) => void;
  /** A failure that ended nothing, such as a close the transport refused. */
  readonly failed: (message: string) => void;
}

/** Open a tap: a firehose socket, or the main process's taps over IPC. */
export type OpenFirehose = (events: FirehoseTapEvents) => FirehoseTap;

/** The wait before reopening a tap that ended with no byte since the last
 *  end; each further such end doubles it, up to `MAX_REOPEN_MS`. */
export const FIRST_REOPEN_MS = 500;
export const MAX_REOPEN_MS = 30_000;

// [LAW:types-are-the-program] `id` names the tap whose events count: a tap
//   the feed has let go of may still speak. `ends` counts the ends since a
//   tap last delivered a byte, which sets the next wait. `tap` is null while
//   `OpenFirehose` runs, so whatever a tap reports from inside the call lands
//   like any other event. `delivering` is whether its transport has opened.
type Slot =
  | { readonly kind: "idle" }
  | {
      readonly kind: "tapped";
      readonly id: number;
      readonly ends: number;
      readonly tap: FirehoseTap | null;
      readonly delivering: boolean;
    }
  | {
      readonly kind: "waiting";
      readonly ends: number;
      readonly reason: string;
      readonly waitMs: number;
      readonly cancel: () => void;
    }
  | { readonly kind: "failed"; readonly reason: string };

const IDLE = { kind: "idle" } as const;
const SUSPENDED: FirehoseStatus = { kind: "suspended" };
const OPENING: FirehoseStatus = { kind: "opening" };
const OPEN: FirehoseStatus = { kind: "open" };
const CLOSED: FirehoseStatus = { kind: "closed" };

export class FirehoseFeed {
  private slot: Slot = IDLE;
  // [LAW:one-source-of-truth] Detach outlives individual subscriptions.
  // A protocol failure lasts until the last subscriber leaves.
  private enabled = true;
  private lastId = 0;
  private readonly handlers: Subscribers<FirehoseHandler> = new Set();
  private readonly statuses: StateChannel<FirehoseStatus>;

  constructor(
    private readonly open: OpenFirehose,
    private readonly clock: Clock,
    private readonly report: (message: string) => void,
    private readonly onHandlerThrow: (err: unknown) => void,
  ) {
    this.statuses = new StateChannel(CLOSED, onHandlerThrow);
  }

  /** Where the feed stands, as its status handlers last heard. */
  get status(): FirehoseStatus {
    return this.statuses.current;
  }

  /** Receive the firehose's bytes; the firehose is open while any do. */
  subscribe(handler: FirehoseHandler): () => void {
    const unsubscribe = subscribe(this.handlers, handler);
    this.reconcile();
    return () => {
      unsubscribe();
      this.reconcile();
    };
  }

  /**
   * Hear where the feed stands, then each move it makes. A status
   * subscription does not open the firehose.
   */
  onStatus(handler: FirehoseStatusHandler): () => void {
    return this.statuses.subscribe(handler);
  }

  /** [LAW:no-ambient-temporal-coupling] Detach closes the tap or cancels
   * its retry. Subscriptions survive until their own disposers run. */
  suspend(): void {
    this.enabled = false;
    this.reconcile();
  }

  resume(): void {
    this.enabled = true;
    this.reconcile();
  }

  private reconcile(): void {
    const wanted = this.handlers.size > 0;
    const slot = this.slot;
    if (wanted && slot.kind === "failed") return;
    if (wanted && this.enabled) {
      if (slot.kind === "idle") this.openTap(0);
      return;
    }
    this.slot = IDLE;
    if (slot.kind === "tapped") slot.tap?.close();
    if (slot.kind === "waiting") slot.cancel();
    this.announce(IDLE);
  }

  private openTap(ends: number): void {
    const id = ++this.lastId;
    const opening: Slot = {
      kind: "tapped",
      id,
      ends,
      tap: null,
      delivering: false,
    };
    this.slot = opening;
    this.announce(opening);
    if (this.slot !== opening) return;
    let tap: FirehoseTap;
    try {
      tap = this.open({
        opened: () => this.opened(id),
        bytes: (paneId, data) => this.bytes(id, paneId, data),
        ended: (end) => this.ended(id, end),
        failed: (message) => this.report(`firehose: ${message}`),
      });
    } catch (err) {
      // [LAW:no-silent-failure] An open that throws is an end like any
      //   other: counted, backed off and reported.
      this.ended(id, {
        kind: "lost",
        reason: `opening failed: ${describeError(err)}`,
      });
      return;
    }
    const slot = this.slot;
    // The tap ended or was let go while it opened: it is no longer this feed's.
    if (!holdsTap(slot, id)) {
      tap.close();
      return;
    }
    this.slot = { ...slot, tap };
  }

  private opened(id: number): void {
    const slot = this.slot;
    if (!holdsTap(slot, id) || slot.delivering) return;
    const open: Slot = { ...slot, delivering: true };
    this.slot = open;
    this.announce(open);
  }

  private bytes(id: number, paneId: number, data: Uint8Array): void {
    const slot = this.slot;
    if (!holdsTap(slot, id)) return;
    // A byte shows the tap works: its transport is open, and the next end
    // waits the shortest time.
    if (slot.ends !== 0 || !slot.delivering) {
      const open: Slot = { ...slot, ends: 0, delivering: true };
      this.slot = open;
      if (!slot.delivering) this.announce(open);
    }
    // [LAW:no-ambient-temporal-coupling] A handler can detach the feed
    // and reset the next reader before this chunk reaches it.
    for (const entry of [...this.handlers]) {
      if (!holdsTap(this.slot, id)) break;
      if (!this.handlers.has(entry)) continue;
      try {
        entry.handler(paneId, data);
      } catch (err) {
        this.onHandlerThrow(err);
      }
    }
  }

  private ended(id: number, end: TapEnd): void {
    const slot = this.slot;
    if (!holdsTap(slot, id)) return;
    // The slot moves before the tap closes: a close may report this end again.
    const next = this.afterEnd(slot.ends, end);
    this.slot = next;
    // A tap still inside `OpenFirehose` is closed once the call hands it over.
    slot.tap?.close();
    // [LAW:no-silent-failure] Each end is reported once, with what follows it.
    this.report(
      next.kind === "waiting"
        ? `firehose ended: ${end.reason}; reopening in ${next.waitMs / 1000}s`
        : `firehose stopped: ${end.reason}`,
    );
    this.announce(next);
  }

  private afterEnd(ends: number, end: TapEnd): Slot {
    switch (end.kind) {
      case "lost": {
        const nextEnds = ends + 1;
        const waitMs = Math.min(
          FIRST_REOPEN_MS * 2 ** (nextEnds - 1),
          MAX_REOPEN_MS,
        );
        return {
          kind: "waiting",
          ends: nextEnds,
          reason: end.reason,
          waitMs,
          cancel: this.clock.after(waitMs, () => this.openTap(nextEnds)),
        };
      }
      case "protocol-error":
        // A tap that broke the protocol is final while wanted: the next one
        // would break it the same way.
        return { kind: "failed", reason: end.reason };
    }
  }

  /** Tell the status handlers the feed reached `slot`, unless a later move
   *  has already superseded it (that move announces itself). */
  private announce(slot: Slot): void {
    if (this.slot !== slot) return;
    const status = statusOf(slot, this.handlers.size > 0);
    if (status !== this.status) this.statuses.announce(status);
  }
}

function holdsTap(
  slot: Slot,
  id: number,
): slot is Extract<Slot, { kind: "tapped" }> {
  return slot.kind === "tapped" && slot.id === id;
}

function statusOf(slot: Slot, wanted: boolean): FirehoseStatus {
  switch (slot.kind) {
    case "idle":
      return wanted ? SUSPENDED : CLOSED;
    case "tapped":
      return slot.delivering ? OPEN : OPENING;
    case "waiting":
      return {
        kind: "reopening",
        attempt: slot.ends,
        reason: slot.reason,
        waitMs: slot.waitMs,
      };
    case "failed":
      return { kind: "failed", reason: slot.reason };
  }
}

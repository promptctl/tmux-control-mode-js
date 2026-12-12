// examples/web-multiplexer/web/firehose-feed.ts
// The page's firehose: share one tap across consumers while capture is enabled.
//
// [LAW:single-enforcer] The one owner of whether a tap is open. The first
//   subscription opens one, the last disposer closes it, and a tap that ends
//   without being asked is reopened here, after a backoff, for as long as it
//   is still wanted. No consumer opens, closes or re-arms the taps itself.

import {
  StateChannel,
  notifyEach,
  subscribe,
  type Subscribers,
} from "./fan-out.ts";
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
  | { readonly kind: "suspended" }
  | { readonly kind: "unwanted" }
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

const UNWANTED = { kind: "unwanted" } as const;
const OPENING: FirehoseStatus = { kind: "opening" };
const OPEN: FirehoseStatus = { kind: "open" };
const CLOSED: FirehoseStatus = { kind: "closed" };

export class FirehoseFeed {
  private slot: Slot = UNWANTED;
  private lastId = 0;
  private readonly handlers: Subscribers<FirehoseHandler> = new Set();
  private readonly statuses: StateChannel<FirehoseStatus>;

  constructor(
    private readonly open: OpenFirehose,
    private readonly clock: Clock,
    private readonly report: (message: string) => void,
    private readonly onHandlerThrow: (err: unknown) => void,
  ) {
    this.statuses = new StateChannel(statusOf(UNWANTED), onHandlerThrow);
  }

  /** Where the feed stands, as its status handlers last heard. */
  get status(): FirehoseStatus {
    return this.statuses.current;
  }

  /** Receive the firehose's bytes; the firehose is open while any do. */
  subscribe(handler: FirehoseHandler): () => void {
    const unsubscribe = subscribe(this.handlers, handler);
    if (this.slot.kind === "unwanted") this.openTap(0);
    return () => {
      unsubscribe();
      if (this.handlers.size === 0 && this.slot.kind !== "suspended")
        this.release(UNWANTED);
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
    if (this.slot.kind !== "suspended") this.release({ kind: "suspended" });
  }

  resume(): void {
    if (this.slot.kind !== "suspended") return;
    this.slot = UNWANTED;
    if (this.handlers.size > 0) this.openTap(0);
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
    notifyEach(this.handlers, this.onHandlerThrow, paneId, data);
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

  private release(
    next: Extract<Slot, { kind: "unwanted" | "suspended" }>,
  ): void {
    const slot = this.slot;
    this.slot = next;
    switch (slot.kind) {
      case "suspended":
      case "unwanted":
        return;
      case "tapped":
        slot.tap?.close();
        break;
      case "waiting":
        slot.cancel();
        break;
      case "failed":
        break;
    }
    this.announce(next);
  }

  /** Tell the status handlers the feed reached `slot`, unless a later move
   *  has already superseded it (that move announces itself). */
  private announce(slot: Slot): void {
    if (this.slot !== slot) return;
    this.statuses.announce(statusOf(slot));
  }
}

function holdsTap(
  slot: Slot,
  id: number,
): slot is Extract<Slot, { kind: "tapped" }> {
  return slot.kind === "tapped" && slot.id === id;
}

function statusOf(slot: Slot): FirehoseStatus {
  switch (slot.kind) {
    case "suspended":
    case "unwanted":
      return CLOSED;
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

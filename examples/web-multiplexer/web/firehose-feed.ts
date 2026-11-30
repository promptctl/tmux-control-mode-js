// examples/web-multiplexer/web/firehose-feed.ts
// The page's firehose: open exactly while some consumer subscribes to it.
//
// [LAW:single-enforcer] The one owner of whether a tap is open. The first
//   subscription opens one, the last disposer closes it, and a tap that ends
//   without being asked is reopened here, after a backoff, for as long as it
//   is still wanted. No consumer opens, closes or re-arms the taps itself.

import { notifyEach, subscribe } from "./fan-out.ts";
import type { FirehoseHandler } from "./bridge.ts";
import type { Clock } from "../shared/clock.ts";

/** One open tap, as a transport serves it. The feed closes every tap it
 *  opens exactly once: when the last handler goes, or when the tap ends. */
export interface FirehoseTap {
  close(): void;
}

/** What a tap tells its owner. None of these fires during `OpenFirehose`. */
export interface FirehoseTapEvents {
  /** One chunk of a pane's bytes. */
  readonly bytes: FirehoseHandler;
  /** The tap ended without being asked; `reason` says why. */
  readonly ended: (reason: string) => void;
  /** A failure that ended nothing, such as a close the transport refused. */
  readonly failed: (message: string) => void;
}

/** Open a tap: a firehose socket, or the main process's taps over IPC. */
export type OpenFirehose = (events: FirehoseTapEvents) => FirehoseTap;

/** The wait before reopening a tap that ended with no byte since the last
 *  end; each further such end doubles it, up to `MAX_REOPEN_MS`. */
export const FIRST_REOPEN_MS = 500;
export const MAX_REOPEN_MS = 30_000;

// [LAW:types-are-the-program] `ends` counts the ends since a tap last
//   delivered a byte, which sets the next wait.
type Slot =
  | { readonly kind: "unwanted" }
  | { readonly kind: "open"; readonly tap: FirehoseTap; readonly ends: number }
  | {
      readonly kind: "waiting";
      readonly cancel: () => void;
      readonly ends: number;
    };

export class FirehoseFeed {
  private slot: Slot = { kind: "unwanted" };
  private readonly handlers = new Set<FirehoseHandler>();

  constructor(
    private readonly open: OpenFirehose,
    private readonly clock: Clock,
    private readonly report: (message: string) => void,
    private readonly onHandlerThrow: (err: unknown) => void,
  ) {}

  /** Receive the firehose's bytes; the firehose is open while any do. */
  subscribe(handler: FirehoseHandler): () => void {
    const unsubscribe = subscribe(this.handlers, handler);
    if (this.slot.kind === "unwanted") this.openTap(0);
    return () => {
      unsubscribe();
      if (this.handlers.size === 0) this.release();
    };
  }

  private openTap(ends: number): void {
    // The events name the tap they came from: a tap this feed has let go of
    // may still speak, and only the current one counts.
    const tap: FirehoseTap = this.open({
      bytes: (paneId, data) => this.bytes(tap, paneId, data),
      ended: (reason) => this.ended(tap, reason),
      failed: (message) => this.report(`firehose: ${message}`),
    });
    this.slot = { kind: "open", tap, ends };
  }

  private bytes(tap: FirehoseTap, paneId: number, data: Uint8Array): void {
    const slot = this.slot;
    if (slot.kind !== "open" || slot.tap !== tap) return;
    // A byte shows the tap works, so the next end waits the shortest time.
    this.slot = slot.ends === 0 ? slot : { kind: "open", tap, ends: 0 };
    notifyEach(this.handlers, this.onHandlerThrow, paneId, data);
  }

  private ended(tap: FirehoseTap, reason: string): void {
    const slot = this.slot;
    if (slot.kind !== "open" || slot.tap !== tap) return;
    const ends = slot.ends + 1;
    const wait = Math.min(FIRST_REOPEN_MS * 2 ** (ends - 1), MAX_REOPEN_MS);
    // The slot moves before the tap closes: a close may report this end again.
    this.slot = {
      kind: "waiting",
      cancel: this.clock.after(wait, () => this.openTap(ends)),
      ends,
    };
    slot.tap.close();
    // [LAW:no-silent-failure] Each end is reported once, with its reopening.
    this.report(`firehose ended: ${reason}; reopening in ${wait / 1000}s`);
  }

  private release(): void {
    const slot = this.slot;
    this.slot = { kind: "unwanted" };
    if (slot.kind === "open") slot.tap.close();
    if (slot.kind === "waiting") slot.cancel();
  }
}

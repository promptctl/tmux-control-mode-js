// examples/web-multiplexer/web/subscription.ts
// A store's hold on one bridge subscription, open while the store wants it.
//
// [LAW:single-enforcer] The one open/close rule every store that taps the
//   firehose follows: opening an open hold and closing a closed one do
//   nothing, and `active` is read off the hold itself.

import { makeAutoObservable, observable } from "mobx";
import type { FirehoseHandler, TmuxBridge } from "./bridge.ts";

// [LAW:types-are-the-program] A closed hold has no disposer to call twice.
type Held =
  | { readonly kind: "closed" }
  | { readonly kind: "open"; readonly dispose: () => void };

const CLOSED: Held = { kind: "closed" };

export class Subscription {
  private held: Held = CLOSED;

  /** `subscribe` opens the subscription and returns its disposer. */
  constructor(private readonly subscribe: () => () => void) {
    makeAutoObservable<Subscription, "held" | "subscribe">(this, {
      held: observable.ref,
      subscribe: false,
    });
  }

  /** Whether the subscription is open. */
  get active(): boolean {
    return this.held.kind === "open";
  }

  /** Open the subscription, unless it is open already. */
  open(): void {
    if (this.held.kind === "open") return;
    this.held = { kind: "open", dispose: this.subscribe() };
  }

  /** Close the subscription, unless it is closed already. */
  close(): void {
    const held = this.held;
    if (held.kind === "closed") return;
    // Closed before the disposer runs: whatever the disposer sets off finds
    // the hold already closed.
    this.held = CLOSED;
    held.dispose();
  }
}

/** [LAW:no-ambient-temporal-coupling] A live view reads one continuous
 * stream. A gap ends it just like leaving the view, even if the next tap
 * reuses the same pane IDs. Recordings have their own end policy. */
export function readFirehose(
  bridge: TmuxBridge,
  reset: () => void,
  receive: FirehoseHandler,
): () => void {
  const offStatus = bridge.onFirehoseStatus(({ kind }) => {
    if (kind === "suspended" || kind === "reopening" || kind === "failed")
      reset();
  });
  const offBytes = bridge.onFirehose(receive);
  return () => {
    offStatus();
    offBytes();
    reset();
  };
}

/** [LAW:one-type-per-behavior] Each view drains its pane buffers on its
 * own cadence. Reset both the queued chunks and the parser between taps. */
export function bufferFirehose<T>(
  bridge: TmuxBridge,
  panes: Map<number, T[]>,
  decode: (data: Uint8Array) => T,
  reset: () => void,
): () => void {
  return readFirehose(bridge, reset, (paneId, data) => {
    let chunks = panes.get(paneId);
    if (chunks === undefined) {
      chunks = [];
      panes.set(paneId, chunks);
    }
    chunks.push(decode(data));
  });
}

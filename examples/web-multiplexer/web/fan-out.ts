// examples/web-multiplexer/web/fan-out.ts
// Handler sets: subscribe with a disposer, and deliver to each handler in
// isolation.

import { DeliveryQueue } from "@promptctl/tmux-control-mode-js/protocol";

/** One subscribe call's entry. */
export interface Subscriber<H> {
  readonly handler: H;
}

/**
 * The handlers subscribed to one channel, one entry per subscribe call.
 * [LAW:types-are-the-program] An entry, not the function, is the
 * subscription: the same function subscribed twice is two subscriptions, and
 * each disposer removes only its own.
 */
export type Subscribers<H> = Set<Subscriber<H>>;

/** Add `handler` to `subscribers` as a new entry, with the disposer that
 *  removes that entry only and is safe twice. */
function enter<H>(
  subscribers: Subscribers<H>,
  handler: H,
): readonly [Subscriber<H>, () => void] {
  const entry: Subscriber<H> = { handler };
  subscribers.add(entry);
  return [
    entry,
    () => {
      subscribers.delete(entry);
    },
  ];
}

/** Add `handler` to `subscribers`; the returned disposer removes this
 *  subscription only, and is safe twice. */
export function subscribe<H>(
  subscribers: Subscribers<H>,
  handler: H,
): () => void {
  return enter(subscribers, handler)[1];
}

/**
 * Call every handler subscribed when the delivery starts, each in isolation: a
 * handler's throw would otherwise stop the handlers after it and surface in
 * whoever is delivering. [LAW:no-silent-failure] The throw goes to `onThrow`.
 */
export function notifyEach<A extends unknown[]>(
  subscribers: ReadonlySet<Subscriber<(...args: A) => void>>,
  onThrow: (err: unknown) => void,
  ...args: A
): void {
  for (const { handler } of [...subscribers]) {
    try {
      handler(...args);
    } catch (err) {
      onThrow(err);
    }
  }
}

/**
 * A state, and each change to it, told to its handlers.
 * [LAW:no-ambient-temporal-coupling] Handlers hear states in the order they
 *   were announced, each after the one before has reached them all: a handler
 *   whose reaction announces again queues that state behind the one the
 *   handlers after it have yet to hear. A state reaches the handlers
 *   subscribed when it was announced, and a handler that subscribes later
 *   hears the state last announced, queued in that same order, so no older
 *   state reaches it after a newer one.
 */
export class StateChannel<S> {
  private readonly subscribers: Subscribers<(state: S) => void> = new Set();
  private readonly delivery = new DeliveryQueue();

  constructor(
    private state: S,
    private readonly onThrow: (err: unknown) => void,
  ) {}

  /** The state last announced: what the handlers have heard, or are queued
   *  to hear. */
  get current(): S {
    return this.state;
  }

  /** Hear the current state, then each one announced after. A handler that
   *  throws on hearing it is reported like any other, and still has its
   *  disposer. */
  subscribe(handler: (state: S) => void): () => void {
    const [entry, dispose] = enter(this.subscribers, handler);
    this.deliver(this.state, [entry]);
    return dispose;
  }

  announce(state: S): void {
    this.state = state;
    this.deliver(state, [...this.subscribers]);
  }

  /** Queue `state` for `recipients`: those still subscribed when it lands. */
  private deliver(
    state: S,
    recipients: readonly Subscriber<(state: S) => void>[],
  ): void {
    this.delivery.step(() =>
      this.delivery.post(
        (s: S) =>
          notifyEach(
            new Set(recipients.filter((r) => this.subscribers.has(r))),
            this.onThrow,
            s,
          ),
        state,
      ),
    );
  }
}

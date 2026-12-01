// tests/helpers/fake-transport.ts
// A TmuxTransport a test writes tmux's side of: it records what the client
// sends, and delivers what the test feeds, as one read per feed.

import type { SendResult, TmuxTransport } from "../../src/transport/types.js";

export interface FakeTransport extends TmuxTransport {
  /** What the client wrote, one entry per send. */
  readonly sent: string[];
  /**
   * What the next send does with what it was given, instead of recording
   * it: returns, or throws.
   */
  next: ((written: string) => SendResult) | undefined;
  /** Deliver `chunk` to the client as one read of tmux's output. */
  feed(chunk: string): void;
  /** Close the transport, as tmux's exit or a dropped connection does. */
  triggerClose(reason?: string): void;
}

export function createFakeTransport(): FakeTransport {
  const dataCallbacks: ((chunk: string) => void)[] = [];
  const closeCallbacks: ((reason?: string) => void)[] = [];
  const t: FakeTransport = {
    sent: [],
    next: undefined,
    send(command: string) {
      const next = t.next;
      t.next = undefined;
      if (next !== undefined) return next(command);
      t.sent.push(command);
      return { ok: true } as const;
    },
    onData: (cb) => void dataCallbacks.push(cb),
    onClose: (cb) => void closeCallbacks.push(cb),
    close: () => {},
    feed: (chunk) => dataCallbacks.forEach((cb) => cb(chunk)),
    triggerClose: (reason) => closeCallbacks.forEach((cb) => cb(reason)),
  };
  return t;
}

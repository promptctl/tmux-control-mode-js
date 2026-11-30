// examples/web-multiplexer/web/fan-out.ts
// Handler sets: subscribe with a disposer, and deliver to each handler in
// isolation.

/** Add `h` to `handlers`; the returned disposer removes it, and is safe twice. */
export function subscribe<H>(handlers: Set<H>, h: H): () => void {
  handlers.add(h);
  return () => {
    handlers.delete(h);
  };
}

/**
 * Call every handler subscribed when the delivery starts, each in isolation: a
 * handler's throw would otherwise stop the handlers after it and surface in
 * whoever is delivering. [LAW:no-silent-failure] The throw goes to `onThrow`.
 */
export function notifyEach<A extends unknown[]>(
  handlers: ReadonlySet<(...args: A) => void>,
  onThrow: (err: unknown) => void,
  ...args: A
): void {
  for (const h of [...handlers]) {
    try {
      h(...args);
    } catch (err) {
      onThrow(err);
    }
  }
}

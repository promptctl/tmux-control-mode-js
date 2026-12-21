// [LAW:single-enforcer] Isolate host callbacks like DOM event listeners.
// One throw reaches the host's uncaught-error channel without interrupting
// delivery to peers or rejecting a command promise.

export type Listener<T> = (value: T) => void;

export function deliver<T>(
  listeners: Set<Listener<T>> | readonly Listener<T>[],
  value: T,
): void {
  // [LAW:no-ambient-temporal-coupling] A live Set iterator visits listeners
  // added during dispatch, so re-arming a listener can repeat the same
  // event forever. Snapshot recipients but honor cancellations immediately.
  const live = listeners instanceof Set ? listeners : undefined;
  if (live?.size === 0) return;
  for (const cb of live ? [...live] : listeners) {
    if (live && !live.has(cb)) continue;
    try {
      cb(value);
    } catch (err) {
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

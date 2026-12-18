// [LAW:single-enforcer] Isolate host callbacks like DOM event listeners.
// One throw reaches the host's uncaught-error channel without interrupting
// delivery to peers or rejecting a command promise.

export type Listener<T> = (value: T) => void;

export function deliver<T>(listeners: Iterable<Listener<T>>, value: T): void {
  for (const cb of listeners) {
    try {
      cb(value);
    } catch (err) {
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

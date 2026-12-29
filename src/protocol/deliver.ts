// [LAW:single-enforcer] Isolate host callbacks like DOM event listeners.
// One throw reaches the host's uncaught-error channel without interrupting
// delivery to peers or rejecting a command promise.

export type Listener<T> = (value: T) => void;

export function reportToHost(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

export function invoke<T>(callback: Listener<T>, value: T): void {
  try {
    callback(value);
  } catch (error) {
    reportToHost(error);
  }
}

export function deliver<T>(listeners: readonly Listener<T>[], value: T): void {
  // Array dispatch uses the length at entry, so appending a registration
  // during a transport read cannot add it to the current event.
  listeners.forEach((callback) => invoke(callback, value));
}

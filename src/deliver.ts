import type { Listener } from "./protocol/deliver.js";

export {
  deliver,
  invoke,
  reportToHost,
  type Listener,
} from "./protocol/deliver.js";

/** [LAW:no-ambient-temporal-coupling] Snapshot active registrations before
 *  dispatch. Each one checks its identity so cancellation takes effect even
 *  when the same callback is registered again during delivery. */
export class Listeners<T> {
  private readonly entries = new Map<Listener<T>, Listener<T>>();

  get size(): number {
    return this.entries.size;
  }

  add(callback: Listener<T>): () => void {
    const registration: Listener<T> =
      this.entries.get(callback) ??
      ((value: T) => {
        if (this.entries.get(callback) === registration) callback(value);
      });
    this.entries.set(callback, registration);
    return () => {
      if (this.entries.get(callback) === registration) this.delete(callback);
    };
  }

  delete(callback: Listener<T>): void {
    this.entries.delete(callback);
  }

  clear(): void {
    this.entries.clear();
  }

  snapshot(): readonly Listener<T>[] {
    return [...this.entries.values()];
  }
}

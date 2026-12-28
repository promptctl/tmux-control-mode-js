import {
  computed,
  onBecomeObserved,
  onBecomeUnobserved,
  type IComputedValue,
} from "mobx";

export function memo<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const held = map.get(key);
  if (held !== undefined) return held;
  const made = make();
  map.set(key, made);
  return made;
}

// [LAW:single-enforcer] Share a lookup while tracked. Reading an arbitrary
// id outside a derivation must not leave a permanent cache entry.
export function observedLookup<T>(read: (id: number) => T): (id: number) => T {
  const active = new Map<number, IComputedValue<T>>();
  return (id) => {
    const existing = active.get(id);
    if (existing) return existing.get();
    const value = computed(() => read(id));
    onBecomeObserved(value, () => active.set(id, value));
    onBecomeUnobserved(value, () => active.delete(id));
    return value.get();
  };
}

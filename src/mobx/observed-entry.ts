// src/mobx/observed-entry.ts
// What a read may make: only a read that observes can let go of what it
// makes, so only such a read makes anything.

import { _isComputingDerivation } from "mobx";

/**
 * `key`'s entry of `entries`. A read inside a derivation that finds none
 * makes one with `make` and keeps it, to be let go of once nothing observes
 * it. A read outside a derivation is never observed, so it only finds what
 * is there: it leaves nothing behind that nothing would let go of.
 */
// [LAW:single-enforcer] The one judge of whether a read may make what it
//   reads, and the model's one use of MobX's internal for it.
export function observedEntry<K, V>(
  entries: Map<K, V>,
  key: K,
  make: () => V,
): V | undefined {
  const held = entries.get(key);
  if (held !== undefined || !_isComputingDerivation()) return held;
  const made = make();
  entries.set(key, made);
  return made;
}

// src/mobx/observed-entry.ts
// What a read may make: only a read that observes can let go of what it
// makes, so only such a read makes anything.

import { _getGlobalState, _isComputingDerivation } from "mobx";

/**
 * `key`'s entry of `entries`. A read that MobX observes and that finds none
 * makes one with `make` and keeps it, to be let go of once nothing observes
 * it. Any other read only finds what is there: outside a derivation, or in
 * a computed no reaction tracks, MobX never reports what the read makes as
 * observed, or as unobserved, so nothing would let go of it.
 */
// [LAW:single-enforcer] The one judge of whether a read may make what it
//   reads, and the model's one use of MobX's internals for it: MobX's own
//   condition for calling `onBecomeObserved`, a derivation tracking inside
//   a reaction or an observed computed.
export function observedEntry<K, V>(
  entries: Map<K, V>,
  key: K,
  make: () => V,
): V | undefined {
  const held = entries.get(key);
  if (held !== undefined || !observes()) return held;
  const made = make();
  entries.set(key, made);
  return made;
}

// [LAW:no-silent-failure] A MobX whose state names no `trackingContext` is
//   refused as the layer loads: read as absent, every read would make an
//   entry that nothing lets go of, or none at all.
if (!("trackingContext" in _getGlobalState())) {
  throw new Error(
    "./mobx judges observation by MobX's trackingContext, which this mobx does not have",
  );
}

function observes(): boolean {
  return _isComputingDerivation() && _getGlobalState().trackingContext !== null;
}

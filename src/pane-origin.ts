import type { TmuxClient } from "./client.js";
import type { PaneLocation } from "./protocol/encoder.js";

// [LAW:types-are-the-program] Only the original object can open a preview.
// Spreading or serializing a hit keeps the IDs but loses this private member.
export declare class FromWatcher {
  private readonly watcherOrigin: never;
}
export type PaneSelection = PaneLocation & FromWatcher;

type Open = (target: {
  targetSession: number;
  onSessionEnd: "server-default";
}) => Promise<TmuxClient>;

// [LAW:one-way-deps] Node supplies the opener. Browser-side tree readers and
// pane views pass it along without importing a process launcher or exposing
// its environment. Entries live exactly as long as their keys.
const origins = new WeakMap<object, Open>();

export function bindOrigin<T extends object>(
  value: T,
  open: Open,
): T & FromWatcher {
  origins.set(value, open);
  return value as T & FromWatcher;
}

export function originOf(value: object) {
  return origins.get(value);
}

export function selection(
  source: object,
  location: PaneLocation,
): PaneLocation {
  const open = originOf(source);
  return open ? bindOrigin(Object.freeze(location), open) : location;
}

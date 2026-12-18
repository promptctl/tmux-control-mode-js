import type { TmuxClient } from "./client.js";
import type { PaneLocation } from "./protocol/encoder.js";

// [LAW:types-are-the-program] Only the original object can open a preview.
// Spreading or serializing a hit keeps the IDs but loses this private member.
export declare class FromWatcher {
  private readonly watcherOrigin: never;
}
declare class Selected {
  private readonly issuedSelection: never;
}
export type PaneSelection = PaneLocation & Selected;

export interface PreviewTarget {
  targetSession: number;
  onSessionEnd: "server-default";
}
type Open = (target: PreviewTarget) => Promise<TmuxClient>;

// [LAW:one-way-deps] Node supplies the opener. Browser-side tree readers and
// pane views pass it along without importing a process launcher or exposing
// its environment.
// [LAW:no-shared-mutable-globals] Each binding belongs to one object and
// lives exactly as long as that key.
const origins = new WeakMap<object, Open>();
// [LAW:types-are-the-program] Decorating a row or snapshot with another
// pane's IDs cannot turn that object into an issued selection.
const selections = new WeakMap<PaneLocation, Open>();

export function previewOpener(location: PaneLocation) {
  return selections.get(location);
}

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
): PaneSelection | undefined {
  const open = originOf(source);
  if (!open) return undefined;
  selections.set(Object.freeze(location), open);
  return location as PaneSelection;
}

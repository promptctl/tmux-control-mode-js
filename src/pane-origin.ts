import type { TmuxClient } from "./client.js";
import type { PaneLocation } from "./protocol/encoder.js";

// [LAW:types-are-the-program] Only an issued object carries its watcher.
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
interface Origin {
  open(target: PreviewTarget): Promise<TmuxClient>;
  requireOrigin(): TmuxClient;
}

// [LAW:one-way-deps] Node supplies the watcher and opener. Browser-side tree readers and
// pane views pass it along without importing a process launcher or exposing
// its environment.
// [LAW:no-shared-mutable-globals] Each binding belongs to one object and
// lives exactly as long as that key.
const origins = new WeakMap<object, Origin>();
// [LAW:types-are-the-program] Decorating a row or snapshot with another
// pane's IDs cannot turn that object into an issued selection.
const selections = new WeakMap<PaneLocation, Origin>();

export function previewOpener(location: PaneLocation) {
  return selections.get(location)?.open;
}

export function selectedClient(location: PaneSelection) {
  const origin = selections.get(location);
  if (!origin) throw new TypeError("Expected an original watcher selection");
  return origin.requireOrigin();
}

export function bindOrigin<T extends object>(
  value: T,
  origin: Origin,
): T & FromWatcher {
  origins.set(value, origin);
  return value as T & FromWatcher;
}

export function originOf(value: object) {
  return origins.get(value);
}

export function selection<T extends PaneLocation>(
  source: object,
  location: T,
): (T & PaneSelection) | undefined {
  const origin = originOf(source);
  if (!origin) return undefined;
  selections.set(Object.freeze(location), origin);
  return location as T & PaneSelection;
}

// [LAW:types-are-the-program] Methods and live preview require an issued
// object. A snapshot copied or deserialized by an application is plain data.
export declare class IssuedPane {
  private readonly issuedPane: never;
}
const issued = new WeakMap<object, PaneSelection>();
export function bindPane<T extends object>(
  pane: T,
  at: PaneSelection,
): T & IssuedPane {
  issued.set(pane, at);
  return Object.freeze(pane) as T & IssuedPane;
}

export function paneSelection(pane: object, source?: object): PaneSelection {
  const at = issued.get(pane);
  if (!at) throw new TypeError("Expected the original pane selection");
  if (source && selections.get(at) !== originOf(source))
    throw new TypeError(
      "Pane selection belongs to a different server observer",
    );
  return at;
}

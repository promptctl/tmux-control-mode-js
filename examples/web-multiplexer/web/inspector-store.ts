// examples/web-multiplexer/web/inspector-store.ts
//
// InspectorStore — reactive ring buffer of wire activity for the
// Protocol Inspector. This is the "Wireshark for tmux control mode":
// every byte-equivalent that crosses the bridge WebSocket in either
// direction becomes an entry here, with timing and request/response
// correlation.
//
// [LAW:one-source-of-truth] The store's ring is the single canonical
// timeline, and `entries` is what the inspector shows of it: the ring
// itself, or while paused the copy taken at the pause. All derived views
// (filters, search, latency annotations) are computed from `entries`.
// Nothing else in the app talks to `TmuxBridge.onWire` — if it did,
// entries could diverge.
//
// [LAW:dataflow-not-control-flow] The append path is unconditional:
// every wire entry goes into the ring and is correlated with its request,
// paused or not, then the same filter pipeline runs on every render.
// Pause freezes only what is shown.

import { makeAutoObservable, observable } from "mobx";
import type { TmuxBridge, WireEntry } from "./bridge.ts";
import type { UiStore } from "./ui-store.ts";
import type { Notification } from "./event-summary.ts";
import {
  isNotification,
  notificationType,
  summarizeNotification,
} from "./event-summary.ts";
import { WIRE_DIRECTIONS, summarizeCall } from "./inspector-presentation.ts";

/**
 * One row in the inspector timeline. Wraps a raw WireEntry with a
 * monotonic id (stable React key + selection target) and, for outbound
 * requests, a resolved latency once the response lands.
 */
export interface InspectorEntry {
  readonly id: number;
  readonly ts: number;
  readonly wire: WireEntry;
  /** For outbound requests: the monotonic id of the matching response entry, once received. */
  responseEntryId: number | null;
  /** For outbound requests: round-trip latency in ms, filled in when the response arrives. */
  latencyMs: number | null;
}

const MAX_ENTRIES = 1000;

// [LAW:one-source-of-truth] Every direction, shown: the initial filter and
//   what "clear filters" returns to.
function allDirectionsShown(): Record<WireEntry["dir"], boolean> {
  return {
    out: false,
    "in-event": false,
    "in-output": false,
    "in-response": false,
    "in-error": false,
  };
}

export class InspectorStore {
  search = "";
  hiddenDirections: Record<WireEntry["dir"], boolean> = allDirectionsShown();
  selectedId: number | null = null;

  private ring: InspectorEntry[] = [];
  // [LAW:types-are-the-program] Paused is having a frozen copy to show.
  private frozen: readonly InspectorEntry[] | null = null;
  private nextId = 1;
  /**
   * [LAW:one-source-of-truth] Maps outbound request wire-id → the
   * monotonic InspectorEntry id of that request. When a response
   * arrives we patch the request entry with the latency and the
   * response's monotonic id, enabling two-way navigation in the UI.
   */
  private readonly pendingByWireId = new Map<string, number>();
  private readonly disposeWire: () => void;

  constructor(
    client: TmuxBridge,
    // [LAW:one-source-of-truth] Event-type visibility is owned by UiStore
    // (persisted, already the single UI-prefs authority); InspectorStore no
    // longer keeps its own copy. SD5 (tmux-complexity-lkg.15).
    private readonly uiStore: UiStore,
  ) {
    makeAutoObservable<this, "uiStore" | "frozen">(this, {
      uiStore: false,
      frozen: observable.ref,
    });
    this.disposeWire = client.onWire((e) => this.ingest(e));
  }

  dispose(): void {
    this.disposeWire();
  }

  // -------------------------------------------------------------------------
  // Ingestion
  // -------------------------------------------------------------------------

  private ingest(wire: WireEntry): void {
    const entry: InspectorEntry = {
      id: this.nextId++,
      ts: wire.ts,
      wire,
      responseEntryId: null,
      latencyMs: null,
    };

    // Record outbound requests so the matching response can patch in
    // the round-trip latency.
    if (wire.dir === "out") {
      this.pendingByWireId.set(wire.call.id, entry.id);
    }

    // Correlate responses to their originating request entry.
    if (wire.dir === "in-response") {
      const reqEntryId = this.pendingByWireId.get(wire.call.id);
      if (reqEntryId !== undefined) {
        this.pendingByWireId.delete(wire.call.id);
        const reqIdx = this.ring.findIndex((e) => e.id === reqEntryId);
        if (reqIdx !== -1) {
          // Immutable-ish patch: replace the entry so MobX observers
          // that hold an entry reference from a previous render still
          // see a stable object, while the array reference changes.
          const patched: InspectorEntry = {
            ...this.ring[reqIdx],
            responseEntryId: entry.id,
            latencyMs: wire.latencyMs,
          };
          this.ring = [
            ...this.ring.slice(0, reqIdx),
            patched,
            ...this.ring.slice(reqIdx + 1),
          ];
        }
      }
    }

    this.ring.push(entry);

    // Ring-buffer cap. If we drop an entry that still has a pending
    // request mapping, evict that mapping too — the UI will still show
    // the response in the list, it just won't be able to back-link.
    if (this.ring.length > MAX_ENTRIES) {
      const dropped = this.ring.shift();
      if (dropped !== undefined && dropped.wire.dir === "out") {
        this.pendingByWireId.delete(dropped.wire.call.id);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  togglePause(): void {
    this.frozen = this.frozen === null ? this.ring.slice() : null;
  }

  clear(): void {
    this.ring = [];
    if (this.frozen !== null) this.frozen = [];
    this.pendingByWireId.clear();
    this.selectedId = null;
  }

  setSearch(s: string): void {
    this.search = s;
  }

  toggleDirection(dir: WireEntry["dir"]): void {
    this.hiddenDirections[dir] = !this.hiddenDirections[dir];
  }

  clearFilters(): void {
    this.hiddenDirections = allDirectionsShown();
    this.uiStore.clearHidden();
    this.search = "";
  }

  select(id: number | null): void {
    this.selectedId = id;
  }

  // -------------------------------------------------------------------------
  // Derived
  // -------------------------------------------------------------------------

  get paused(): boolean {
    return this.frozen !== null;
  }

  /** The timeline as shown: the ring, or while paused the copy taken at the pause. */
  get entries(): readonly InspectorEntry[] {
    return this.frozen ?? this.ring;
  }

  /** All unique notification types seen in `entries`. Sorted. */
  get knownEventTypes(): string[] {
    const s = new Set<string>();
    for (const e of this.entries) {
      if (isNotification(e.wire)) s.add(notificationType(e.wire));
    }
    return [...s].sort();
  }

  /**
   * The notification slice of `entries` — events and pane output — newest
   * first: the showcase Debug tab's list. A MobX computed, not a React
   * `useMemo`: the ring is mutated in place on the hot path
   * (`.push()`/`.shift()` in `ingest`), so its reference rarely changes even
   * though its contents do, and a `useMemo` keyed on that reference would
   * go stale after the first render. [LAW:one-source-of-truth]
   */
  get notifications(): Notification[] {
    const out: Notification[] = [];
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const wire = this.entries[i].wire;
      if (isNotification(wire)) out.push(wire);
    }
    return out;
  }

  /**
   * Entries passing the current filter set. The filter pipeline is
   * deliberately flat and unconditional — direction filter → event-type
   * filter → search substring — so adding a new dimension means adding
   * one more clause, not restructuring control flow.
   */
  get visibleEntries(): InspectorEntry[] {
    const { hiddenDirections, uiStore } = this;
    const needle = this.search.trim().toLowerCase();
    return this.entries.filter((e) => {
      if (hiddenDirections[e.wire.dir]) return false;
      if (
        isNotification(e.wire) &&
        uiStore.isHidden(notificationType(e.wire))
      ) {
        return false;
      }
      if (needle.length === 0) return true;
      return summarizeForSearch(e.wire).toLowerCase().includes(needle);
    });
  }

  get selectedEntry(): InspectorEntry | null {
    if (this.selectedId === null) return null;
    return this.entries.find((e) => e.id === this.selectedId) ?? null;
  }

  /** Count of entries bucketed by direction, unfiltered. */
  get counts(): Record<WireEntry["dir"], number> {
    const c: Record<WireEntry["dir"], number> = {
      out: 0,
      "in-event": 0,
      "in-output": 0,
      "in-response": 0,
      "in-error": 0,
    };
    for (const e of this.entries) c[e.wire.dir]++;
    return c;
  }
}

// ---------------------------------------------------------------------------
// Search surface
// ---------------------------------------------------------------------------

// [LAW:single-enforcer] No pane-label lookup is threaded into the search
// path — search matches raw ids (summarizeNotification's own fallback for
// an unknown pane), not pretty labels — so one shared empty map suffices
// instead of allocating one per filter pass.
const NO_LABELS = new Map<number, string>();

/**
 * Flatten a wire entry to a single searchable string. Includes the
 * type/direction, pane/window/session ids where relevant, and for an
 * outbound call its arguments (an `execute`'s command text). The inspector's search
 * box matches against this string so users can type `resize-pane`,
 * `%output`, `r12`, or a pane id like `%5` and get hits.
 *
 * [LAW:single-enforcer] The notification branch — events and pane output —
 * routes through the one shared `summarizeNotification` (event-summary.ts)
 * instead of a parallel hand-maintained switch — SD5
 * (tmux-complexity-lkg.15) collapsed the three copies that used to exist.
 */
function summarizeForSearch(w: WireEntry): string {
  if (w.dir === "out") {
    return `out ${w.call.kind} ${w.call.id} ${summarizeCall(w.call)}`;
  }
  if (isNotification(w)) {
    return `in ${WIRE_DIRECTIONS[w.dir].label} %${notificationType(w)} ${summarizeNotification(w, NO_LABELS)}`;
  }
  if (w.dir === "in-response") {
    if (w.response === null) return `in response ${w.call.id} no command sent`;
    return `in response ${w.call.id} ${w.response.success ? "ok" : "err"} ${w.response.output.join(" ")}`;
  }
  return `in error ${w.id ?? ""} ${w.message}`;
}

// src/pane-output.ts
// Scope-based pane output subscriptions.
//

import type {
  NewWindowResult,
  PaneProcessState,
  PaneRecord,
  SessionRecord,
  WindowRecord,
} from "./protocol/types.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import {
  NEW_WINDOW_REPLY_FIELDS,
  PANE_CWD_REPLY_FIELDS,
  PANE_RECORD_FIELDS,
  SESSION_RECORD_FIELDS,
  WINDOW_RECORD_FIELDS,
} from "./protocol/encoder.js";
import { readFreeText } from "./protocol/free-text.js";
import { readPaneProcess } from "./protocol/pane-process.js";
import { recordFields as readRecordFields } from "./protocol/record.js";
import { resourceId } from "./protocol/targets.js";
import { parseUint } from "./protocol/uint.js";
import { TmuxReplyFormatError } from "./errors.js";

// [LAW:types-are-the-program] BytesSink is the byte contract; PaneScope
//   encodes membership as a value (a discriminated union), not as a method.
//   The four scope kinds are four arms of one union, not four entry points.
// [LAW:one-type-per-behavior] Two consumer behaviors: BytesSink (chunk-shaped)
//   and the line callback introduced in attachLineSink (.2). Each has one
//   contract and one attach method. The four scope kinds are not separate
//   behaviors — they're values that parameterize the one behavior.
// [LAW:dataflow-not-control-flow] Scope membership is per-chunk data lookup
//   (topology table + scope description), not pre-computed control flow.
//   Topology changes update the table; the next chunk reads the updated state.
// [LAW:single-enforcer] SinkRegistry is the one dispatch path. PaneTopologyManager
//   is the one topology writer. Neither is duplicated across TmuxConnection implementations.

// ---------------------------------------------------------------------------
// ChunkPayload — what a BytesSink receives
// ---------------------------------------------------------------------------

/**
 * The pane-byte payload delivered to every BytesSink on each chunk.
 *
 * [LAW:types-are-the-program] The `type` discriminator (`'output'` vs
 * `'extended-output'`) and the `age` field from the wire protocol are consumed
 * by the substrate before dispatch and never reach the sink. This type encodes
 * exactly what a sink reads — nothing more.
 *
 * `data` is the same `Uint8Array` instance shared by every sink matching the
 * same chunk. Treat it as read-only. Copy before retention.
 */
export interface ChunkPayload {
  readonly paneId: number;
  readonly data: Uint8Array;
}

// ---------------------------------------------------------------------------
// BytesSink — the byte consumer contract
// ---------------------------------------------------------------------------

/**
 * Byte-shaped consumer contract for pane output.
 *
 * Implementors receive one `ChunkPayload` per tmux chunk. Chunks do not align
 * with anything semantic — a UTF-8 multi-byte sequence may straddle two
 * chunks, an ANSI escape may, a log line may. Implementors that need
 * cross-chunk state (streaming UTF-8 decode, ANSI parser) must carry it
 * between `write` calls.
 *
 * ## Contract
 *
 * - `write(msg)` MUST be synchronous and non-throwing.
 * - `msg.data` is shared across all sinks for the same chunk — read-only.
 * - `gap(paneId)` signals a break in that pane's stream, in write order.
 *   A tmux pause, disabled output or output outside this scope breaks continuity.
 *   Window/session readers can also miss bytes on buffer overflow or
 *   when the client discards output it cannot place.
 *   Discard partial parser state for that pane. The next bytes may begin
 *   mid-line or mid-character. An omitted ID interrupts all panes on this client.
 *   On connection replacement, deliver the old stream's gap before
 *   `reconnected`. A later gap interrupts the new stream.
 *   Like write(), it must be synchronous and non-throwing.
 * - `end()` is called exactly once after the final `write`, regardless of
 *   cause (disposer called, connection closed). Not optional — stateless
 *   sinks implement it as a no-op. [LAW:types-are-the-program]: optional
 *   cleanup hedges the contract.
 */
export interface BytesSink {
  write(msg: ChunkPayload): void;
  gap?(paneId?: number): void;
  end(): void;
}

export interface PaneFlowSink extends BytesSink {
  /** Internal pane viewers need outstanding flow control at attachment. */
  [observePaneFlow]?(read: () => OutputBlock): void;
}
// A public viewer and its connection can load different package copies.
export const observePaneFlow = Symbol.for(
  "@promptctl/tmux-control-mode-js/observePaneFlow",
);
export type OutputBlock = "continue" | "write" | undefined;

// ---------------------------------------------------------------------------
// PaneScope — the membership contract
// ---------------------------------------------------------------------------

/**
 * Describes which panes a sink is interested in.
 *
 * Each scope is a **standing query** against the tmux topology, not a
 * snapshot. Topology changes (new panes, pane moves, window closes) propagate
 * automatically — the consumer does not re-subscribe.
 *
 * [LAW:one-type-per-behavior] All four variants are arms of one union, not
 *   four methods or four sink types. Adding a fifth scope kind is a new arm,
 *   not a new method. The union is the type; the factory functions below are
 *   the consumer-facing value constructors.
 */
export type PaneScope =
  | { readonly kind: "server" }
  | { readonly kind: "session"; readonly sessionId: number }
  | { readonly kind: "window"; readonly windowId: number }
  | { readonly kind: "pane"; readonly paneId: number };

// [LAW:one-source-of-truth] Consumers reach for these factories, never for
//   object literals, so the union's shape is the one canonical definition.
/** Admit all pane output reaching this client. This never attaches to another session. */
export const serverScope: PaneScope = Object.freeze({
  kind: "server",
} as const);

/** Subscribe to all panes in the given session, including future panes. */
export function sessionScope(
  sessionId: number,
): Extract<PaneScope, { kind: "session" }> {
  return { kind: "session", sessionId: resourceId("session", sessionId) };
}

/** Subscribe to all panes in the given window, including future panes. */
export function windowScope(
  windowId: number,
): Extract<PaneScope, { kind: "window" }> {
  return { kind: "window", windowId: resourceId("window", windowId) };
}

/** Subscribe to exactly one pane. */
export function paneScope(
  paneId: number,
): Extract<PaneScope, { kind: "pane" }> {
  return { kind: "pane", paneId: resourceId("pane", paneId) };
}

// ---------------------------------------------------------------------------
// AttachOptions
// ---------------------------------------------------------------------------

/** Options for `attachBytesSink`. */
export interface AttachOptions {
  /** Which panes to receive. Defaults to all output reaching this client. */
  readonly scope?: PaneScope;
}

// ---------------------------------------------------------------------------
// PaneMeta + PaneTopologyManager — the authoritative membership table
// ---------------------------------------------------------------------------

/**
 * Topology metadata for a single pane — the session and window it currently
 * belongs to.
 */
export interface PaneMeta {
  /** All linked sessions for a shared window. Otherwise sessionId is the only link. */
  readonly sessionIds?: readonly number[];
  readonly sessionId: number;
  readonly windowId: number;
}

/** One line of `list-panes -F "$PANE_LIST_FORMAT"`. */
export interface PaneListEntry {
  readonly paneId: number;
  readonly windowId: number;
  readonly sessionId: number;
  // tmux 3.8 floating pane; false where the format is absent (older tmux has
  // none) or left out of the -F string.
  readonly floating: boolean;
}

/**
 * The `list-panes -F` format `parsePaneListLine` reads, unquoted: a tmux
 * command string quotes it, an argv passes it as is. The floating flag is
 * empty on tmux without floating panes.
 */
export const PANE_LIST_FORMAT =
  "#{pane_id} #{window_id} #{session_id} #{pane_floating_flag}";

type PlacedPane = PaneMeta & { readonly floating: boolean };

/** What a layout or refresh contradicted in the table, and so which query re-places it. */
export interface Contradiction {
  // Windows moved-in panes left, whose membership any earlier query misstates.
  readonly leftWindows: ReadonlySet<number>;
  // Tiled panes a layout or listing omits. Only a query about the pane itself
  // can say where each went: another window, maybe one in a session tmux
  // sends no layout for, or nowhere because it exited.
  readonly lostPanes: ReadonlySet<number>;
}

/**
 * Maintains the paneId → {sessionId, windowId} table from bootstrap queries
 * and tmux topology notifications.
 *
 * [LAW:one-source-of-truth] This is the sole writer to the topology table.
 *   SinkRegistry.dispatch is the sole reader. No second table exists.
 */
export class PaneTopologyManager {
  // [LAW:one-source-of-truth] paneId → {sessionId, windowId, floating}.
  private readonly table = new Map<number, PlacedPane>();
  // Reverse index: windowId → Set<paneId>. Needed for O(panes-in-window)
  // removal on window-close and for differential update on layout-change.
  private readonly windowIndex = new Map<number, Set<number>>();

  get(paneId: number): PaneMeta | undefined {
    return this.table.get(paneId);
  }

  /**
   * Enumerate every pane currently known to the topology.
   *
   * Interest counts and client-wide interruptions both need the known panes.
   * Returns the live key
   * iterator — callers must consume it synchronously (the tracker does), as a
   * concurrent topology mutation would invalidate it.
   */
  paneIds(): IterableIterator<number> {
    return this.table.keys();
  }

  // [LAW:one-source-of-truth] Group a listing before publishing placements.
  // Old links must not survive a refresh of the same window.
  private place(entries: readonly PaneListEntry[]) {
    const windows = new Map<
      number,
      { sessions: Set<number>; panes: Map<number, boolean> }
    >();
    for (const { windowId, sessionId, paneId, floating } of entries) {
      let group = windows.get(windowId);
      if (!group) {
        group = { sessions: new Set(), panes: new Map() };
        windows.set(windowId, group);
      }
      group.sessions.add(sessionId);
      group.panes.set(paneId, floating);
    }
    for (const [windowId, { sessions, panes }] of windows) {
      const sessionIds = [...sessions];
      const sessionId = sessionIds[0];
      for (const [paneId, floating] of panes)
        this.table.set(
          paneId,
          sessionIds.length === 1
            ? { sessionId, windowId, floating }
            : { sessionId, sessionIds, windowId, floating },
        );
    }
  }

  /**
   * Wholesale replace the topology table from a full pane listing.
   * Called on bootstrap (list-panes -a) and on sessions-changed.
   */
  seed(entries: readonly PaneListEntry[]): void {
    this.table.clear();
    this.windowIndex.clear();
    this.place(entries);
    for (const { paneId, windowId } of entries) {
      let set = this.windowIndex.get(windowId);
      if (set === undefined) {
        set = new Set();
        this.windowIndex.set(windowId, set);
      }
      set.add(paneId);
    }
  }

  /**
   * Differential update for one window from a listing of it (`list-panes -t
   * @W`, or `-t %P` for a pane in it): removes panes that moved away or
   * closed, adds and re-places the rest. A tiled pane it removes is lost, as
   * with a layout's omission.
   */
  updateWindow(
    windowId: number,
    entries: readonly Omit<PaneListEntry, "windowId">[],
  ): Contradiction {
    const prev = this.windowIndex.get(windowId);
    const next = new Set(entries.map((e) => e.paneId));

    // Remove panes no longer in this window.
    // [LAW:one-source-of-truth] Only delete when table still maps the pane to
    // this window. A concurrent refresh for another window may have already
    // updated the entry — if so, that newer mapping is authoritative.
    const lost = new Set<number>();
    for (const paneId of prev ?? []) {
      const meta = this.table.get(paneId);
      if (!next.has(paneId) && meta?.windowId === windowId) {
        this.table.delete(paneId);
        if (!meta.floating) lost.add(paneId);
      }
    }

    // Add / update entries
    this.place(entries.map((e) => ({ ...e, windowId })));

    if (next.size === 0) {
      this.windowIndex.delete(windowId);
    } else {
      this.windowIndex.set(windowId, next);
    }
    return { leftWindows: new Set(), lostPanes: lost };
  }

  /**
   * Unplace every pane whose placement a layout of `windowId` contradicts:
   * one it lists that the table maps to another window (moved in), and a
   * tiled one the table maps here that it omits (broken out or floated). A
   * floating pane is never in a layout (tmux 3.8), so its omission says
   * nothing. Until a query re-places them they match no window/session scope.
   */
  unplaceContradicted(
    windowId: number,
    layoutPanes: readonly number[],
  ): Contradiction {
    const listed = new Set(layoutPanes);
    const lost = new Set<number>();
    for (const paneId of this.windowIndex.get(windowId) ?? []) {
      const meta = this.table.get(paneId);
      if (
        !listed.has(paneId) &&
        meta?.windowId === windowId &&
        !meta.floating
      ) {
        this.table.delete(paneId);
        lost.add(paneId);
      }
    }
    const left = new Set<number>();
    for (const paneId of listed) {
      const meta = this.table.get(paneId);
      if (meta !== undefined && meta.windowId !== windowId) {
        this.table.delete(paneId);
        left.add(meta.windowId);
      }
    }
    return { leftWindows: left, lostPanes: lost };
  }

  /**
   * Unplace all panes belonging to a window: its membership changed
   * (window-add / window-close) or its refresh found it gone.
   */
  removeWindow(windowId: number): void {
    const panes = this.windowIndex.get(windowId);
    if (panes === undefined) return;
    for (const paneId of panes) {
      // [LAW:one-source-of-truth] Only remove when table still maps the pane to
      // this window. windowIndex may lag behind table if the pane moved to
      // another window and that window's refresh ran first.
      if (this.table.get(paneId)?.windowId === windowId) {
        this.table.delete(paneId);
      }
    }
    this.windowIndex.delete(windowId);
  }
}

// ---------------------------------------------------------------------------
// SinkRegistry — scope-bifurcated dispatch
// ---------------------------------------------------------------------------

// One attachment: the sink plus its attach sequence number. The record object
// IS the attachment's identity, so the same sink attached twice is two entries.
interface Attachment {
  readonly seq: number;
  readonly sink: BytesSink;
}

// Internal per-scope bucket of attachments, in attach order.
type Bucket = Set<Attachment>;

// [LAW:one-source-of-truth] A live bucket also includes readers that
// joined after this pane's last write. Only earlier readers can lose it.
interface Recipients {
  readonly bucket: Bucket;
  by: number;
}

function* readers({ bucket, by }: Recipients): Iterable<BytesSink> {
  for (const { sink, seq } of bucket) {
    if (seq > by) break;
    yield sink;
  }
}

/**
 * Which attachments a dispatch may write to.
 *
 * Live dispatch admits every scope and every attachment. Replay of a held
 * chunk (see TopologyRouter) admits only the topology scopes, since pane and
 * server attachments already received it live, and only attachments made at or
 * before the chunk arrived (`attachedBy` = `SinkRegistry.attachSeq()` then).
 * [LAW:single-enforcer] Admission is a value on the one dispatch path, not a
 *   second dispatch method.
 */
// [LAW:types-are-the-program] Exactly the two legal admissions: a replay that
//   reached pane/server scopes again would duplicate delivery, so it cannot be
//   expressed.
export type DispatchAdmission =
  | { readonly kind: "live" }
  | { readonly kind: "replay"; readonly attachedBy: number };

export const liveAdmission: DispatchAdmission = { kind: "live" };

/**
 * Deliver each chunk in scope order to the pane, its window, every
 * linked session and the server. Each matching attachment receives it once.
 *
 * [LAW:single-enforcer] One dispatch path. All TmuxConnection implementations
 *   own one instance; none duplicate the snapshot logic or the bucket layout.
 * [LAW:types-are-the-program] Attachment-record Sets make per-attachment
 *   identity structural: each attach() call yields an independent entry even
 *   for the same sink instance, with no "is this sink already attached" check.
 */
export class SinkRegistry {
  // [LAW:one-source-of-truth] Four buckets are the sole attachment state.
  //   attach() writes one bucket. dispose() deletes from exactly that bucket.
  //   dispatch() reads all matching buckets. No second index exists.
  private readonly serverAttachments: Bucket = new Set();
  private readonly sessionAttachments = new Map<number, Bucket>();
  private readonly windowAttachments = new Map<number, Bucket>();
  private readonly paneAttachments = new Map<number, Bucket>();
  // Monotone: every attach draws a strictly greater seq than all before it.
  private lastSeq = 0;

  // [LAW:one-source-of-truth] A move only interrupts a reader if bytes
  // actually went elsewhere. Remember the last recipients, not a copy of
  // the topology, which may change several times between two chunks.
  private readonly lastScoped = new Map<number, Recipients[]>();

  /**
   * Attach a sink to the given scope. Returns an idempotent disposer.
   *
   * Each call is an independent attachment — the same sink may be attached
   * multiple times; each yields its own entry and disposer. The disposer
   * calls `sink.end()` exactly once on the first invocation.
   */
  attach(sink: BytesSink, scope: PaneScope): () => void {
    const attachment: Attachment = { seq: ++this.lastSeq, sink };
    const bucket = this.getOrCreateBucket(scope);
    bucket.add(attachment);

    // [LAW:dataflow-not-control-flow] Idempotency is structural — delete()
    //   returns true only on the first removal, so end() fires at most once
    //   without a separate `disposed` flag.
    return () => {
      const removed = bucket.delete(attachment);
      if (!removed) return;
      if (bucket.size === 0) this.pruneEmptyBucket(scope);
      sink.end();
    };
  }

  /**
   * True when at least one session-scoped or window-scoped sink is attached.
   * Used to suppress topology bootstraps when no consumer needs topology.
   * [LAW:dataflow-not-control-flow] Bootstrap is data-driven: fire only when
   *   there are consumers that would benefit. No topology-dependent sinks =
   *   no bootstrap = no extra command on the wire.
   */
  hasTopologyDependentSinks(): boolean {
    return this.sessionAttachments.size > 0 || this.windowAttachments.size > 0;
  }

  // ---------------------------------------------------------------------------
  // Admitting-attachment counts — read surface for PaneInterestTracker
  //
  // [LAW:decomposition] Counting is a distinct concern from byte dispatch. The
  //   registry owns the buckets, so it answers "how many attachments admit this
  //   scope"; it does NOT own the topology needed to sum a pane's admit count
  //   across scopes (that join lives in PaneInterestTracker). Each count is the
  //   bucket size — `?? 0` maps "no bucket for this id" to the domain value
  //   zero, not a defensive guard. [LAW:no-defensive-null-guards]
  // ---------------------------------------------------------------------------

  /** Attachments admitting every pane (serverScope). */
  serverAttachmentCount(): number {
    return this.serverAttachments.size;
  }

  /** Attachments admitting every pane in the given session. */
  sessionAttachmentCount(sessionId: number): number {
    return this.sessionAttachments.get(sessionId)?.size ?? 0;
  }

  /** Attachments admitting every pane in the given window. */
  windowAttachmentCount(windowId: number): number {
    return this.windowAttachments.get(windowId)?.size ?? 0;
  }

  /** Attachments admitting exactly this pane. */
  paneAttachmentCount(paneId: number): number {
    return this.paneAttachments.get(paneId)?.size ?? 0;
  }

  /**
   * Pane ids named by a pane-scoped attachment.
   *
   * [LAW:one-source-of-truth] These panes belong to the interest universe even
   *   when topology has not yet learned of them — a `paneScope(%N)` attachment
   *   is an explicit declaration that %N is interesting. Returns the live key
   *   iterator; consume synchronously.
   */
  paneScopedPaneIds(): IterableIterator<number> {
    return this.paneAttachments.keys();
  }

  /**
   * Dispatch one chunk to all matching attachments.
   *
   * `meta` is the topology lookup result for `msg.paneId` — undefined when
   * the pane is unknown (topology race). In that case only pane-scoped and
   * server-scoped attachments match.
   *
   * [LAW:dataflow-not-control-flow] Snapshot every matching scope
   *   before the first write so re-entrant attach/detach in a sink's write
   *   cannot back-fill or skip the current chunk.
   *
   * `admission` narrows which attachments are written; see DispatchAdmission.
   */
  dispatch(
    msg: ChunkPayload,
    meta: PaneMeta | undefined,
    admission: DispatchAdmission = liveAdmission,
  ): void {
    // A pane sink may attach a server sink during write(). The new sink
    // only participates in subsequent chunks.
    const everyScope = admission.kind === "live";
    const paneSnap = everyScope
      ? snapshotBucket(this.paneAttachments.get(msg.paneId))
      : undefined;
    // Keep the direct pane/server path allocation-free.
    const scoped =
      meta && this.hasTopologyDependentSinks()
        ? this.scopedBuckets(meta)
        : undefined;
    const snapshots = scoped?.map(snapshotBucket);
    const serverSnap = everyScope
      ? snapshotBucket(this.serverAttachments)
      : undefined;

    const by =
      admission.kind === "live"
        ? Number.POSITIVE_INFINITY
        : admission.attachedBy;
    if (scoped) this.trackReaders(msg.paneId, scoped, by);
    writeSnapshot(paneSnap, msg, by);
    if (snapshots) for (const snap of snapshots) writeSnapshot(snap, msg, by);
    writeSnapshot(serverSnap, msg, by);
  }

  private scopedBuckets(meta: PaneMeta): Bucket[] {
    const buckets: Bucket[] = [];
    const window = this.windowAttachments.get(meta.windowId);
    if (window) buckets.push(window);
    if (this.sessionAttachments.size)
      for (const id of meta.sessionIds ?? [meta.sessionId]) {
        const session = this.sessionAttachments.get(id);
        if (session) buckets.push(session);
      }
    return buckets;
  }

  private trackReaders(
    paneId: number,
    current: Bucket[] | undefined,
    by: number,
  ) {
    const previous = this.lastScoped.get(paneId);
    const cutoff = Math.min(by, this.lastSeq);
    if (current?.length)
      this.lastScoped.set(
        paneId,
        current.map((bucket) => ({ bucket, by: cutoff })),
      );
    else this.lastScoped.delete(paneId);
    if (previous)
      for (const reader of previous)
        if (!current?.includes(reader.bucket))
          this.notifyGap(reader.bucket, paneId, Math.min(reader.by, by));
  }

  private notifyGap(
    bucket: Bucket | undefined,
    paneId: number | undefined,
    by: number,
  ): void {
    if (!bucket) return;
    for (const sink of readers({ bucket, by })) sink.gap?.(paneId);
  }

  /** Pane and server readers always receive output immediately. */
  directGap(paneId: number | undefined): void {
    const by = this.lastSeq;
    if (paneId === undefined)
      for (const [id, bucket] of this.paneAttachments)
        this.notifyGap(bucket, id, by);
    else this.notifyGap(this.paneAttachments.get(paneId), paneId, by);
    this.notifyGap(this.serverAttachments, paneId, by);
  }
  scopedPaneIds() {
    return this.lastScoped.keys();
  }

  /** Readers with an earlier prefix may end before a held gap replays. */
  *scopedReaders(paneId: number, by: number): Iterable<BytesSink> {
    for (const { bucket, by: cutoff } of this.lastScoped.get(paneId) ?? [])
      yield* readers({ bucket, by: Math.min(cutoff, by) });
  }

  /** Previous readers can still have a prefix. Current members also
   * need the break even when they joined after the last write. */
  scopedGap(
    paneId: number,
    by = this.lastSeq,
    meta?: PaneMeta,
    notified?: ReadonlySet<BytesSink>,
  ): void {
    const current = meta && this.scopedBuckets(meta);
    this.trackReaders(paneId, current, by);
    this.lastScoped.delete(paneId);
    if (current)
      for (const bucket of current)
        for (const sink of readers({ bucket, by }))
          if (!notified?.has(sink)) sink.gap?.(paneId);
  }

  /**
   * The seq of the most recent attachment. A chunk stamped with this value
   * admits exactly the attachments that existed when it arrived.
   */
  attachSeq(): number {
    return this.lastSeq;
  }

  private getOrCreateBucket(scope: PaneScope): Bucket {
    switch (scope.kind) {
      case "server":
        return this.serverAttachments;
      case "session": {
        let b = this.sessionAttachments.get(scope.sessionId);
        if (b === undefined) {
          b = new Set();
          this.sessionAttachments.set(scope.sessionId, b);
        }
        return b;
      }
      case "window": {
        let b = this.windowAttachments.get(scope.windowId);
        if (b === undefined) {
          b = new Set();
          this.windowAttachments.set(scope.windowId, b);
        }
        return b;
      }
      case "pane": {
        let b = this.paneAttachments.get(scope.paneId);
        if (b === undefined) {
          b = new Set();
          this.paneAttachments.set(scope.paneId, b);
        }
        return b;
      }
    }
  }

  // [LAW:one-source-of-truth] Both lifecycle notifications reach every
  // scope. Snapshot before delivery so callbacks cannot extend the sweep.
  private buckets(): Bucket[] {
    return [
      this.serverAttachments,
      ...this.sessionAttachments.values(),
      ...this.windowAttachments.values(),
      ...this.paneAttachments.values(),
    ];
  }

  /** Notify attachments that survived the loss of the previous stream. */
  gap(attachedBy: number): void {
    this.lastScoped.clear();
    // [LAW:no-ambient-temporal-coupling] The sequence excludes new
    // arrivals. Live Set iteration skips a sibling disposed mid-delivery.
    for (const bucket of this.buckets()) {
      this.notifyGap(bucket, undefined, attachedBy);
    }
  }

  /**
   * End every attached sink and clear all buckets.
   *
   * Called by the transport adapter when the connection closes. Guarantees
   * `end()` is called exactly once per attached sink even if the caller still
   * holds disposers from earlier `attach()` calls — the inner bucket Sets are
   * cleared first so any subsequent disposer invocation sees `bucket.delete()`
   * return `false` and becomes a no-op.
   *
   * [LAW:one-source-of-truth] Transport-close sink teardown lives here; no
   * transport adapter re-implements the sweep.
   */
  endAll(): void {
    this.lastScoped.clear();
    const buckets = this.buckets();
    const attached = buckets.flatMap((bucket) => [...bucket]);
    // Clear the buckets first so existing disposers cannot double-end.
    for (const bucket of buckets) bucket.clear();
    this.sessionAttachments.clear();
    this.windowAttachments.clear();
    this.paneAttachments.clear();
    // Call end() on collected sinks exactly once each.
    for (const { sink } of attached) sink.end();
  }

  private pruneEmptyBucket(scope: PaneScope): void {
    switch (scope.kind) {
      case "server":
        return; // serverAttachments is never pruned
      case "session":
        this.sessionAttachments.delete(scope.sessionId);
        if (!this.hasTopologyDependentSinks()) this.lastScoped.clear();
        return;
      case "window":
        this.windowAttachments.delete(scope.windowId);
        if (!this.hasTopologyDependentSinks()) this.lastScoped.clear();
        return;
      case "pane":
        this.paneAttachments.delete(scope.paneId);
        return;
    }
  }
}

// A bucket's membership frozen at dispatch entry. Three shapes, no wrapper
// object (a tagged wrapper would allocate per chunk — the exact cost this
// representation exists to avoid):
//   undefined        — no sinks for this scope (the no-consumer common case).
//   Attachment       — exactly one (the dominant one-terminal case); the bare
//                      reference IS the frozen membership, no array.
//   Attachment[]     — two or more, copied to freeze against re-entrant
//                      mutation while iterating.
// [LAW:types-are-the-program] The union is exactly as wide as the domain: a
//   frozen membership is empty, single, or many — nothing else representable.
//   The array arm is mutable (not `readonly`) so `Array.isArray` narrows it in
//   writeSnapshot; immutability is guaranteed structurally — the array is
//   module-private, built once by snapshotBucket and only ever iterated.
type SinkSnapshot = undefined | Attachment | Attachment[];

// [LAW:dataflow-not-control-flow] The size branch selects a *materialization*
//   strategy, not a behavior: every shape delivers the chunk to exactly the
//   sinks present at dispatch entry. Capturing the sole reference for size===1
//   is the allocation-free freeze for the hot path — over a steady %output
//   stream this is the largest per-chunk allocation eliminated. The `Array.from`
//   copy remains only for size>=2, where live-iterating a mutating Set is the
//   real re-entrancy hazard.
function snapshotBucket(bucket: Bucket | undefined): SinkSnapshot {
  if (bucket === undefined || bucket.size === 0) return undefined;
  if (bucket.size === 1) {
    // The single (only) entry: returning its reference allocates nothing —
    // V8's escape analysis scalar-replaces the non-escaping Set iterator.
    for (const attachment of bucket) return attachment;
  }
  return Array.from(bucket.values());
}

// [LAW:dataflow-not-control-flow] Dispatches on the snapshot's shape, not on
//   any behavioral condition — the write to each frozen member runs the same
//   way regardless of how membership was materialized. Live dispatch passes
//   attachedBy = +∞, so the seq comparison admits every member.
function writeSnapshot(
  snap: SinkSnapshot,
  msg: ChunkPayload,
  attachedBy: number,
): void {
  if (snap === undefined) return;
  if (Array.isArray(snap)) {
    for (const a of snap) if (a.seq <= attachedBy) a.sink.write(msg);
    return;
  }
  if (snap.seq <= attachedBy) snap.sink.write(msg);
}

// ---------------------------------------------------------------------------
// PaneInterestTracker — derives per-pane interest from scope attachments
// ---------------------------------------------------------------------------

/**
 * Notified when a pane crosses the boundary between "some attachment admits
 * it" (interesting) and "none does" (idle).
 *
 * [LAW:effects-at-boundaries] The tracker that drives this listener is pure —
 *   it computes transitions and calls these methods. Whatever acts on the
 *   world (pausing/continuing tmux panes) implements this interface at the
 *   boundary; the tracker never touches tmux itself.
 */
export interface PaneInterestListener {
  onPaneBecameInteresting(paneId: number): void;
  onPaneBecameIdle(paneId: number): void;
}

/**
 * Derives, for every pane in the interest universe, whether any attachment
 * admits it — and fires {@link PaneInterestListener} on each transition.
 *
 * A pane's **admitting-attachment count** is the scope-correct sum:
 *
 * ```
 * admit(p) = paneAttachmentCount(p)
 *          + windowAttachmentCount(window(p))
 *          + sum(sessionAttachmentCount(s) for s in sessions(p))
 *          + serverAttachmentCount()
 * ```
 *
 * The pane is *interesting* iff `admit(p) > 0`. The **universe** of panes is
 * every pane known to topology plus every pane named by a pane-scoped
 * attachment (the latter may not yet be in topology).
 *
 * [LAW:dataflow-not-control-flow] `recompute()` rebuilds the whole interest map
 *   from current data (topology + attachment counts) and diffs against the
 *   prior map on every mutating event — attach, dispose, and every topology
 *   mutation. There is no per-event "which panes are affected" branching: the
 *   same full recompute runs every time, and the data decides which panes
 *   transitioned. This is correct under topology moves for free — a pane that
 *   moves from an admitting session to a non-admitting one simply recomputes to
 *   a different admit count. recompute() is off the per-chunk hot path (it runs
 *   only on attach/dispose/topology events), so the O(universe) sweep is cheap.
 * [LAW:single-enforcer] The interest map is the sole record of which panes are
 *   currently interesting. The listener is told only the deltas.
 */
export class PaneInterestTracker {
  // [LAW:one-source-of-truth] paneId → interesting. A pane absent from this map
  //   is outside the tracked universe (topology does not know it and no
  //   pane-scope attachment names it). Reassigned wholesale each recompute.
  private state = new Map<number, boolean>();

  constructor(
    private readonly registry: SinkRegistry,
    private readonly topology: PaneTopologyManager,
    private readonly listener: PaneInterestListener,
  ) {}

  /**
   * Recompute every pane's interest and fire the listener on each transition.
   *
   * Transitions fired:
   * - **interesting**: a pane enters the universe already interesting, or flips
   *   idle → interesting.
   * - **idle**: a pane enters the universe with no admitting attachment (the
   *   join pulse that lets a suppressor pause a freshly-discovered idle pane),
   *   or flips interesting → idle.
   *
   * A pane that *leaves* the universe (topology dropped it and no pane-scope
   * attachment names it) fires nothing — the pane is gone from tmux, so neither
   * pausing nor continuing it is meaningful.
   */
  recompute(): void {
    const serverCount = this.registry.serverAttachmentCount();

    // Universe = topology panes ∪ pane-scope-named panes. Both iterators are
    // consumed synchronously here, before any mutation can invalidate them.
    const next = new Map<number, boolean>();
    for (const paneId of this.topology.paneIds()) {
      next.set(paneId, this.isInteresting(paneId, serverCount));
    }
    for (const paneId of this.registry.paneScopedPaneIds()) {
      next.set(paneId, this.isInteresting(paneId, serverCount));
    }

    // Diff against prior state. A pane whose interest is unchanged — including
    // one no longer in the universe (absent from `next`) — produces no call.
    for (const [paneId, interesting] of next) {
      if (this.state.get(paneId) === interesting) continue;
      if (interesting) this.listener.onPaneBecameInteresting(paneId);
      else this.listener.onPaneBecameIdle(paneId);
    }

    this.state = next;
  }

  private isInteresting(paneId: number, serverCount: number): boolean {
    const meta = this.topology.get(paneId);
    if (serverCount || this.registry.paneAttachmentCount(paneId)) return true;
    if (!meta) return false;
    return (
      this.registry.windowAttachmentCount(meta.windowId) > 0 ||
      (meta.sessionIds ?? [meta.sessionId]).some(
        (id) => this.registry.sessionAttachmentCount(id) > 0,
      )
    );
  }
}

// ---------------------------------------------------------------------------
// TopologyEpochTracker — stale-result guard for async topology queries
// ---------------------------------------------------------------------------

/**
 * Tracks generation counters so async topology queries can detect when a
 * synchronous notification arrived between the query send and the apply.
 *
 * JavaScript's event model processes synchronous notification handlers
 * before Promise microtasks in the same I/O frame. When `window-close @X`
 * and `%end` (for a `list-panes` response that includes @X) arrive in the
 * same TCP segment, the `removeWindow` call fires synchronously before
 * `seed()` or `updateWindow()` runs as a microtask. Without epoch guards
 * the microtask would re-add @X's panes, contradicting the notification.
 *
 * [LAW:one-type-per-behavior] All TmuxConnection implementations share this
 *   one tracker type; the staleness invariant is encoded here, not repeated
 *   in each client.
 * [LAW:dataflow-not-control-flow] The generation number IS a value — the
 *   proof that an async result belongs to the current topology epoch. The
 *   check is data deciding whether a result is authoritative, not control
 *   flow skipping an operation.
 */
export class TopologyEpochTracker {
  private bootstrapGen = 0;
  // [LAW:types-are-the-program] The gen of the latest supersedeAll — a
  //   bootstrap start, or a connection change that started none.
  //   Distinct from bootstrapGen, which is also bumped by invalidateWindow: a
  //   window-add/-close invalidates an in-flight bootstrap's SUCCESS (its seed
  //   can predate the window's change) but does NOT start a replacement, so it
  //   must not make a genuine bootstrap FAILURE look superseded. The success path
  //   asks isBootstrapCurrent; the failure path asks isLatestBootstrap — two
  //   distinct staleness questions, one enforcer. [LAW:single-enforcer]
  private latestSupersedeGen = 0;
  // [LAW:types-are-the-program] Global monotone counter: every window
  //   refresh and locate draws a gen strictly greater than all before it, so
  //   gens order those queries against each other in send order.
  //   A gen never aliases one drawn before a clear of windowMarks.
  private windowEpoch = 0;
  // The windowEpoch at the latest supersedeAll: a listing sent at or before it
  // is stale whatever window it lists.
  private supersededAt = 0;
  // Each window's latest refresh since the last supersedeAll, as its gen. A
  // listing of the window sent before it is stale. Only a refresh writes here,
  // so a connection that refreshes nothing holds no entries.
  private readonly windowMarks = new Map<number, number>();
  // Each window's latest layout pane list since the last bootstrap started:
  // a bootstrap reply can predate a move these record, so its seed is checked
  // against them once (takeLayouts).
  private readonly layoutsSinceBootstrap = new Map<number, readonly number[]>();

  /**
   * Call immediately before the `list-panes -a` execute(). Returns captured gen.
   *
   * Also supersedes every listing in flight: a bootstrap is a full table
   * replacement via `seed()`, so no `list-panes -t` reply sent before it is
   * newer than what it seeds.
   */
  startBootstrap(): number {
    this.supersedeAll();
    return this.latestSupersedeGen;
  }

  /**
   * Supersede every query in flight, success and failure paths alike. A
   * bootstrap start does this; so does a connection change (ready, lost,
   * closed), whose in-flight queries were asked of a connection that no
   * longer answers for the topology — the next bootstrap owns the outcome.
   */
  supersedeAll(): void {
    this.windowMarks.clear();
    this.supersededAt = this.windowEpoch;
    this.layoutsSinceBootstrap.clear();
    this.latestSupersedeGen = ++this.bootstrapGen;
  }

  /** Call before applying seed(). Returns false if a newer event superseded this query. */
  isBootstrapCurrent(gen: number): boolean {
    return this.bootstrapGen === gen;
  }

  /**
   * Call on the bootstrap FAILURE path. True iff nothing has superseded this
   * bootstrap since it started — no newer bootstrap, no connection change.
   *
   * A newer bootstrap owns the topology outcome (it will seed a healthy table or
   * report its own failure), so a superseded attempt's rejection must stay
   * silent to avoid a false alarm on an already-repaired connection. A failure
   * that is NOT superseded so — including one whose gen was
   * bumped only by `invalidateWindow` — is the authoritative topology state and
   * must be reported. [LAW:no-silent-failure]
   */
  isLatestBootstrap(gen: number): boolean {
    return this.latestSupersedeGen === gen;
  }

  /** Call on every `layout-change`, with the panes its layout lists. */
  recordLayout(windowId: number, panes: readonly number[]): void {
    this.layoutsSinceBootstrap.set(windowId, panes);
  }

  /** Call on a `layout-change` that did not parse: its window's last list no longer holds. */
  forgetLayout(windowId: number): void {
    this.layoutsSinceBootstrap.delete(windowId);
  }

  /** Call after a current bootstrap seeds. Returns and forgets the layouts recorded since it started. */
  takeLayouts(): [number, readonly number[]][] {
    const taken = [...this.layoutsSinceBootstrap];
    this.layoutsSinceBootstrap.clear();
    return taken;
  }

  /** Call immediately before the `list-panes -t @W` execute(). Returns captured gen. */
  startWindowRefresh(windowId: number): number {
    const gen = ++this.windowEpoch;
    this.windowMarks.set(windowId, gen);
    return gen;
  }

  /**
   * Call immediately before a `list-panes -t %P` execute(). Returns captured
   * gen. The reply lists the pane's window, which is known only once it
   * comes, so the locate marks no window.
   */
  startLocate(): number {
    return ++this.windowEpoch;
  }

  /**
   * Call before applying a listing of `windowId` sent at `gen`, by a window
   * refresh or a locate. Current iff nothing has superseded everything since
   * it was sent and no refresh of the window was sent after it.
   * [LAW:single-enforcer] One rule for every listing of one window, whichever
   *   query asked for it. While anything reads topology, every event that
   *   makes a window's listings suspect (a layout, a window-add or -close)
   *   refreshes it, and that refresh supersedes the listings sent before it.
   *   While nothing reads it, no refresh follows, and a stale listing lands
   *   in a table no one reads until a reader's attach bootstraps, which
   *   supersedes everything.
   */
  isListingCurrent(windowId: number, gen: number): boolean {
    return (
      this.isLocateCurrent(gen) && (this.windowMarks.get(windowId) ?? 0) <= gen
    );
  }

  /**
   * Call before acting on a locate's failure, or before reading its reply.
   * True iff nothing has superseded everything since it was sent: a newer
   * bootstrap places the pane itself, and a connection change makes the
   * answer one about a connection no longer current.
   */
  isLocateCurrent(gen: number): boolean {
    return gen > this.supersededAt;
  }

  /**
   * Call when a window's membership changes (window-add / window-close).
   * Invalidates any in-flight bootstrap (its reply can predate the change).
   * The refresh the change starts supersedes the window's listings in flight.
   */
  invalidateWindow(windowId: number): void {
    this.bootstrapGen++;
    this.layoutsSinceBootstrap.delete(windowId);
  }
}

// ---------------------------------------------------------------------------
// Topology parsing helpers — used by TmuxClient and bridge clients
// ---------------------------------------------------------------------------

/**
 * Parse one line of `list-panes -F "$PANE_LIST_FORMAT"` output (`-a` or
 * `-t @W`). The three-field form without the floating flag parses too.
 *
 * Returns null for a line that does not match.
 *
 * This is response-block output, where `TmuxParser.processLine()` no longer
 * strips a trailing `\r` run (needed so raw `capture-pane -p` bytes
 * survive) — so on a CRLF transport, the last line of this list can
 * legitimately carry one, and (per a doubled-up CRLF) more than one. `\r*$`
 * tolerates any run of them, as `recordFields` does for the record lines.
 */
export function parsePaneListLine(line: string): PaneListEntry | null {
  const m = line.match(/^%(\d+) @(\d+) \$(\d+)(?: ([01]?))?\r*$/);
  if (m === null) return null;
  return completeRecord<PaneListEntry>({
    paneId: parseUint(m[1]),
    windowId: parseUint(m[2]),
    sessionId: parseUint(m[3]),
    floating: m[4] === "1",
  });
}

// [LAW:no-silent-failure] [LAW:single-enforcer] The one rule for a reply of
// one item per line: a line the parser cannot read rejects the whole reply,
// since a skipped line would read as one item fewer, which the caller could
// not tell from a correct reply.
export function parseListReply<T>(
  command: string,
  output: readonly string[],
  parseLine: (line: string) => T | null,
): T[] {
  return output.map(
    (line) => parseLine(line) ?? unreadableReply(command, output),
  );
}

function unreadableReply(command: string, output: readonly string[]): never {
  throw new TmuxReplyFormatError(command, output);
}

// [LAW:one-source-of-truth] Every text field on WindowRecord/PaneRecord is
// decoded once, at this boundary; no downstream consumer re-decodes.
const decodeField = latin1ToText;

// tmux's #{session_id}/#{window_id}/#{pane_id} format variables are always
// sigil-prefixed ($N / @N / %N respectively — see SPEC.md and
// parsePaneListLine's regex above).
function parseSigilId(
  sigil: "$" | "@" | "%",
  field: string,
): number | undefined {
  return field.startsWith(sigil) ? parseUint(field.slice(1)) : undefined;
}

// The fields of one record line, or null when it does not have one per field
// of its `-F` format in protocol/encoder.ts.
function recordFields(
  line: string,
  format: readonly string[],
): string[] | null {
  const fields = readRecordFields(line);
  return fields?.length === format.length ? fields : null;
}

// [LAW:parse-dont-validate] A record whose every field parsed, or null: a
// field parser answers undefined for a value it cannot read, and one such
// field makes the whole line unreadable, never a record holding NaN.
function completeRecord<T extends object>(fields: {
  readonly [K in keyof T]: T[K] | undefined;
}): T | null {
  return Object.values(fields).includes(undefined) ? null : (fields as T);
}

/**
 * Parse one line from the fixed, library-owned `list-windows -a -F '...'`
 * format built by `listWindowsCommand()` (protocol/encoder.ts): tab-separated
 * `#{session_id} #{session_name} #{window_id} #{window_name}
 * #{window_width} #{window_height}`.
 *
 * Returns null for a line it cannot read: a field count other than six, or
 * an id or size that is not an unsigned integer.
 */
export function parseWindowRecordLine(line: string): WindowRecord | null {
  const fields = recordFields(line, WINDOW_RECORD_FIELDS);
  if (fields === null) return null;
  const [sessionId, sessionName, windowId, windowName, width, height] = fields;
  return completeRecord<WindowRecord>({
    sessionId: parseSigilId("$", sessionId),
    sessionName: decodeField(sessionName),
    windowId: parseSigilId("@", windowId),
    windowName: decodeField(windowName),
    width: parseUint(width),
    height: parseUint(height),
  });
}

// A pane's process as listed: the status `readPaneProcess` reads, with the
// running process's cwd and command. tmux's path and command for a pane with
// no running process are an empty pid's stand-ins, and are dropped.
function parsePaneProcess(
  dead: string,
  pid: string,
  cwd: string,
  currentCommand: string,
): PaneProcessState | undefined {
  const status = readPaneProcess(dead, pid);
  if (status?.state !== "running") return status;
  const path = cwd === "" ? null : readFreeText(cwd);
  const command = readFreeText(currentCommand);
  return path === undefined || command === undefined
    ? undefined
    : { ...status, cwd: path, currentCommand: command };
}

/**
 * Parse one line from the fixed, library-owned `list-panes -a -F '...'`
 * format built by `listPanesCommand()` (protocol/encoder.ts): tab-separated
 * `#{session_id} #{session_name} #{window_id} #{window_name} #{pane_id}
 * #{pane_dead} #{pane_current_path} #{pane_pid} #{pane_start_command}
 * #{pane_current_command} #{pane_width} #{pane_height}`, with
 * `pane_current_path` and `pane_current_command` escaped by
 * `escapeFreeTextField` (protocol/free-text.ts), so a tab or newline in either
 * can neither split a field nor end the line.
 *
 * Returns null for a line it cannot read, as `parseWindowRecordLine` does,
 * and for a `#{pane_dead}`/`#{pane_pid}` pair that names no process state.
 */
export function parsePaneRecordLine(line: string): PaneRecord | null {
  const fields = recordFields(line, PANE_RECORD_FIELDS);
  if (fields === null) return null;
  const [
    sessionId,
    sessionName,
    windowId,
    windowName,
    paneId,
    dead,
    cwd,
    pid,
    startCommand,
    currentCommand,
    width,
    height,
    title,
  ] = fields;
  return completeRecord<PaneRecord>({
    sessionId: parseSigilId("$", sessionId),
    sessionName: decodeField(sessionName),
    windowId: parseSigilId("@", windowId),
    windowName: decodeField(windowName),
    paneId: parseSigilId("%", paneId),
    process: parsePaneProcess(dead, pid, cwd, currentCommand),
    startCommand: decodeField(startCommand),
    width: parseUint(width),
    height: parseUint(height),
    title: decodeField(title),
  });
}

/**
 * Parse the whole reply to `newWindow()`'s `new-window -P -F` (protocol/
 * encoder.ts): exactly one line, the record `@N\t%N\t`. Returns null for any other
 * reply — a different line count included — same discipline as
 * `parseWindowRecordLine`.
 */
export function parseNewWindowReply(
  lines: readonly string[],
): NewWindowResult | null {
  const fields =
    lines.length === 1 ? recordFields(lines[0], NEW_WINDOW_REPLY_FIELDS) : null;
  if (fields === null) return null;
  const [windowId, paneId] = fields;
  return completeRecord<NewWindowResult>({
    windowId: parseSigilId("@", windowId),
    paneId: parseSigilId("%", paneId),
  });
}

/**
 * Parse the whole reply to `paneCwd()`'s `display-message -p`, which prints
 * `#{pane_current_path}` escaped by `escapeFreeTextField` as a one-field
 * record: exactly one line, unescaped and decoded to Unicode text.
 * "" is tmux's answer when it cannot read the pane's cwd (dead pane, or a
 * child that does not own the pty yet); `paneCwd()` rejects it. Null for any
 * other shape.
 */
export function parsePaneCwdReply(lines: readonly string[]): string | null {
  const fields =
    lines.length === 1 ? recordFields(lines[0], PANE_CWD_REPLY_FIELDS) : null;
  return (fields && readFreeText(fields[0])) ?? null;
}

/**
 * Parse one line from the fixed, library-owned `list-sessions -F '...'`
 * format built by `listSessionsCommand()` (protocol/encoder.ts): tab-separated
 * `#{session_id} #{session_name} #{session_windows} #{session_attached}`.
 *
 * Returns null for a line it cannot read, as `parseWindowRecordLine` does.
 *
 * `#{session_attached}` is tmux's count of attached clients (0/1/2/...), not
 * a boolean flag, so `attached` is any non-zero count rather than an
 * `=== "1"` check.
 */
export function parseSessionRecordLine(line: string): SessionRecord | null {
  const fields = recordFields(line, SESSION_RECORD_FIELDS);
  if (fields === null) return null;
  const [sessionId, sessionName, windowCount, attached] = fields;
  const attachedCount = parseUint(attached);
  return completeRecord<SessionRecord>({
    sessionId: parseSigilId("$", sessionId),
    sessionName: decodeField(sessionName),
    windowCount: parseUint(windowCount),
    attached: attachedCount === undefined ? undefined : attachedCount !== 0,
  });
}

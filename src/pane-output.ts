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
import {
  recordFields as readRecordFields,
  stripTransportCR,
} from "./protocol/record.js";
import { activePaneIds, finishPane, type Decoder } from "./sinks/decoder.js";
import { resourceId, parseSigilId } from "./protocol/targets.js";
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
 * `data` is the same `Uint8Array` instance shared by every sink matching the
 * same chunk. Treat it as read-only. Copy before retention.
 */
export interface ChunkPayload {
  /** Milliseconds of buffering for %extended-output. Zero is still extended. */
  readonly age?: number;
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
  [observePaneFlow]?(read: () => OutputBlock, idle?: boolean): void;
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

export { PANE_LIST_FORMAT } from "./protocol/encoder.js";

export type ScopedOutput = "window" | "session";
export type PaneRouting = Pick<PaneMeta, "windowId"> & Partial<PaneMeta>;
export interface WindowLinks {
  readonly windowId: number;
  sessions?: Pick<PaneMeta, "sessionId" | "sessionIds">;
  at: number;
  invalidated?: true;
}

type Placement =
  | {
      readonly kind: "present";
      readonly windowId: number;
      readonly at: number;
      readonly presentAt: number;
      readonly floating?: boolean;
    }
  | { readonly kind: "missing"; readonly windowId: number; readonly at: number }
  | { readonly kind: "unknown" | "retired"; readonly at: number };

function windowOf(placement: Placement): number | undefined {
  return "windowId" in placement ? placement.windowId : undefined;
}

/** What a layout or listing contradicted and which queries can re-place it. */
export interface Contradiction {
  readonly leftWindows: ReadonlySet<number>;
  readonly lostPanes: ReadonlySet<number>;
}

/**
 * [LAW:one-source-of-truth] The only pane membership table. The latest
 * evidence on each entry also fences listings that answered out of order.
 */
export class PaneTopologyManager {
  private readonly table = new Map<number, Placement>();
  // Window membership is shared by all its panes and waiting admissions.
  private readonly links = new Map<number, WindowLinks>();

  get(
    paneId: number,
  ): (PaneMeta & { readonly floating?: boolean }) | undefined {
    const entry = this.table.get(paneId);
    if (entry?.kind !== "present") return;
    const sessions = this.links.get(entry.windowId)?.sessions;
    if (sessions)
      return {
        ...sessions,
        windowId: entry.windowId,
        floating: entry.floating,
      };
  }

  routing(paneId: number): PaneRouting | undefined {
    const entry = this.table.get(paneId);
    if (entry?.kind === "present")
      return {
        windowId: entry.windowId,
        ...this.links.get(entry.windowId)?.sessions,
      };
  }

  windowLinks(windowId: number): WindowLinks {
    let links = this.links.get(windowId);
    if (!links) {
      links = { windowId, at: 0 };
      this.links.set(windowId, links);
    }
    return links;
  }

  observeOutput(paneId: number, at: number): boolean {
    const entry = this.table.get(paneId);
    if (entry && entry.kind !== "retired") return false;
    this.table.set(paneId, { kind: "unknown", at });
    return true;
  }

  *paneIds(): IterableIterator<number> {
    for (const [id, entry] of this.table)
      if (entry.kind !== "retired") yield id;
  }

  windowOf(paneId: number): number | undefined {
    const entry = this.table.get(paneId);
    return entry && windowOf(entry);
  }

  hasNewerEvidence(paneId: number, at: number): boolean {
    const entry = this.table.get(paneId);
    return (
      entry !== undefined &&
      (entry.at > at || (entry.kind === "present" && entry.presentAt > at))
    );
  }

  private group(entries: readonly PaneListEntry[]) {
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
    return windows;
  }

  private place(entries: readonly PaneListEntry[], at: number): Set<number> {
    const leftWindows = new Set<number>();
    for (const [windowId, { sessions, panes }] of this.group(entries)) {
      const links = this.windowLinks(windowId);
      if (links.at <= at) {
        const sessionIds = [...sessions];
        links.sessions =
          sessionIds.length === 1
            ? { sessionId: sessionIds[0] }
            : { sessionId: sessionIds[0], sessionIds };
        links.at = at;
      }
      for (const [paneId, floating] of panes) {
        const entry = this.table.get(paneId);
        const oldWindow = this.windowOf(paneId);
        if (entry && entry.at > at && entry.kind !== "unknown") {
          if (entry.kind === "present" && oldWindow !== windowId)
            leftWindows.add(windowId);
          continue;
        }
        if (
          entry?.kind === "present" &&
          entry.presentAt > at &&
          oldWindow !== windowId
        ) {
          leftWindows.add(windowId);
          continue;
        }
        if (oldWindow !== undefined && oldWindow !== windowId)
          leftWindows.add(oldWindow);
        this.table.set(paneId, {
          kind: "present",
          at,
          presentAt: Math.max(
            at,
            entry?.kind === "present" ? entry.presentAt : 0,
          ),
          windowId,
          floating,
        });
      }
    }
    return leftWindows;
  }

  clear(): void {
    this.table.clear();
    this.links.clear();
  }

  /** A full listing supersedes older membership, including missing panes. */
  seed(
    entries: readonly PaneListEntry[],
    at = 0,
    preserve: (paneId: number) => boolean = () => false,
  ): ReadonlySet<number> {
    for (const id of this.table.keys())
      if (!this.hasNewerEvidence(id, at) && !preserve(id))
        this.table.delete(id);
    return this.place(entries, at);
  }

  keepOnly(panes: ReadonlySet<number>): void {
    for (const id of this.table.keys())
      if (!panes.has(id)) this.table.delete(id);
  }

  updateWindow(
    windowId: number,
    entries: readonly Omit<PaneListEntry, "windowId">[],
    at = 0,
  ): Contradiction {
    const next = new Set(entries.map((e) => e.paneId));
    const lostPanes = new Set<number>();
    for (const [id, entry] of this.table) {
      if (
        windowOf(entry) !== windowId ||
        next.has(id) ||
        this.hasNewerEvidence(id, at)
      )
        continue;
      if (entry.kind === "missing") continue;
      lostPanes.add(id);
      this.table.set(id, { kind: "missing", windowId, at });
    }
    const leftWindows = this.place(
      entries.map((e) => ({ ...e, windowId })),
      at,
    );
    return { leftWindows, lostPanes };
  }

  /** tmux 3.8 omits floating panes from layouts, even when they still exist. */
  unplaceContradicted(
    windowId: number,
    layoutPanes: readonly number[],
    at = 0,
    track: (id: number) => boolean = () => true,
  ): Contradiction {
    const listed = new Set(layoutPanes);
    const lostPanes = new Set<number>();
    for (const [id, entry] of this.table) {
      if (
        this.hasNewerEvidence(id, at) ||
        windowOf(entry) !== windowId ||
        listed.has(id) ||
        entry.kind === "missing" ||
        (entry.kind === "present" && entry.floating)
      )
        continue;
      this.table.set(id, { kind: "missing", windowId, at });
      lostPanes.add(id);
    }
    const leftWindows = new Set<number>();
    for (const id of listed) {
      if (!this.table.has(id) && !track(id)) continue;
      const oldWindow = this.observePaneWindow(id, windowId, at);
      if (oldWindow !== undefined) leftWindows.add(oldWindow);
    }
    return { leftWindows, lostPanes };
  }

  /** A layout or active-pane notification can prove the window before links. */
  observePaneWindow(
    paneId: number,
    windowId: number,
    at: number,
  ): number | undefined {
    const entry = this.table.get(paneId);
    if (this.hasNewerEvidence(paneId, at)) return;
    if (entry?.kind === "present" && entry.windowId === windowId) {
      this.table.set(paneId, { ...entry, presentAt: at });
      return;
    }
    const oldWindow = this.windowOf(paneId);
    this.table.set(paneId, { kind: "present", windowId, at, presentAt: at });
    // An earlier omission already queried the source.
    if (entry?.kind !== "missing" && oldWindow !== windowId) return oldWindow;
  }

  /** The window's membership is suspect, but its panes may still live. */
  removeWindow(windowId: number, at = 0): number[] {
    const links = this.links.get(windowId);
    if (links && links.at <= at) {
      links.invalidated = true;
      this.links.delete(windowId);
    }
    const unplaced: number[] = [];
    for (const [id, entry] of this.table) {
      if (windowOf(entry) !== windowId || this.hasNewerEvidence(id, at))
        continue;
      if (entry.kind !== "missing")
        this.table.set(id, { kind: "missing", windowId, at });
      unplaced.push(id);
    }
    return unplaced;
  }

  retirePane(paneId: number, at: number): void {
    this.table.set(paneId, { kind: "retired", at });
  }

  /** Once there are no replies left, none can revive a retired pane. */
  pruneRetired(): void {
    for (const [id, entry] of this.table)
      if (entry.kind === "retired") this.table.delete(id);
  }
}

// ---------------------------------------------------------------------------
// SinkRegistry — scope-bifurcated dispatch
// ---------------------------------------------------------------------------

// One attachment: the sink plus its attach sequence number. The record object
// IS the attachment's identity, so the same sink attached twice is two entries.
interface Attachment {
  readonly seq: number;
  readonly sink: Decoder;
}

// Internal per-scope bucket of attachments, in attach order.
type Bucket = Set<Attachment>;

type ScopedCutoff = Partial<Record<ScopedOutput, number>>;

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
  | {
      readonly kind: "live";
      readonly scopes?: readonly ScopedOutput[];
      readonly after?: ScopedCutoff;
    }
  | {
      readonly kind: "replay";
      readonly attachedBy: number;
      readonly scopes?: readonly ScopedOutput[];
      readonly after?: ScopedCutoff;
    };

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
  private readonly lastScoped = {
    window: new Map<number, Set<Attachment>>(),
    session: new Map<number, Set<Attachment>>(),
  };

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
      if (scope.kind === "window" || scope.kind === "session") {
        const history = this.lastScoped[scope.kind];
        for (const [id, prior] of history) {
          prior.delete(attachment);
          if (!prior.size) history.delete(id);
        }
      }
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
    return this.hasScopedReaders("session") || this.hasScopedReaders("window");
  }

  hasScopedReaders(scope: ScopedOutput): boolean {
    return (
      (scope === "session" ? this.sessionAttachments : this.windowAttachments)
        .size > 0
    );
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
    meta: PaneRouting | undefined,
    admission: DispatchAdmission,
  ): void {
    this.select(msg.paneId, meta, admission, this.writeSelected, msg);
  }

  /** [LAW:single-enforcer] Idle demand and dispatch use the same selection. */
  hasLiveReader(paneId: number, meta: PaneRouting | undefined): boolean {
    return this.select(paneId, meta, liveAdmission, hasReader, undefined);
  }

  private select<T, A>(
    paneId: number,
    meta: PaneRouting | undefined,
    admission: DispatchAdmission,
    use: (
      pane: Bucket | undefined,
      window: Bucket[] | undefined,
      session: Bucket[] | undefined,
      server: Bucket | undefined,
      by: number,
      after: ScopedCutoff | undefined,
      arg: A,
    ) => T,
    arg: A,
  ): T {
    const scopes = admission.scopes;
    const window =
      meta &&
      (!scopes || scopes.includes("window")) &&
      this.hasScopedReaders("window")
        ? this.scopedBuckets("window", meta)
        : undefined;
    const session =
      meta?.sessionId !== undefined &&
      (!scopes || scopes.includes("session")) &&
      this.hasScopedReaders("session")
        ? this.scopedBuckets("session", meta)
        : undefined;
    return admission.kind === "live"
      ? use(
          this.paneAttachments.get(paneId),
          window,
          session,
          this.serverAttachments,
          this.lastSeq,
          admission.after,
          arg,
        )
      : use(
          undefined,
          window,
          session,
          undefined,
          admission.attachedBy,
          admission.after,
          arg,
        );
  }

  private readonly writeSelected = (
    pane: Bucket | undefined,
    window: Bucket[] | undefined,
    session: Bucket[] | undefined,
    server: Bucket | undefined,
    by: number,
    after: ScopedCutoff | undefined,
    msg: ChunkPayload,
  ): void => {
    // Freeze all scopes before the first sink can attach or detach.
    const paneSnap = snapshotBucket(pane);
    const windows = window?.map(snapshotBucket);
    const sessions = session?.map(snapshotBucket);
    const serverSnap = snapshotBucket(server);
    if (window)
      this.trackReaders("window", msg.paneId, window, by, after?.window ?? 0);
    if (session)
      this.trackReaders(
        "session",
        msg.paneId,
        session,
        by,
        after?.session ?? 0,
      );
    writeSnapshot(paneSnap, msg, by);
    if (windows)
      for (const snap of windows) writeSnapshot(snap, msg, by, after?.window);
    if (sessions)
      for (const snap of sessions) writeSnapshot(snap, msg, by, after?.session);
    writeSnapshot(serverSnap, msg, by);
  };

  private scopedBuckets(scope: ScopedOutput, meta: PaneRouting): Bucket[] {
    const buckets: Bucket[] = [];
    if (scope === "window") {
      const window = this.windowAttachments.get(meta.windowId);
      if (window) buckets.push(window);
    } else if (meta.sessionId !== undefined) {
      for (const id of meta.sessionIds ?? [meta.sessionId]) {
        const session = this.sessionAttachments.get(id);
        if (session) buckets.push(session);
      }
    }
    return buckets;
  }

  private trackReaders(
    scope: ScopedOutput,
    paneId: number,
    current: Bucket[],
    by: number,
    after: number,
  ): void {
    const history = this.lastScoped[scope];
    const prior = history.get(paneId) ?? new Set<Attachment>();
    for (const attachment of prior) {
      if (
        attachment.seq <= after ||
        attachment.seq > by ||
        current.some((bucket) => bucket.has(attachment))
      )
        continue;
      prior.delete(attachment);
      attachment.sink.gap?.(paneId);
    }
    for (const bucket of current)
      for (const attachment of bucket) {
        if (attachment.seq > by) break;
        if (attachment.seq > after) prior.add(attachment);
      }
    if (prior.size) history.set(paneId, prior);
    else history.delete(paneId);
  }

  private notifyGap(
    bucket: Bucket | undefined,
    paneId: number | undefined,
    by: number,
  ): void {
    if (!bucket) return;
    for (const { sink, seq } of bucket) {
      if (seq > by) break;
      sink.gap?.(paneId);
    }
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
  *scopedPaneIds(): IterableIterator<number> {
    yield* this.lastScoped.window.keys();
    yield* this.lastScoped.session.keys();
  }

  /** Readers with an earlier prefix may end before a held gap replays. */
  *scopedReaders(
    scope: ScopedOutput,
    paneId: number,
    by: number,
  ): Iterable<BytesSink> {
    for (const { sink, seq } of this.lastScoped[scope].get(paneId) ?? [])
      if (seq <= by) yield sink;
  }

  /** A scoped break can affect prior recipients and newly admitted readers. */
  scopedGap(
    paneId: number,
    by = this.lastSeq,
    meta?: PaneRouting,
    notified?: ReadonlySet<BytesSink>,
    scopes: readonly ScopedOutput[] = ["window", "session"],
    after?: ScopedCutoff,
  ): void {
    for (const scope of scopes) {
      const from = after?.[scope] ?? 0;
      const previous = this.lastScoped[scope].get(paneId);
      const affected = new Set<Attachment>();
      for (const attachment of previous ?? [])
        if (attachment.seq > from && attachment.seq <= by) {
          previous?.delete(attachment);
          affected.add(attachment);
        }
      if (!previous?.size) this.lastScoped[scope].delete(paneId);
      if (meta)
        for (const bucket of this.scopedBuckets(scope, meta))
          for (const attachment of bucket)
            if (attachment.seq > from && attachment.seq <= by)
              affected.add(attachment);
      for (const { sink } of affected)
        if (!notified?.has(sink)) sink.gap?.(paneId);
    }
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

  *decodedPaneIds(): Iterable<number> {
    for (const bucket of this.buckets())
      for (const { sink } of bucket) yield* sink[activePaneIds]?.() ?? [];
  }

  finishPaneHistory(paneId: number): void {
    this.lastScoped.window.delete(paneId);
    this.lastScoped.session.delete(paneId);
    for (const bucket of this.buckets())
      for (const { sink } of bucket) sink[finishPane]?.(paneId);
  }

  /** Notify attachments that survived the loss of the previous stream. */
  gap(attachedBy: number): void {
    this.lastScoped.window.clear();
    this.lastScoped.session.clear();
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
    this.lastScoped.window.clear();
    this.lastScoped.session.clear();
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
        if (this.sessionAttachments.size === 0) this.lastScoped.session.clear();
        return;
      case "window":
        this.windowAttachments.delete(scope.windowId);
        if (this.windowAttachments.size === 0) this.lastScoped.window.clear();
        return;
      case "pane":
        this.paneAttachments.delete(scope.paneId);
        return;
    }
  }
}

function hasReader(
  pane: Bucket | undefined,
  window: Bucket[] | undefined,
  session: Bucket[] | undefined,
  server: Bucket | undefined,
): boolean {
  return Boolean(
    pane?.size || window?.length || session?.length || server?.size,
  );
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
//   the current attach sequence, so the comparison admits every snapshot member.
function writeSnapshot(
  snap: SinkSnapshot,
  msg: ChunkPayload,
  attachedBy: number,
  after = 0,
): void {
  if (snap === undefined) return;
  if (Array.isArray(snap)) {
    for (const a of snap)
      if (a.seq > after && a.seq <= attachedBy) a.sink.write(msg);
    return;
  }
  if (snap.seq > after && snap.seq <= attachedBy) snap.sink.write(msg);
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
  private bootstrap = 0;
  private bootstrapInvalidated = false;
  // A single chronology orders listings and layout evidence.
  private revision = 0;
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
  private readonly layoutsSinceBootstrap = new Map<
    number,
    { readonly panes: readonly number[]; readonly at: number }
  >();

  /**
   * Call immediately before the `list-panes -a` execute(). Returns captured gen.
   *
   * Also supersedes every listing in flight: a bootstrap is a full table
   * replacement via `seed()`, so no `list-panes -t` reply sent before it is
   * newer than what it seeds.
   */
  startBootstrap(): number {
    this.supersedeAll();
    return this.bootstrap;
  }

  /**
   * Supersede every query in flight, success and failure paths alike. A
   * bootstrap start does this; so does a connection change (ready, lost,
   * closed), whose in-flight queries were asked of a connection that no
   * longer answers for the topology — the next bootstrap owns the outcome.
   */
  supersedeAll(): void {
    this.windowMarks.clear();
    this.supersededAt = ++this.revision;
    this.layoutsSinceBootstrap.clear();
    this.bootstrap = this.revision;
    this.bootstrapInvalidated = false;
  }

  /** Call before applying seed(). Returns false if a newer event superseded this query. */
  isBootstrapCurrent(gen: number): boolean {
    return this.isLatestBootstrap(gen) && !this.bootstrapInvalidated;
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
    return this.bootstrap === gen;
  }

  /** Call on every `layout-change`, with the panes its layout lists. */
  recordLayout(windowId: number, panes: readonly number[]): number {
    const at = this.markPresence();
    this.layoutsSinceBootstrap.set(windowId, { panes, at });
    return at;
  }

  markPresence(): number {
    return ++this.revision;
  }

  /** Call on a `layout-change` that did not parse: its window's last list no longer holds. */
  forgetLayout(windowId: number): void {
    this.layoutsSinceBootstrap.delete(windowId);
  }

  /** Call after a current bootstrap seeds. Returns and forgets the layouts recorded since it started. */
  takeLayouts() {
    const taken = [...this.layoutsSinceBootstrap].sort(
      ([, a], [, b]) => a.at - b.at,
    );
    this.layoutsSinceBootstrap.clear();
    return taken;
  }

  /** Call immediately before the `list-panes -t @W` execute(). Returns captured gen. */
  startWindowRefresh(windowId: number): number {
    const gen = ++this.revision;
    this.windowMarks.set(windowId, gen);
    return gen;
  }

  /**
   * Call immediately before a `list-panes -t %P` execute(). Returns captured
   * gen. The reply lists the pane's window, which is known only once it
   * comes, so the locate marks no window.
   */
  startLocate(): number {
    return ++this.revision;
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
  invalidateWindow(windowId: number): number {
    this.bootstrapInvalidated = true;
    this.layoutsSinceBootstrap.delete(windowId);
    const at = ++this.revision;
    this.windowMarks.set(windowId, at);
    return at;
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
 * Trailing carriage returns belong to the formatted transport record.
 */
export function parsePaneListLine(line: string): PaneListEntry | null {
  const m = stripTransportCR(line).match(
    /^%(\d+) @(\d+) \$(\d+)(?: ([01]?))?$/,
  );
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

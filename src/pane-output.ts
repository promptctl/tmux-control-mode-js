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
import { invoke } from "./deliver.js";
import { readUtf8Field } from "./protocol/byte-codec.js";
import {
  NEW_WINDOW_REPLY_FIELDS,
  PANE_CWD_REPLY_FIELDS,
  PANE_RECORD_FIELDS,
  SESSION_RECORD_FIELDS,
  WINDOW_RECORD_FIELDS,
} from "./protocol/encoder.js";
import { readFreeText } from "./protocol/free-text.js";
import { readPaneProcess } from "./protocol/pane-process.js";
import { recordFields, stripTransportCR } from "./protocol/record.js";
import {
  activePaneIds,
  finishPane,
  writeFinal,
  type Decoder,
} from "./sinks/decoder.js";
import {
  parseResourceId,
  resourceId,
  parseSigilId,
} from "./protocol/targets.js";
import { parseUint } from "./protocol/uint.js";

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
 * - `write(msg)` runs synchronously. Exceptions from sink callbacks reach the
 *   host's uncaught-error channel while delivery to other attachments continues.
 * - `msg.data` is shared across all sinks for the same chunk — read-only.
 * - `gap(paneId)` signals a break in that pane's stream, in write order.
 *   A tmux pause, disabled output or output outside this scope breaks continuity.
 *   Window/session readers can also miss bytes on buffer overflow or
 *   when the client discards output it cannot place.
 *   Discard partial parser state for that pane. The next bytes may begin
 *   mid-line or mid-character. An omitted ID interrupts all panes on this client.
 *   On connection replacement, deliver the old stream's gap before
 *   `reconnected`. A later gap interrupts the new stream.
 *   Like write(), it runs synchronously.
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
        if (entry?.kind !== "unknown" && this.hasNewerEvidence(paneId, at)) {
          if (entry?.kind === "present" && oldWindow !== windowId)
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

  /** A full listing supersedes older membership where its evidence still holds. */
  seed(
    entries: readonly PaneListEntry[],
    at = 0,
    windowCurrent: (windowId: number) => boolean = () => true,
  ): ReadonlySet<number> {
    const current = entries.filter(({ windowId }) => windowCurrent(windowId));
    // A row for a changed destination cannot place the pane there. Its
    // omission from a current source still contradicts the old placement.
    const listed = new Set(current.map(({ paneId }) => paneId));
    const windows = new Set(entries.map(({ windowId }) => windowId));
    for (const [id, entry] of this.table) {
      if (entry.kind !== "present") continue;
      const { windowId } = entry;
      if (entry.presentAt > at) windows.add(windowId);
      if (
        !listed.has(id) &&
        !this.hasNewerEvidence(id, at) &&
        windowCurrent(windowId)
      )
        // [LAW:types-are-the-program] An unplaced pane can still have live
        // output and pressure bookkeeping. Absence is settled separately.
        this.table.set(id, { kind: "missing", windowId, at });
    }
    for (const [windowId, links] of this.links) {
      if (!windows.has(windowId) && links.at <= at && windowCurrent(windowId)) {
        links.invalidated = true;
        this.links.delete(windowId);
      }
    }
    return this.place(current, at);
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
    if (!entries.length) {
      return {
        leftWindows: new Set(),
        lostPanes: new Set(this.removeWindow(windowId, at)),
      };
    }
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

  /** A filtered lookup describes one pane and the links to its window. */
  updatePane(
    entries: readonly PaneListEntry[],
    at: number,
  ): ReadonlySet<number> {
    return this.place(entries, at);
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
    const unplaced: number[] = [];
    let newerPresence = false;
    for (const [id, entry] of this.table) {
      if (windowOf(entry) !== windowId) continue;
      if (this.hasNewerEvidence(id, at)) {
        newerPresence ||= entry.kind === "present";
        continue;
      }
      if (entry.kind !== "missing")
        this.table.set(id, { kind: "missing", windowId, at });
      unplaced.push(id);
    }
    const links = this.links.get(windowId);
    if (links && links.at <= at && !newerPresence) {
      links.invalidated = true;
      this.links.delete(windowId);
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

// The record is the attachment's identity. Its bucket is also the authority
// for whether the attachment is still live when a snapshot reaches it.
interface Attachment {
  readonly bucket: Bucket;
  readonly seq: number;
  readonly sink: RegisteredSink;
}

type RegisteredSink = Decoder & { cancel?(): void };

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
      readonly final?: true;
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

  // Direct registry users isolate consumer code here. TopologyRouter supplies
  // its own sink adapter, which commits deliveries to the connector queue.
  constructor(
    private readonly prepare: (sink: Decoder) => RegisteredSink = isolatedSink,
  ) {}

  /**
   * Attach a sink to the given scope. Returns an idempotent disposer.
   *
   * Each call is an independent attachment — the same sink may be attached
   * multiple times; each yields its own entry and disposer. The disposer
   * calls `sink.end()` exactly once on the first invocation.
   */
  attach(sink: Decoder, scope: PaneScope): () => void {
    const prepared = this.prepare(sink);
    const bucket = this.getOrCreateBucket(scope);
    const attachment: Attachment = {
      bucket,
      seq: ++this.lastSeq,
      sink: prepared,
    };
    bucket.add(attachment);

    // [LAW:dataflow-not-control-flow] Idempotency is structural — delete()
    //   returns true only on the first removal, so end() fires at most once
    //   without a separate `disposed` flag.
    return () => {
      // A close can already have removed the attachment and posted its final
      // writes. An explicit disposer still cancels those queued callbacks.
      prepared.cancel?.();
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
      prepared.end();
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
   *   cannot back-fill the current chunk and cancellation still takes effect.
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
      final?: true,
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
          admission.final,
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
    final?: true,
  ): void => {
    // Freeze all scopes before the first sink can attach or detach.
    const paneSnap = snapshotBucket(pane, by);
    const windows = window?.map((bucket) =>
      snapshotBucket(bucket, by, after?.window),
    );
    const sessions = session?.map((bucket) =>
      snapshotBucket(bucket, by, after?.session),
    );
    const serverSnap = snapshotBucket(server, by);
    // Commit both histories before calling any of their departed readers.
    const leftWindow =
      window &&
      this.trackReaders("window", msg.paneId, window, by, after?.window ?? 0);
    const leftSession =
      session &&
      this.trackReaders(
        "session",
        msg.paneId,
        session,
        by,
        after?.session ?? 0,
      );
    if (leftWindow)
      for (const attachment of leftWindow)
        gapAttachment(attachment, msg.paneId);
    if (leftSession)
      for (const attachment of leftSession)
        gapAttachment(attachment, msg.paneId);
    writeSnapshot(paneSnap, msg);
    if (windows) for (const snap of windows) writeSnapshot(snap, msg, final);
    if (sessions) for (const snap of sessions) writeSnapshot(snap, msg, final);
    writeSnapshot(serverSnap, msg);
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
  ): Attachment[] | undefined {
    const history = this.lastScoped[scope];
    const prior = history.get(paneId) ?? new Set<Attachment>();
    let departed: Attachment[] | undefined;
    for (const attachment of prior) {
      if (
        attachment.seq <= after ||
        attachment.seq > by ||
        current.some((bucket) => bucket.has(attachment))
      )
        continue;
      prior.delete(attachment);
      (departed ??= []).push(attachment);
    }
    for (const bucket of current)
      for (const attachment of bucket) {
        if (attachment.seq > by) break;
        if (attachment.seq > after) prior.add(attachment);
      }
    if (prior.size) history.set(paneId, prior);
    else history.delete(paneId);
    return departed;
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

  /** Payload recipients within the held cutoffs, before any departure gaps. */
  hasHeldRecipient(
    scope: ScopedOutput,
    by: number,
    after = 0,
    meta?: PaneRouting,
  ): boolean {
    if (by <= after) return false;
    const buckets = meta
      ? this.scopedBuckets(scope, meta)
      : (scope === "window"
          ? this.windowAttachments
          : this.sessionAttachments
        ).values();
    for (const bucket of buckets)
      for (const attachment of bucket) {
        if (attachment.seq > by) break;
        if (attachment.seq > after) return true;
      }
    return false;
  }

  /** Prior recipients can still need a gap after the pane changes scope. */
  hasHeldReader(
    scope: ScopedOutput,
    paneId: number,
    by: number,
    after = 0,
    meta?: PaneRouting,
  ): boolean {
    if (by <= after) return false;
    if (this.hasHeldRecipient(scope, by, after, meta)) return true;
    for (const attachment of this.lastScoped[scope].get(paneId) ?? [])
      if (attachment.seq > after && attachment.seq <= by) return true;
    return false;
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
    const affected = new Set<Attachment>();
    for (const scope of scopes) {
      const from = after?.[scope] ?? 0;
      const previous = this.lastScoped[scope].get(paneId);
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
    }
    for (const attachment of affected)
      if (!notified?.has(attachment.sink)) gapAttachment(attachment, paneId);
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
    const by = this.lastSeq;
    for (const bucket of this.buckets())
      for (const { sink, seq } of bucket) {
        if (seq > by) break;
        sink[finishPane]?.(paneId);
      }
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

// Bind each direct callback once so dispatch adds no per-chunk wrapper.
function isolatedSink(sink: Decoder): Decoder {
  const write = (msg: ChunkPayload) => sink.write(msg);
  const gap = (paneId: number | undefined) => sink.gap?.(paneId);
  const finish = (paneId: number) => sink[finishPane]?.(paneId);
  const final = sink[writeFinal]?.bind(sink);
  const end = () => sink.end();
  return {
    write: (msg) => invoke(write, msg),
    gap: (paneId) => invoke(gap, paneId),
    [finishPane]: (paneId) => invoke(finish, paneId),
    [writeFinal]: final && ((msg) => invoke(final, msg)),
    [activePaneIds]: sink[activePaneIds]?.bind(sink),
    end: () => invoke(end, undefined),
  };
}

function gapAttachment(attachment: Attachment, paneId: number): void {
  if (attachment.bucket.has(attachment)) attachment.sink.gap?.(paneId);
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

// [LAW:dataflow-not-control-flow] Capturing the sole eligible reference keeps
// the common one-reader route allocation-free. Multiple recipients need a
// copy since a callback can change the membership during delivery.
function snapshotBucket(
  bucket: Bucket | undefined,
  by: number,
  after = 0,
): SinkSnapshot {
  if (!bucket?.size) return undefined;
  let first: Attachment | undefined;
  let many: Attachment[] | undefined;
  for (const attachment of bucket) {
    if (attachment.seq > by) break;
    if (attachment.seq <= after) continue;
    if (many) many.push(attachment);
    else if (first) many = [first, attachment];
    else first = attachment;
  }
  return many ?? first;
}

// [LAW:dataflow-not-control-flow] Dispatches on the snapshot's shape, not on
//   any behavioral condition — the write to each frozen member runs the same
//   way regardless of how membership was materialized.
function writeSnapshot(
  snap: SinkSnapshot,
  msg: ChunkPayload,
  final?: true,
): void {
  if (snap === undefined) return;
  if (Array.isArray(snap)) {
    for (const attachment of snap) writeAttachment(attachment, msg, final);
  } else {
    writeAttachment(snap, msg, final);
  }
}

function writeAttachment(
  attachment: Attachment,
  msg: ChunkPayload,
  final?: true,
): void {
  if (!attachment.bucket.has(attachment)) return;
  const { sink } = attachment;
  if (final && sink[writeFinal]) sink[writeFinal](msg);
  else sink.write(msg);
}

// ---------------------------------------------------------------------------
// TopologyEpochTracker — stale-result guard for async topology queries
// ---------------------------------------------------------------------------

/**
 * [LAW:single-enforcer] One chronology for evidence that can overlap a listing.
 * Native counted replies take their place in wire order. A promise can deliver
 * an older snapshot, so it can only replace facts no newer than its request.
 */
export class TopologyEpochTracker {
  private revision = 0;
  private fullAt = 0;
  private readonly windowMarks = new Map<number, number>();
  private readonly layouts = new Map<
    number,
    { readonly panes: readonly number[]; readonly at: number }
  >();

  markPresence(): number {
    return ++this.revision;
  }

  recordLayout(windowId: number, panes: readonly number[], at: number): void {
    this.layouts.set(windowId, { panes, at });
  }

  recordFullListing(at: number): void {
    this.fullAt = at;
  }

  isListingCurrent(at: number): boolean {
    return this.fullAt <= at;
  }

  recordWindow(windowId: number, at: number): void {
    this.windowMarks.set(windowId, at);
  }

  isWindowCurrent(windowId: number, at: number): boolean {
    return (
      this.isListingCurrent(at) && (this.windowMarks.get(windowId) ?? 0) <= at
    );
  }

  *layoutsAfter(at: number, windowId?: number) {
    for (const [id, layout] of this.layouts) {
      if (
        (windowId === undefined || windowId === id) &&
        layout.at > at &&
        this.isWindowCurrent(id, layout.at)
      )
        yield [id, layout] as const;
    }
  }

  /** With no older replies left, the table carries all current evidence. */
  prune(): void {
    this.windowMarks.clear();
    this.layouts.clear();
  }
}

// ---------------------------------------------------------------------------
// Topology parsing helpers — used by TmuxClient and bridge clients
// ---------------------------------------------------------------------------

/**
 * Parse one row of the pane topology listing. The three-field form
 * without the floating flag parses too.
 *
 * Returns undefined for a line that does not match.
 *
 * Trailing carriage returns belong to the formatted transport record.
 */
export function parsePaneListLine(line: string): PaneListEntry | undefined {
  const m = stripTransportCR(line).match(
    /^%(\d+) @(\d+) \$(\d+)(?: ([01]?))?$/,
  );
  if (m === null) return undefined;
  return completeRecord<PaneListEntry>({
    paneId: parseResourceId(m[1]),
    windowId: parseResourceId(m[2]),
    sessionId: parseResourceId(m[3]),
    floating: m[4] === "1",
  });
}

// [LAW:parse-dont-validate] A record whose every field parsed, or undefined: a
// field parser answers undefined for a value it cannot read, and one such
// field makes the whole line unreadable, never a record holding NaN.
function completeRecord<T extends object>(fields: {
  readonly [K in keyof T]: T[K] | undefined;
}): T | undefined {
  return Object.values(fields).includes(undefined) ? undefined : (fields as T);
}

/**
 * Parse one line from the fixed, library-owned `list-windows -a -F '...'`
 * format built by `listWindowsCommand()` (protocol/encoder.ts): tab-separated
 * `#{session_id} #{session_name} #{window_id} #{window_name}
 * #{window_width} #{window_height}`.
 *
 * Returns undefined for a line it cannot read: a field count other than six, or
 * an id or size that is not an unsigned integer.
 */
export function parseWindowRecordLine(line: string): WindowRecord | undefined {
  const fields = recordFields(line, WINDOW_RECORD_FIELDS.length);
  if (fields === undefined) return undefined;
  const [sessionId, sessionName, windowId, windowName, width, height] = fields;
  return completeRecord<WindowRecord>({
    sessionId: parseSigilId("$", sessionId),
    sessionName: readUtf8Field(sessionName),
    windowId: parseSigilId("@", windowId),
    windowName: readUtf8Field(windowName),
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
  const path = readPanePath(cwd);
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
 * Returns undefined for a line it cannot read, as `parseWindowRecordLine` does,
 * and for a `#{pane_dead}`/`#{pane_pid}` pair that names no process state.
 */
export function parsePaneRecordLine(line: string): PaneRecord | undefined {
  const fields = recordFields(line, PANE_RECORD_FIELDS.length);
  if (fields === undefined) return undefined;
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
    sessionName: readUtf8Field(sessionName),
    windowId: parseSigilId("@", windowId),
    windowName: readUtf8Field(windowName),
    paneId: parseSigilId("%", paneId),
    process: parsePaneProcess(dead, pid, cwd, currentCommand),
    startCommand: readUtf8Field(startCommand),
    width: parseUint(width),
    height: parseUint(height),
    title: readUtf8Field(title),
  });
}

/**
 * A complete creation reply has exactly one `@N\t%N\t` record. Extra lines
 * invalidate the reply, but an unambiguous pair still identifies what tmux
 * created and can accompany the failure.
 */
export function parseNewWindowReply(
  lines: readonly string[],
): { kind: "complete" | "surplus"; created: NewWindowResult } | undefined {
  let created: NewWindowResult | undefined;
  for (const line of lines) {
    const fields = recordFields(line, NEW_WINDOW_REPLY_FIELDS.length);
    if (fields === undefined) continue;
    const windowId = parseSigilId("@", fields[0]);
    const paneId = parseSigilId("%", fields[1]);
    if (windowId === undefined || paneId === undefined) continue;
    if (created && (created.windowId !== windowId || created.paneId !== paneId))
      return undefined;
    created ??= { windowId, paneId };
  }
  if (created)
    return { kind: lines.length === 1 ? "complete" : "surplus", created };
  return undefined;
}

// tmux writes an empty field when it cannot locate a pane's cwd. A
// legitimate filesystem path is nonempty, unlike other free-text fields.
function readPanePath(field: string): string | null | undefined {
  return field === "" ? null : readFreeText(field);
}

export function parsePaneCwdLine(line: string): string | null | undefined {
  const fields = recordFields(line, PANE_CWD_REPLY_FIELDS.length);
  return fields && readPanePath(fields[0]);
}

/**
 * Parse one line from the fixed, library-owned `list-sessions -F '...'`
 * format built by `listSessionsCommand()` (protocol/encoder.ts): tab-separated
 * `#{session_id} #{session_name} #{session_windows} #{session_attached}`.
 *
 * Returns undefined for a line it cannot read, as `parseWindowRecordLine` does.
 *
 * `#{session_attached}` is tmux's count of attached clients (0/1/2/...), not
 * a boolean flag, so `attached` is any non-zero count rather than an
 * `=== "1"` check.
 */
export function parseSessionRecordLine(
  line: string,
): SessionRecord | undefined {
  const fields = recordFields(line, SESSION_RECORD_FIELDS.length);
  if (fields === undefined) return undefined;
  const [sessionId, sessionName, windowCount, attached] = fields;
  const attachedCount = parseUint(attached);
  return completeRecord<SessionRecord>({
    sessionId: parseSigilId("$", sessionId),
    sessionName: readUtf8Field(sessionName),
    windowCount: parseUint(windowCount),
    attached: attachedCount === undefined ? undefined : attachedCount !== 0,
  });
}

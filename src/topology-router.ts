import type { LineRequests } from "./command-line.js";
import type { ConnectionState, TopologyError } from "./connection-state.js";
import type { OutputChange } from "./emitter.js";
// src/topology-router.ts
// TopologyRouter — the shared substrate component for pane-output routing.
//
// [LAW:one-source-of-truth] Every transport client composes one TopologyRouter rather than each
//   re-implementing the topology bootstrap + notification routing + byte dispatch that would
//   otherwise be duplicated across them.
// [LAW:single-enforcer] Bootstrap policy, race-protection, and notification routing live
//   here only. Transport adapters call onTransportReady / handleNotification / dispatchBytes;
//   they do NOT own a topology table, a sink registry, or a bootstrap method.
// [LAW:effects-at-boundaries] Adapters issue the commands and own the emitter.

import {
  PaneAction,
  type CommandResponse,
  type PaneOutputMessage,
  type TmuxMessage,
} from "./protocol/types.js";
import {
  refreshClientPaneAction,
  listPaneTopology,
  type TmuxCommand,
} from "./protocol/encoder.js";
import {
  SinkRegistry,
  observePaneFlow,
  type PaneFlowSink,
  type OutputBlock,
  PaneTopologyManager,
  liveAdmission,
  TopologyEpochTracker,
  type Contradiction,
  parsePaneListLine,
  serverScope,
  type AttachOptions,
  type ChunkPayload,
  type PaneListEntry,
  type PaneRouting,
  type ScopedOutput,
  type WindowLinks,
} from "./pane-output.js";
import {
  activePaneIds,
  finishPane,
  resetBeforeFlush,
  stopDecoding,
  writeFinal,
  type Decoder,
} from "./sinks/decoder.js";
import { automaticPaneFlow, type PaneFlowPort } from "./pane-flow.js";
import type { DeliveryQueue, Outcome } from "./delivery-queue.js";
import { TmuxReplyFormatError } from "./errors.js";
import { readListReply } from "./reply.js";

/** Construction options for {@link TopologyRouter}. */
export interface TopologyRouterOptions {
  /**
   * Pause panes no attachment is interested in, continuing them when interest
   * returns. Default off — when off the router does no interest tracking and no
   * pane-action traffic, and behaves exactly as before this option existed.
   * [LAW:no-mode-explosion]
   */
  readonly idlePaneSuppression?: boolean;
}

// [LAW:types-are-the-program] The command runner is a first-class param, not
// an ambient dependency. TopologyRouter has no TmuxClient reference — the transport
// adapter injects the one capability the router needs (executing a command string).
export type RunCommand = (cmd: string) => Promise<CommandResponse>;

// Output for panes topology did not know when it arrived, held while a query
// that may place them is outstanding. Each chunk carries the attach seq at
// arrival so replay never reaches a sink attached afterwards. `bytes` is
// their total, capped at HELD_BYTES_LIMIT.
const scopedOutputs = ["window", "session"] as const;

interface BoundWindow {
  routing: PaneRouting;
  readonly links: WindowLinks;
}

type Cutoffs = Partial<Record<ScopedOutput, number>>;

function hasCutoff(cutoffs: Cutoffs): boolean {
  return cutoffs.window !== undefined || cutoffs.session !== undefined;
}
type OutputLossReason = Extract<
  TopologyError,
  { kind: "output-loss" }
>["reason"];
type HeldLossReason = Exclude<OutputLossReason, "overflow">;
type ScopedRoutes = Partial<Record<ScopedOutput, PaneRouting>>;

interface HeldAdmission extends Omit<ChunkPayload, "data"> {
  through: Cutoffs;
  bound: BoundWindow | undefined;
  placementLost?: true;
}

// [LAW:types-are-the-program] A queued scope exit only needs to reset prior
// recipients. It has neither a payload nor an explicit gap for new readers.
type HeldEvent = HeldAdmission &
  (
    | { readonly kind: "data"; readonly data: Uint8Array; lossReported?: true }
    | {
        readonly kind: "gap";
        readonly switched: boolean;
        readonly notified: ReadonlySet<Decoder>;
      }
    | { readonly kind: "exit" }
  );

interface Hold {
  events: HeldEvent[];
  // [LAW:one-source-of-truth] Index the final retained event per pane for
  // coalescing breaks without scanning the replay queue on each refusal.
  readonly last: Record<ScopedOutput, Map<number, HeldEvent>>;
  readonly clientGaps: { by: number; covered: Set<number> }[];
  bytes: number;
  refusedBytes: number;
}

// [LAW:types-are-the-program] The runner and whether it may still be queried
//   are one value: a query runner that is not the pane-action runner is
//   unrepresentable. The panes whose output a live connection has asked tmux
//   to locate, and the output it holds for panes not yet placed, belong to
//   its server: pane ids
//   restart on a new one, so every connection change drops them by
//   construction, however the adapter announces it.
interface LiveConnection {
  readonly phase: "live";
  readonly topology: PaneTopologyManager;
  readonly epoch: TopologyEpochTracker;
  readonly flow: OutputFlow;
  readonly automatic: ReturnType<typeof automaticPaneFlow>;
  readonly flowPort: PaneFlowPort;
  readonly recentOutput: Map<number, number>;
  readonly retiring: Map<number, { queued: boolean }>;
  readonly locating: Map<number, number>;
  readonly refreshing: Map<number, number>;
  readonly pendingPresence: Map<number, number>;
  presenceQueued: boolean;
  outputRevision: number;
  readonly run: RunCommand;
  readonly located: Set<number>;
  readonly hold: Hold;
  readonly inFlight: Set<number | typeof READY_REPLAY>;
  bootstrap?: number;
}
type Connection =
  | { readonly phase: "none" }
  | LiveConnection
  | {
      readonly phase: "lost";
      readonly attachedBy: number;
    };

const NO_CONNECTION: Connection = { phase: "none" };
const READY_REPLAY = Symbol();

/** A bridge's initial view of output coverage on its upstream connection. */
export interface OutputFlowSnapshot {
  readonly paused: readonly number[];
  readonly off: readonly number[];
  readonly noOutput: boolean;
}

/** Package-only accessor, shared by hosts and bridges from separate copies. */
export const readOutputFlow = Symbol.for(
  "@promptctl/tmux-control-mode-js/readOutputFlow",
);

// [LAW:one-source-of-truth] A pause, pane Off and the client flag
// overlap. Undoing one must never grant coverage through another.
class OutputFlow {
  // Viewers respond to actual tmux notifications while the owner handles requests.
  readonly pauses: Set<number>;
  private readonly off: Set<number>;
  private noOutput: boolean;

  constructor(initial?: OutputFlowSnapshot) {
    this.pauses = new Set(initial?.paused);
    this.off = new Set(initial?.off);
    this.noOutput = initial?.noOutput ?? false;
  }

  snapshot(): OutputFlowSnapshot | undefined {
    if (this.pauses.size === 0 && this.off.size === 0 && !this.noOutput)
      return undefined;
    return Object.freeze({
      paused: Object.freeze([...this.pauses]),
      off: Object.freeze([...this.off]),
      noOutput: this.noOutput,
    });
  }

  change({ type, paneId }: OutputChange) {
    const disabled = type === "output-disabled";
    if (paneId === undefined) this.noOutput = disabled;
    else if (disabled) this.off.add(paneId);
    else this.off.delete(paneId);
  }
  block(id: number): OutputBlock {
    if (this.pauses.has(id)) return "continue";
    return this.noOutput || this.off.has(id) ? "write" : undefined;
  }

  // A raw command or older bridge can restore output without a notice.
  writing(id: number) {
    this.noOutput = false;
    this.off.delete(id);
  }

  retire(id: number) {
    this.pauses.delete(id);
    this.off.delete(id);
  }

  *paneIds(): Iterable<number> {
    yield* this.pauses;
    yield* this.off;
  }
}

/**
 * Reporting seam for topology errors.
 *
 * [LAW:effects-at-boundaries] The router is a pure substrate with no emitter; it
 *   cannot perform the notification itself. It DESCRIBES the failure by calling
 *   this seam, and the transport adapter (which owns an emitter) PERFORMS the
 *   emission — wiring it to a `topology-error` event.
 * [LAW:no-silent-failure] This is a required construction dependency, not an
 *   optional callback: a TopologyRouter that silently drops bootstrap failures
 *   is not constructible.
 */
export type ReportTopologyError = (error: TopologyError) => void;

// Cap on output held for unplaced panes (see TopologyRouter.hold).
export const HELD_BYTES_LIMIT = 4 * 1024 * 1024;

// [LAW:no-silent-failure] A rejected command can carry any thrown value; normalize
//   to Error and give it a self-describing prefix so a consumer that logs only
//   `ev.error.message` sees the bootstrap context (not a bare `close 1006`),
//   while the original is preserved as `.cause` — the underlying reason (a real
//   tmux error, or a transport close) is not lost. [FRAMING:representation]
//   This runs on the failure path, so it must be TOTAL: `String(value)` throws
//   for a null-prototype object or a throwing `toString`, and a throw here would
//   convert the caught rejection into an unhandled one — the exact silence this
//   removes. The coercion is guarded with a structural-tag fallback.
function topologyError(query: string, value: unknown): Error {
  let detail: string;
  try {
    detail = value instanceof Error ? value.message : String(value);
  } catch {
    detail = Object.prototype.toString.call(value);
  }
  return new Error(`topology ${query} failed: ${detail}`, { cause: value });
}

/**
 * TopologyRouter is the extracted, shared substrate for pane-output routing.
 *
 * It owns the topology table, the sink registry, the epoch/generation counter
 * for race-protection, the bootstrap coordinator, and the per-notification
 * routing logic. It has zero awareness of how TmuxMessages arrive or how
 * commands depart — those are the transport adapter's concern.
 *
 * Every transport adapter composes one TopologyRouter rather than duplicating
 * the routing logic.
 *
 * [LAW:one-source-of-truth] One implementation; three transport adapters share it.
 * [LAW:decomposition] The router does exactly one thing: route pane bytes and keep
 *   the topology table current. Connection lifecycle and event emission stay in the
 *   transport adapter.
 */
export class TopologyRouter {
  // [LAW:single-enforcer] SinkRegistry is the one byte-dispatch path.
  private readonly sinks = new SinkRegistry((sink) => this.posting(sink));
  // The runner and its observations are live together. An answer only
  // describes the connection that was asked.
  // [LAW:no-ambient-temporal-coupling] none → live → (lost →) none.
  //   onTransportReady, onTransportLost and onTransportClose own the moves.
  private connection: Connection = NO_CONNECTION;

  private readonly idlePaneSuppression: boolean;

  // [LAW:effects-at-boundaries] The one seam from failed topology work to
  //   the outside world. The router computes; this reports.
  private readonly reportTopologyError: ReportTopologyError;

  // [LAW:single-enforcer] The connector's queue: every sink write and end and
  //   every topology error the router produces is posted to it, and the
  //   router's public methods and query replies run as its steps. Consumer
  //   code never runs inside the router.
  private readonly delivery: DeliveryQueue;

  constructor(
    delivery: DeliveryQueue,
    reportTopologyError: ReportTopologyError,
    options?: TopologyRouterOptions,
    // Native tmux can answer a listing in the same turn as EOF. The
    // command stream delivers its answer in order with output and close.
    private readonly stream?: {
      readonly connectionState: ConnectionState;
      request(requests: LineRequests): void;
    },
  ) {
    this.delivery = delivery;
    this.reportTopologyError = reportTopologyError;
    this.idlePaneSuppression = options?.idlePaneSuppression === true;
  }

  // [LAW:dataflow-not-control-flow] One predicate answers "does anything need
  //   the topology table populated" — topology-scoped sinks, or idle suppression
  //   (which must know every pane to pause the idle ones).
  private needsTopology(): boolean {
    return this.sinks.hasTopologyDependentSinks() || this.idlePaneSuppression;
  }

  private canWrite(): boolean {
    return !this.stream || this.stream.connectionState.status === "ready";
  }

  // [LAW:single-enforcer] The one gate on starting a topology query: a live
  //   connection to ask, and something that reads the table. Without a
  //   reader the table goes unread until a reader's attach bootstraps it, so
  //   no caller checks before asking.
  private queryConnection(): LiveConnection | null {
    const conn = this.connection;
    return conn.phase === "live" && this.needsTopology() && this.canWrite()
      ? conn
      : null;
  }

  private reconcileInterest(): void {
    const conn = this.connection;
    if (!this.idlePaneSuppression || conn.phase !== "live" || !this.canWrite())
      return;
    const scoped = this.sinks.hasTopologyDependentSinks();
    const panes = new Set([
      ...conn.topology.paneIds(),
      ...this.sinks.paneScopedPaneIds(),
      ...conn.automatic.paneIds(),
    ]);
    const demand = new Map<number, boolean>();
    for (const paneId of panes) {
      const meta = conn.topology.routing(paneId);
      // An unplaced pane may yet belong to a scoped reader. Keep the stream
      // available while the lookup catches up.
      const unresolved = !meta
        ? scoped
        : meta.sessionId === undefined &&
          this.sinks.hasScopedReaders("session");
      demand.set(
        paneId,
        !this.sinks.hasLiveReader(paneId, meta) && !unresolved,
      );
    }
    conn.automatic.setIdleBatch(demand, conn.flowPort);
  }

  // ---------------------------------------------------------------------------
  // Transport adapter interface
  // ---------------------------------------------------------------------------

  /**
   * Called by the transport adapter when the connection is ready to accept
   * commands (e.g., once tmux's reply to the command it was started with has
   * closed, or post-welcome for WebSocket) — i.e. connectionState
   * reaching "ready", not merely the first byte arriving.
   *
   * Makes `runCommand` the live connection's runner, supersedes every query
   * a previous runner has in flight, and triggers a topology bootstrap if
   * any session- or window-scoped sinks are already attached.
   *
   * Re-announcing the same runner preserves pending work. A replacement
   * runner starts a new stream. Queued sends in `beforeBootstrap` run
   * after that boundary.
   */
  onTransportReady(
    runCommand: RunCommand,
    beforeBootstrap?: () => void,
    outputFlow?: OutputFlowSnapshot,
  ): void {
    this.delivery.step(() =>
      this.ready(runCommand, beforeBootstrap, outputFlow),
    );
  }

  private ready(
    runCommand: RunCommand,
    beforeBootstrap?: () => void,
    outputFlow?: OutputFlowSnapshot,
  ): void {
    // [LAW:no-ambient-temporal-coupling] Only a replacement proves a gap.
    // A loss followed by close still owes consumers their final flush.
    const previous = this.connection;
    if (previous.phase === "live" && previous.run !== runCommand)
      this.lost(previous.run);
    if (this.connection.phase === "lost")
      this.sinks.gap(this.connection.attachedBy);
    // [LAW:one-source-of-truth] Re-announcing the same runner keeps both
    // the held bytes and the queries that can still place them.
    if (this.connection.phase !== "live") {
      const connectionState = (): ConnectionState =>
        this.stream?.connectionState ??
        (this.connection === conn
          ? { status: "ready" }
          : { status: "closed", reason: "transport-error" });
      const conn: LiveConnection = {
        phase: "live",
        topology: new PaneTopologyManager(),
        epoch: new TopologyEpochTracker(),
        // [LAW:no-ambient-temporal-coupling] Stream coverage exists before
        // ready listeners, replayed work, or the topology bootstrap can read it.
        flow: new OutputFlow(outputFlow),
        automatic: automaticPaneFlow(this.stream ?? {}),
        flowPort: {
          get connectionState() {
            return connectionState();
          },
          send: (paneId, action) =>
            runCommand(refreshClientPaneAction(paneId, action)),
          report: (paneId, action, cause) =>
            this.delivery.step(() => {
              if (this.connection !== conn || !this.canWrite()) return;
              this.reportError(
                Object.assign(topologyError(action + " of %" + paneId, cause), {
                  kind: "flow" as const,
                  paneId,
                  action,
                }),
              );
            }),
        },
        recentOutput: new Map(),
        retiring: new Map(),
        locating: new Map(),
        refreshing: new Map(),
        pendingPresence: new Map(),
        presenceQueued: false,
        outputRevision: 0,
        run: runCommand,
        located: new Set(),
        hold: {
          events: [],
          last: { window: new Map(), session: new Map() },
          clientGaps: [],
          bytes: 0,
          refusedBytes: 0,
        },
        inFlight: new Set(),
      };
      this.connection = conn;
    }
    const conn = this.connection;
    // Queued commands may synchronously deliver bytes. They follow the
    // stream boundary and precede the topology query they can affect.
    if (beforeBootstrap) {
      conn.inFlight.add(READY_REPLAY);
      try {
        beforeBootstrap();
      } finally {
        conn.inFlight.delete(READY_REPLAY);
      }
    }
    if (this.connection !== conn) return;
    if (previous !== conn) this.bootstrap();
    this.releaseHeld(conn);
  }

  [readOutputFlow](): OutputFlowSnapshot | undefined {
    if (this.connection.phase === "live")
      return this.connection.flow.snapshot();
  }

  /**
   * Called by the transport adapter the moment the connection that `run`
   * served drops, before it rejects the commands in flight. Topology queries
   * stop until the next {@link onTransportReady}, whose bootstrap re-seeds,
   * and every query in flight is stale, so its answer — rows or a refusal —
   * changes nothing and reports nothing; sinks stay attached.
   */
  onTransportLost(run: RunCommand): void {
    this.delivery.step(this.lost, run);
  }

  private readonly lost = (run: RunCommand): void => {
    // [LAW:single-enforcer] The same identity rule as every query path: late
    //   evidence about an earlier connection says nothing about the current one.
    const conn = this.connection;
    if (conn.phase !== "live" || conn.run !== run) return;
    this.abandon(conn, "disconnect");
    conn.automatic.close();
    this.connection = {
      phase: "lost",
      attachedBy: this.sinks.attachSeq(),
    };
  };

  /**
   * Called by the transport adapter when the connection closes.
   *
   * Drains held output and calls `end()` exactly once on every still-attached
   * sink. After this call no command is issued and every query in flight is stale.
   */
  onTransportClose(): void {
    this.delivery.step(this.close);
  }

  private readonly close = (): void => {
    const conn = this.connection;
    if (conn.phase === "live") {
      this.abandon(conn, "close");
      conn.automatic.close();
    }
    this.connection = NO_CONNECTION;
    this.sinks.endAll();
  };

  // ---------------------------------------------------------------------------
  // Sink registration
  // ---------------------------------------------------------------------------

  /**
   * Attach a byte sink at the given scope. Returns an idempotent disposer.
   *
   * On a serial tmux stream a second listing has to wait for the first.
   * Let new readers share the pending one. Independent bridge RPCs can
   * overtake a stalled request, so those still get a fresh listing.
   */
  attachBytesSink(sink: PaneFlowSink, options?: AttachOptions): () => void {
    return this.delivery.step(() => {
      const scope = options?.scope ?? serverScope;
      if (scope.kind === "pane")
        sink[observePaneFlow]?.(
          () =>
            this.connection.phase === "live"
              ? this.connection.flow.block(scope.paneId)
              : undefined,
          this.connection.phase === "live" &&
            this.connection.automatic.hasPendingPause(scope.paneId),
        );
      const dispose = this.sinks.attach(sink, scope);
      // [LAW:dataflow-not-control-flow] Bootstrap trigger is driven by the data
      //   of the scope value and the connection's phase — not by a flag.
      if (
        (scope.kind === "session" || scope.kind === "window") &&
        this.connection.phase === "live" &&
        (!this.stream || !this.hasPendingBootstrap(this.connection))
      ) {
        this.bootstrap();
      }
      // Attaching changed this scope's admit count. Recompute against current
      // topology (covers server/pane scope immediately); a session/window
      // attach that triggered a bootstrap recomputes again when seed() lands.
      this.reconcileInterest();
      return () =>
        this.delivery.step(() => {
          dispose();
          if (this.connection.phase === "live") this.pruneHeld(this.connection);
          this.reconcileInterest();
        });
    });
  }

  // [LAW:no-ambient-temporal-coupling] A prior recipient that ends while
  // replay is pending still needs the interruption before its final flush.
  // Only those attachments and panes with a held break occupy space here.
  private readonly deferred = new WeakMap<Decoder, Set<number>>();

  // The registry posts writes and end through this wrapper. Each callback
  // runs after the transition that scheduled it and is bound once per reader.
  // [LAW:dataflow-not-control-flow] Ending swaps the sink the queued writes
  //   go to, so none reaches the consumer once its disposer or the
  //   connection's close has run; its end follows, exactly once.
  private posting(sink: Decoder) {
    let writeTo = (chunk: ChunkPayload): void => sink.write(chunk);
    let reset = (paneId?: number): void => sink.gap?.(paneId);
    // A synchronous notification can arrive while a write still waits in
    // the delivery queue. Both it and the decoded history prove interest.
    const pendingWrites = sink[activePaneIds] && new Map<number, number>();
    const write = (chunk: ChunkPayload): void => {
      const count = pendingWrites?.get(chunk.paneId);
      if (count === 1) pendingWrites?.delete(chunk.paneId);
      else if (count !== undefined) pendingWrites?.set(chunk.paneId, count - 1);
      writeTo(chunk);
    };
    const gap = (paneId?: number): void => reset(paneId);
    const end = (): void => {
      sink[stopDecoding]?.();
      sink.end();
    };
    let cancelled = false;
    let finalWrites = 0;
    // A close queues the last held suffix before end. A disposer can still
    // cancel it from inside an earlier callback.
    const writeBeforeEnd = (chunk: ChunkPayload): void => {
      finalWrites--;
      if (!cancelled) sink.write(chunk);
    };
    let active = true;
    const posted: Decoder & { cancel(): void } = {
      write: (chunk) => {
        if (pendingWrites)
          pendingWrites.set(
            chunk.paneId,
            (pendingWrites.get(chunk.paneId) ?? 0) + 1,
          );
        this.delivery.post(write, chunk);
      },
      [writeFinal]: (chunk) => {
        finalWrites++;
        this.delivery.post(writeBeforeEnd, chunk);
      },
      gap: (paneId) => {
        // [LAW:no-ambient-temporal-coupling] Retire this interruption at
        // commit. By callback time a newer pause can already be pending.
        if (paneId === undefined) this.deferred.delete(posted);
        else this.deferred.get(posted)?.delete(paneId);
        this.delivery.post(gap, paneId);
      },
      // [LAW:effects-at-boundaries] Only explicit cancellation silences
      // user callbacks. Close still owes the reader its gap before end.
      cancel: () => {
        cancelled = true;
        sink[stopDecoding]?.();
        reset = resetBeforeFlush(sink) ?? (() => undefined);
      },
      end: () => {
        active = false;
        if (!finalWrites) sink[stopDecoding]?.();
        writeTo = () => undefined;
        const pending = this.deferred.get(posted);
        if (pending) {
          this.deferred.delete(posted);
          for (const id of pending) this.delivery.post(gap, id);
        }
        this.delivery.post(end, undefined);
      },
    };
    if (pendingWrites)
      posted[activePaneIds] = function* () {
        yield* pendingWrites.keys();
        yield* sink[activePaneIds]?.() ?? [];
      };
    if (sink[finishPane])
      posted[finishPane] = (paneId) => {
        const conn = this.connection;
        if (conn.phase !== "live") return;
        const evidence = conn.retiring.get(paneId);
        this.delivery.post(() => {
          if (
            active &&
            conn === this.connection &&
            conn.retiring.get(paneId) === evidence
          )
            sink[finishPane]?.(paneId);
        }, undefined);
      };
    return posted;
  }

  private trackedPanes(conn: LiveConnection): Set<number> {
    return new Set([
      ...this.sinks.decodedPaneIds(),
      ...conn.automatic.paneIds(),
      ...conn.flow.paneIds(),
    ]);
  }

  private receivedNewerOutput(
    conn: LiveConnection,
    paneId: number,
    since: number,
  ): boolean {
    return (conn.recentOutput.get(paneId) ?? 0) > since;
  }

  private hasPendingBootstrap(conn: LiveConnection): boolean {
    return conn.bootstrap !== undefined && conn.inFlight.has(conn.bootstrap);
  }

  private hasListingBefore(conn: LiveConnection, at = Infinity): boolean {
    for (const query of conn.inFlight)
      if (typeof query === "number" && query < at) return true;
    return false;
  }

  private retirePane(
    conn: LiveConnection,
    paneId: number,
    at: number,
    since: number,
  ): void {
    if (
      conn.topology.hasNewerEvidence(paneId, at) ||
      (!this.stream && this.receivedNewerOutput(conn, paneId, since))
    )
      return;
    conn.topology.retirePane(paneId, at);
    conn.pendingPresence.delete(paneId);
    conn.flow.retire(paneId);
    // Output that preceded a counted reply may have started a Pause whose
    // own reply is still ahead of us. Leave that pressure attempt with its owner.
    if (
      !this.stream ||
      !this.receivedNewerOutput(conn, paneId, since) ||
      !conn.automatic.hasPendingPause(paneId)
    )
      conn.automatic.retire(paneId);
    conn.retiring.set(paneId, { queued: false });
  }

  private finishRetirements(conn: LiveConnection): void {
    for (const [paneId, evidence] of conn.retiring) {
      if (evidence.queued) continue;
      evidence.queued = true;
      this.sinks.finishPaneHistory(paneId);
      this.delivery.post(() => {
        if (conn.retiring.get(paneId) === evidence)
          conn.retiring.delete(paneId);
      }, undefined);
    }
  }

  // Direct readers and bridge accounting need no initial listing. Resolve
  // presence only when a report could mean one of their tracked panes left.
  private checkMissingPresence(
    where: number | "all",
    present: readonly number[] = [],
    at?: number,
  ): void {
    const conn = this.connection;
    if (conn.phase !== "live") return;
    const evidence = at ?? conn.epoch.markPresence();
    const tracked = this.trackedPanes(conn);
    const scoped = this.needsTopology();
    // The current table still fences replies issued before the last scoped
    // reader left. Keep that evidence until those replies have settled.
    if (!scoped && !this.hasListingBefore(conn))
      conn.topology.keepOnly(tracked);
    const reported = new Set(present);
    for (const id of tracked) {
      if (reported.has(id)) continue;
      const window = conn.topology.windowOf(id);
      if (
        scoped
          ? conn.topology.routing(id) === undefined &&
            (where === "all" || window === undefined || window === where)
          : where === "all" || window === undefined || window === where
      )
        conn.pendingPresence.set(id, evidence);
    }
    this.schedulePresenceCheck(conn);
  }

  private schedulePresenceCheck(conn: LiveConnection): void {
    if (
      conn.presenceQueued ||
      !conn.pendingPresence.size ||
      this.hasPendingBootstrap(conn)
    )
      return;
    conn.presenceQueued = true;
    // Notifications read together share a check. Their observers still run
    // immediately, and a later report can settle presence before the send.
    queueMicrotask(() =>
      this.delivery.step(() => {
        conn.presenceQueued = false;
        if (this.connection !== conn || this.hasPendingBootstrap(conn)) return;
        const tracked = this.trackedPanes(conn);
        for (const paneId of conn.pendingPresence.keys()) {
          if (!tracked.has(paneId)) conn.pendingPresence.delete(paneId);
        }
        if (
          [...conn.pendingPresence.keys()].some(
            (paneId) => !this.hasPendingPlacement(conn, paneId),
          )
        )
          this.bootstrap(true);
      }),
    );
  }

  private reportPresenceError(
    conn: LiveConnection,
    panes: Iterable<number>,
    cause: unknown,
  ): void {
    this.delivery.post(() => {
      if (this.connection === conn)
        conn.automatic.reportPresenceError(panes, cause);
    }, undefined);
  }

  private reportError(error: TopologyError): void {
    this.delivery.post(this.reportTopologyError, error);
  }

  // ---------------------------------------------------------------------------
  // Byte routing
  // ---------------------------------------------------------------------------

  /**
   * Dispatch one chunk to all matching sinks.
   *
   * Called by the transport adapter for every pane-output message. The topology
   * table is consulted per-chunk (dynamic membership — a scope added after
   * attach still matches future chunks for matching panes). The chunk's data
   * must stay valid until the drain of the step that dispatched it has run:
   * sinks receive it then.
   */
  dispatchBytes(payload: ChunkPayload): void {
    this.delivery.step(this.route, payload);
  }

  /** [LAW:single-enforcer] Convert pane notifications once for all adapters. */
  dispatchOutput(message: PaneOutputMessage): void {
    const { paneId, data } = message;
    this.dispatchBytes(
      message.type === "extended-output"
        ? { paneId, data, age: message.age }
        : { paneId, data },
    );
  }

  // Bound once, as is every per-message transition: a step allocates no closure.
  private readonly route = (payload: ChunkPayload): void => {
    const conn = this.connection;
    if (conn.phase !== "live") {
      this.sinks.dispatch(payload, undefined, liveAdmission);
      return;
    }
    const { paneId } = payload;
    const { hold, topology, epoch } = conn;
    const meta = topology.routing(paneId);
    conn.flow.writing(paneId);
    conn.retiring.delete(paneId);
    conn.pendingPresence.delete(paneId);
    if (conn.inFlight.size)
      conn.recentOutput.set(paneId, ++conn.outputRevision);
    if (this.idlePaneSuppression && !meta)
      topology.observeOutput(paneId, epoch.markPresence());
    if (!this.needsTopology()) {
      this.sinks.dispatch(payload, meta, liveAdmission);
      return;
    }
    this.coverClientGaps(conn, paneId);
    if (!this.sinks.hasTopologyDependentSinks()) {
      this.sinks.dispatch(payload, meta, liveAdmission);
      if (!meta) this.locate(paneId);
      return;
    }
    const hasEarlier =
      hold.last.window.has(paneId) || hold.last.session.has(paneId);
    if (
      meta &&
      (meta.sessionId !== undefined ||
        !this.sinks.hasScopedReaders("session")) &&
      !hasEarlier
    ) {
      this.sinks.dispatch(payload, meta, liveAdmission);
      return;
    }
    const ready = this.readyScopes(meta);
    const after: Cutoffs = {};
    const through: Cutoffs = {};
    const by = this.sinks.attachSeq();
    for (const scope of scopedOutputs) {
      if (!this.sinks.hasScopedReaders(scope)) continue;
      const earlier = hold.last[scope].get(paneId)?.through[scope];
      if (ready.includes(scope)) {
        if (earlier !== undefined) after[scope] = through[scope] = earlier;
      } else through[scope] = by;
    }
    this.sinks.dispatch(payload, meta, { kind: "live", scopes: ready, after });
    if (payload.data.byteLength && hasCutoff(through)) {
      if (
        hasEarlier ||
        this.hasPendingPlacement(conn, paneId, meta?.windowId) ||
        (!meta && this.canWrite() && !conn.located.has(paneId))
      )
        this.hold(conn, payload, through, meta);
      else {
        for (const scope of scopedOutputs) {
          const limit = through[scope];
          if (limit !== undefined)
            this.sinks.scopedGap(paneId, limit, undefined, undefined, [scope]);
        }
        this.reportOutputLoss("unresolved", payload.data.byteLength);
      }
    }
    if (!meta) this.locate(paneId);
  };

  private readyScopes(meta?: PaneRouting): ScopedOutput[] {
    return scopedOutputs.filter((scope) =>
      scope === "window" ? meta !== undefined : meta?.sessionId !== undefined,
    );
  }

  private boundWindow(
    conn: LiveConnection,
    meta?: PaneRouting,
  ): BoundWindow | undefined {
    return (
      meta && { routing: meta, links: conn.topology.windowLinks(meta.windowId) }
    );
  }

  private remember(hold: Hold, event: HeldEvent): void {
    hold.events.push(event);
    for (const scope of scopedOutputs)
      if (event.through[scope] !== undefined)
        hold.last[scope].set(event.paneId, event);
    if (event.kind === "data") hold.bytes += event.data.byteLength;
  }

  private takeHeld(hold: Hold): HeldEvent[] {
    const events = hold.events;
    hold.events = [];
    hold.last.window.clear();
    hold.last.session.clear();
    hold.bytes = 0;
    return events;
  }

  // Keep one copy of the fitting prefix, even if both scoped audiences need it.
  private hold(
    conn: LiveConnection,
    payload: ChunkPayload,
    through: Cutoffs,
    meta?: PaneRouting,
  ): void {
    const hold = conn.hold;
    const { paneId, data } = payload;
    const bound = this.boundWindow(conn, meta);
    const admission = { paneId, through, bound };
    if (!this.hasHeldRecipient(conn, admission)) {
      // There can still be an exit behind the earlier held output. Let it
      // break that stream in order without charging bytes addressed elsewhere.
      this.rememberExit(hold, admission);
      return;
    }
    const size = data.byteLength;
    const retained = Math.min(size, HELD_BYTES_LIMIT - hold.bytes);
    if (retained) {
      this.remember(hold, {
        ...admission,
        kind: "data",
        age: payload.age,
        data: new Uint8Array(data.subarray(0, retained)),
      });
    }
    if (retained < size) {
      hold.refusedBytes += size - retained;
      this.holdGap(hold, paneId, { ...through }, bound, false);
    }
  }

  private hasHeldRecipient(
    conn: LiveConnection,
    event: HeldAdmission,
  ): boolean {
    for (const scope of scopedOutputs) {
      const by = event.through[scope];
      if (by === undefined) continue;
      const routing = this.heldRouting(conn, event, scope);
      if (
        this.sinks.hasHeldRecipient(
          scope,
          by,
          0,
          routing === "lost" ? undefined : routing,
        )
      )
        return true;
    }
    return false;
  }

  private rememberPending(conn: LiveConnection, event: HeldEvent): void {
    if (
      event.kind === "exit" ||
      (event.kind === "data" && !this.hasHeldRecipient(conn, event))
    )
      this.rememberExit(conn.hold, event);
    else this.remember(conn.hold, event);
  }

  private rememberExit(
    hold: Hold,
    { paneId, through, bound }: HeldAdmission,
  ): void {
    for (const scope of scopedOutputs) {
      const throughExit = through[scope];
      const previous = hold.last[scope].get(paneId);
      if (throughExit === undefined || previous?.kind !== "exit") continue;
      previous.through[scope] = Math.max(
        previous.through[scope] ?? 0,
        throughExit,
      );
      through[scope] = undefined;
    }
    if (hasCutoff(through))
      this.remember(hold, { paneId, through, bound, kind: "exit" });
  }

  // Keep a break behind only the scopes that still have earlier bytes held.
  private interruptScoped(
    paneId: number,
    switched = false,
    scopes: readonly ScopedOutput[] = scopedOutputs,
    by = this.sinks.attachSeq(),
  ): void {
    const conn = this.connection;
    if (conn.phase !== "live")
      return this.sinks.scopedGap(paneId, by, undefined, undefined, scopes);
    const meta = conn.topology.routing(paneId);
    const ready = this.readyScopes(meta);
    const through: Cutoffs = {};
    for (const scope of scopes) {
      const last = conn.hold.last[scope].get(paneId);
      const earlier = last?.through[scope];
      const known = ready.includes(scope);
      const awaiting =
        this.sinks.hasScopedReaders(scope) &&
        this.hasPendingPlacement(conn, paneId, meta?.windowId);
      if (known || (!last && !awaiting))
        this.sinks.scopedGap(paneId, by, meta, undefined, [scope], {
          [scope]: earlier,
        });
      const limit = known
        ? earlier === undefined
          ? undefined
          : Math.min(earlier, by)
        : last || awaiting
          ? by
          : undefined;
      if (limit !== undefined) through[scope] = limit;
    }
    this.holdGap(
      conn.hold,
      paneId,
      through,
      this.boundWindow(conn, meta),
      switched,
    );
  }

  private holdGap(
    hold: Hold,
    paneId: number,
    through: Cutoffs,
    bound: BoundWindow | undefined,
    switched: boolean,
  ): void {
    const notified = new Set<Decoder>();
    for (const scope of scopedOutputs) {
      const limit = through[scope];
      if (limit === undefined) continue;
      const last = hold.last[scope].get(paneId);
      if (
        last?.kind === "gap" &&
        !last.switched &&
        !switched &&
        !last.placementLost &&
        last.bound?.links === bound?.links &&
        (scope === "window" ||
          (last.bound?.routing.sessionId === bound?.routing.sessionId &&
            last.bound?.routing.sessionIds === bound?.routing.sessionIds))
      ) {
        last.through[scope] = Math.max(last.through[scope] ?? 0, limit);
        through[scope] = undefined;
        continue;
      }
      const previous = [...this.sinks.scopedReaders(scope, paneId, limit)];
      if (!last) {
        for (const sink of previous) notified.add(sink);
        this.sinks.scopedGap(paneId, limit, undefined, undefined, [scope]);
      } else {
        for (const reader of previous) {
          const pending = this.deferred.get(reader) ?? new Set<number>();
          pending.add(paneId);
          this.deferred.set(reader, pending);
        }
      }
    }
    if (hasCutoff(through))
      this.remember(hold, {
        paneId,
        kind: "gap",
        through,
        bound,
        notified,
        switched,
      });
  }

  private releaseHeld(conn: LiveConnection, locateUnplaced = true): void {
    const { hold } = conn;
    // A listing can reveal panes before they print. Convert the client-wide
    // break to the same ordered scoped gap as soon as an ID is known.
    if (hold.clientGaps.length)
      for (const id of conn.topology.paneIds()) this.coverClientGaps(conn, id);
    if (locateUnplaced && !conn.inFlight.size) hold.clientGaps.length = 0;
    if (locateUnplaced) {
      const unplaced = new Set<number>();
      for (const { paneId, bound, placementLost } of hold.events)
        if (
          !bound &&
          !placementLost &&
          !conn.retiring.has(paneId) &&
          !conn.topology.routing(paneId)
        )
          unplaced.add(paneId);
      for (const id of unplaced) {
        if (this.connection !== conn) return;
        this.locate(id);
      }
    }
    if (this.connection !== conn) return;
    this.drainHeld(conn, "unresolved", locateUnplaced);
    this.finishRetirements(conn);
  }

  private drainHeld(
    conn: LiveConnection,
    reason: HeldLossReason,
    settleUnplaced = true,
  ): void {
    const { hold } = conn;
    this.reportOutputLoss("overflow", hold.refusedBytes);
    hold.refusedBytes = 0;
    const events = this.takeHeld(hold);
    if (!events.length) return;
    const final = reason !== "unresolved";

    // Find the next known suffix for each unresolved prefix. A reader of
    // that suffix can need the break before its first write for this pane.
    const nextRouting = new Map<number, ScopedRoutes>();
    const suffixes = new Map<HeldEvent, ScopedRoutes>();
    let index = events.length - 1;
    for (
      let event = events[index];
      event !== undefined;
      event = events[--index]
    ) {
      this.resolveHeldPlacement(conn, event);
      for (const scope of scopedOutputs) {
        const by = event.through[scope];
        if (by === undefined) continue;
        const routing = this.heldRouting(conn, event, scope);
        const later = nextRouting.get(event.paneId);
        if (routing && routing !== "lost") {
          if (
            event.kind !== "data" ||
            !this.sinks.hasHeldRecipient(scope, by, 0, routing)
          )
            continue;
          const next = later ?? {};
          next[scope] = routing;
          nextRouting.set(event.paneId, next);
        } else if (later?.[scope]) {
          const suffix = suffixes.get(event) ?? {};
          suffix[scope] = later[scope];
          suffixes.set(event, suffix);
        }
      }
    }

    let lostBytes = 0;
    const gapCutoffs = new Map<PaneRouting, Cutoffs>();
    for (const event of events) {
      const { paneId, age } = event;
      const pending: Cutoffs = {};
      for (const scope of scopedOutputs) {
        const attachedBy = event.through[scope];
        if (attachedBy === undefined) continue;
        const routing = this.heldRouting(conn, event, scope);
        const meta = routing === "lost" ? undefined : routing;
        // Late readers can receive a known suffix before older readers.
        const earlier = hold.last[scope].get(paneId)?.through[scope] ?? 0;
        const awaiting =
          routing === undefined &&
          !final &&
          (!settleUnplaced ||
            this.hasPendingPlacement(
              conn,
              paneId,
              event.bound?.routing.windowId,
            ));
        const waitingBy = awaiting ? attachedBy : Math.min(attachedBy, earlier);
        if (this.sinks.hasHeldReader(scope, paneId, waitingBy))
          pending[scope] = waitingBy;
        if (
          awaiting ||
          !this.sinks.hasHeldReader(scope, paneId, attachedBy, earlier, meta)
        )
          continue;
        const after = { [scope]: earlier };
        if (
          event.kind === "exit" ||
          (event.kind === "data" &&
            meta &&
            !this.sinks.hasHeldRecipient(scope, attachedBy, earlier, meta))
        ) {
          this.sinks.scopedGap(
            paneId,
            attachedBy,
            undefined,
            undefined,
            [scope],
            after,
          );
        } else if (event.kind === "gap" || !meta) {
          const suffix = meta ? undefined : suffixes.get(event)?.[scope];
          if (suffix) {
            const cutoffs = gapCutoffs.get(suffix) ?? {};
            after[scope] = Math.max(earlier, cutoffs[scope] ?? 0);
            cutoffs[scope] = Math.max(after[scope], attachedBy);
            gapCutoffs.set(suffix, cutoffs);
          }
          this.sinks.scopedGap(
            paneId,
            attachedBy,
            meta ?? suffix,
            event.kind === "gap" ? event.notified : undefined,
            [scope],
            after,
          );
          if (event.kind === "data" && !event.lossReported) {
            event.lossReported = true;
            lostBytes += event.data.byteLength;
          }
        } else {
          this.sinks.dispatch({ paneId, data: event.data, age }, meta, {
            kind: "replay",
            attachedBy,
            scopes: [scope],
            after,
            final: final || undefined,
          });
        }
      }
      if (hasCutoff(pending)) {
        event.through = pending;
        this.rememberPending(conn, event);
      }
    }
    this.reportOutputLoss(reason, lostBytes);
  }

  private coverClientGaps(conn: LiveConnection, paneId: number): void {
    for (const { by, covered } of conn.hold.clientGaps) {
      if (covered.has(paneId)) continue;
      this.interruptScoped(paneId, true, scopedOutputs, by);
      covered.add(paneId);
    }
  }

  private resolveHeldPlacement(
    conn: LiveConnection,
    event: HeldAdmission,
  ): void {
    if (event.placementLost) return;
    const bound = (event.bound ??= this.boundWindow(
      conn,
      conn.topology.routing(event.paneId),
    ));
    if (
      bound &&
      bound.routing.sessionId === undefined &&
      !bound.links.invalidated &&
      bound.links.sessions
    )
      bound.routing = {
        windowId: bound.routing.windowId,
        ...bound.links.sessions,
      };
  }

  private heldRouting(
    conn: LiveConnection,
    event: HeldAdmission,
    scope: ScopedOutput,
  ): PaneRouting | "lost" | undefined {
    const { bound, paneId } = event;
    if (event.placementLost) return "lost";
    if (!bound) return conn.retiring.has(paneId) ? "lost" : undefined;
    if (scope === "window" || bound.routing.sessionId !== undefined)
      return bound.routing;
    if (bound.links.invalidated || conn.retiring.has(paneId)) return "lost";
  }

  private *heldPaneIds(hold: Hold): Iterable<number> {
    yield* hold.last.window.keys();
    yield* hold.last.session.keys();
  }

  // A positive notification can announce a move that took place after these
  // bytes. Only a reply that can still describe their own placement may place
  // them. Chunks that already knew their window can still learn its links.
  private discardUnbound(conn: LiveConnection, paneId: number): void {
    const { hold } = conn;
    if (!hold.last.window.has(paneId) && !hold.last.session.has(paneId)) return;
    for (const event of hold.events)
      if (event.paneId === paneId && !event.bound) event.placementLost = true;
  }

  // Freeze any newly resolved membership and release space for bytes that
  // no remaining reader can receive, even when a scope exit must still wait.
  private pruneHeld(conn: LiveConnection): void {
    const { hold } = conn;
    if (!hold.events.length) return;
    for (const event of this.takeHeld(hold)) {
      this.resolveHeldPlacement(conn, event);
      for (const scope of scopedOutputs) {
        const by = event.through[scope];
        if (by === undefined) continue;
        const routing = this.heldRouting(conn, event, scope);
        const earlier = hold.last[scope].get(event.paneId)?.through[scope] ?? 0;
        if (
          !this.sinks.hasHeldReader(
            scope,
            event.paneId,
            Math.min(by, earlier),
          ) &&
          !this.sinks.hasHeldReader(
            scope,
            event.paneId,
            by,
            earlier,
            routing === "lost" ? undefined : routing,
          )
        )
          event.through[scope] = undefined;
      }
      if (hasCutoff(event.through)) this.rememberPending(conn, event);
    }
  }

  private abandon(conn: LiveConnection, reason: HeldLossReason): void {
    this.drainHeld(conn, reason);
    conn.hold.clientGaps.length = 0;
  }

  private reportOutputLoss(reason: OutputLossReason, bytes: number): void {
    if (!bytes) return;
    const context =
      reason === "overflow" ? "hold overflow" : `output loss (${reason})`;
    this.reportError(
      Object.assign(
        new Error(
          `topology ${context}: ${bytes} bytes of early output were not delivered to session/window sinks`,
        ),
        { kind: "output-loss" as const, reason, bytes },
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Topology notification routing
  // ---------------------------------------------------------------------------

  /**
   * Route one TmuxMessage for its topology side effects.
   *
   * The router updates the topology table and triggers refreshes as needed.
   * It does NOT emit to any event listener — the transport adapter is responsible
   * for emitting non-pane messages to its own TypedEmitter.
   *
   * [LAW:single-enforcer] All topology mutations go through here. Transport
   *   adapters do not touch the topology table or the epoch tracker directly.
   */
  handleNotification(msg: TmuxMessage | OutputChange): void {
    this.delivery.step(this.routeNotification, msg);
  }

  // [LAW:single-enforcer] Keep a break ordered with held output, even
  // when its session membership is still being discovered.
  private interruptAll(cause: "session-changed" | "output-disabled"): void {
    const conn = this.connection;
    this.sinks.directGap(undefined);
    const panes = new Set(this.sinks.scopedPaneIds());
    if (conn.phase === "live") {
      if (this.sinks.hasTopologyDependentSinks())
        for (const id of conn.topology.paneIds()) panes.add(id);
      for (const id of this.heldPaneIds(conn.hold)) panes.add(id);
    }
    for (const id of panes)
      this.interruptScoped(id, cause === "session-changed");
    if (
      conn.phase === "live" &&
      conn.inFlight.size &&
      this.sinks.hasTopologyDependentSinks()
    )
      conn.hold.clientGaps.push({
        by: this.sinks.attachSeq(),
        covered: panes,
      });
  }

  private beforePaneWindow(
    conn: LiveConnection,
    paneId: number,
    windowId: number,
  ): void {
    if (conn.topology.routing(paneId)?.windowId !== windowId) {
      this.discardUnbound(conn, paneId);
      conn.located.delete(paneId);
    }
    conn.retiring.delete(paneId);
    conn.pendingPresence.delete(paneId);
  }

  private readonly routeNotification = (
    msg: TmuxMessage | OutputChange,
  ): void => {
    switch (msg.type) {
      case "continue":
        if (this.connection.phase === "live") {
          this.connection.flow.pauses.delete(msg.paneId);
          this.connection.automatic.observe(msg.paneId, PaneAction.Continue);
        }
        break;
      case "output-enabled":
        if (this.connection.phase === "live") this.connection.flow.change(msg);
        break;
      case "pause":
      case "output-disabled":
        if (this.connection.phase === "live") {
          if (msg.type === "pause") {
            this.connection.flow.pauses.add(msg.paneId);
            this.connection.automatic.observe(msg.paneId, PaneAction.Pause);
          } else this.connection.flow.change(msg);
        }
        if (msg.paneId === undefined) {
          this.interruptAll("output-disabled");
          break;
        }
        // [LAW:no-ambient-temporal-coupling] Waiting for continue would
        // flush an interrupted prefix if the reader detaches first.
        this.sinks.directGap(msg.paneId);
        this.interruptScoped(msg.paneId);
        break;
      case "window-add":
      case "unlinked-window-add":
      case "window-close":
      case "unlinked-window-close":
        // Each says only that the window's membership changed: a close also
        // comes for a window leaving one session that lives on in another
        // (unlink-window, move-window), and an add for a known window brought
        // along with the session it had (move-window, link-window). Its panes
        // are unplaced until a listing supplies new membership.
        {
          const conn = this.connection;
          if (conn.phase !== "live") break;
          const at = conn.epoch.markPresence();
          if (this.hasListingBefore(conn, at))
            conn.epoch.recordWindow(msg.windowId, at);
          for (const paneId of conn.topology.removeWindow(msg.windowId, at))
            conn.located.delete(paneId);
          if (
            msg.type === "window-close" ||
            msg.type === "unlinked-window-close"
          )
            this.checkMissingPresence(msg.windowId, [], at);
          this.reconcileInterest();
          this.refreshWindow(msg.windowId);
        }
        break;
      case "layout-change": {
        const conn = this.connection;
        if (conn.phase !== "live") break;
        // Positive layout members prove their window. An omission only
        // invalidates the old window, and floating panes can be omitted.
        if (msg.layout.kind === "parsed") {
          const panes = msg.layout.panes.map((p) => p.paneId);
          const at = conn.epoch.markPresence();
          const olderListing = this.hasListingBefore(conn, at);
          if (olderListing) conn.epoch.recordLayout(msg.windowId, panes, at);
          for (const paneId of panes)
            this.beforePaneWindow(conn, paneId, msg.windowId);
          const scoped = this.needsTopology();
          // Retain placements an outstanding reply could contradict, even
          // if its last scoped reader detached before this report arrived.
          const tracked =
            scoped || olderListing ? undefined : this.trackedPanes(conn);
          const contradicted = conn.topology.unplaceContradicted(
            msg.windowId,
            panes,
            at,
            (id) => tracked?.has(id) ?? true,
          );
          this.releaseHeld(conn, false);
          this.reconcileInterest();
          if (this.connection !== conn) break;
          this.checkMissingPresence(msg.windowId, panes, at);
          if (scoped) this.requery(contradicted, msg.windowId);
        } else {
          const at = conn.epoch.markPresence();
          if (this.hasListingBefore(conn, at))
            conn.epoch.recordWindow(msg.windowId, at);
          this.checkMissingPresence(msg.windowId, [], at);
          this.refreshWindow(msg.windowId);
        }
        break;
      }
      case "window-pane-changed": {
        const conn = this.connection;
        if (
          conn.phase !== "live" ||
          (!this.needsTopology() &&
            !this.hasListingBefore(conn) &&
            conn.topology.windowOf(msg.paneId) === undefined &&
            !this.trackedPanes(conn).has(msg.paneId))
        )
          break;
        const meta = conn.topology.routing(msg.paneId);
        this.beforePaneWindow(conn, msg.paneId, msg.windowId);
        const leftWindow = conn.topology.observePaneWindow(
          msg.paneId,
          msg.windowId,
          conn.epoch.markPresence(),
        );
        this.releaseHeld(conn, false);
        this.reconcileInterest();
        if (
          this.connection === conn &&
          (meta?.windowId !== msg.windowId || meta.sessionId === undefined)
        ) {
          if (leftWindow !== undefined) this.refreshWindow(leftWindow);
          this.refreshWindow(msg.windowId);
        }
        break;
      }
      case "session-changed":
      case "sessions-changed":
        // Switching changes which output can be heard, without setting
        // no-output. A change to the session list alone does neither.
        if (msg.type === "session-changed") this.interruptAll(msg.type);
        // Re-bootstrap on a real session change (switch-client, or a session
        // added/removed elsewhere) so the topology table reflects the newly
        // attached session or session list. Transport adapters now call
        // onTransportReady only once the connection's own startup handshake
        // is consumed (see the TmuxClient constructor), so the bootstrap
        // that triggers is no longer racing an empty FIFO — this case is not
        // compensating for that anymore. tmux also emits `session-changed`
        // once, unconditionally, right after every attach's startup guard
        // block, so this still re-fires at startup too; the epoch tracker
        // makes that redundant-but-harmless rather than load-bearing.
        if (this.needsTopology()) this.bootstrap();
        else if (msg.type === "sessions-changed")
          this.checkMissingPresence("all");
        break;
      default:
        // All other message types: no topology side effect.
        break;
    }
  };

  // ---------------------------------------------------------------------------
  // Private — bootstrap and per-window refresh
  // ---------------------------------------------------------------------------

  // [LAW:single-enforcer] Only this connection's outstanding queries can
  // place its held output. A retired runner may never answer.
  private query(
    conn: LiveConnection,
    command: TmuxCommand,
    settle: (reply: Outcome<CommandResponse>) => void,
    query: number,
  ): void {
    conn.inFlight.add(query);
    const complete = (reply: Outcome<CommandResponse>) => {
      try {
        if (
          conn.inFlight.has(query) &&
          this.connection === conn &&
          (reply.ok || this.canWrite())
        )
          settle(reply);
      } finally {
        if (conn.inFlight.delete(query) && this.connection === conn) {
          this.releaseHeld(conn);
          this.schedulePresenceCheck(conn);
          if (!this.hasListingBefore(conn)) {
            conn.recentOutput.clear();
            conn.topology.pruneRetired();
            conn.epoch.prune();
          }
        }
      }
    };
    if (!this.stream) {
      void this.delivery.settle(() => conn.run(command), complete);
      return;
    }
    // [LAW:no-ambient-temporal-coupling] Each listing is one tmux
    // command. Apply it at its block, before the next wire message.
    this.stream.request([
      {
        commands: [command],
        settle: (outcome) =>
          this.delivery.step(
            complete,
            outcome.kind === "answered"
              ? { ok: true, value: outcome.replies[0] }
              : {
                  ok: false,
                  error:
                    outcome.kind === "not-run"
                      ? outcome.failure
                      : outcome.error,
                },
          ),
      },
    ]);
  }

  private hasPendingPlacement(
    conn: LiveConnection,
    paneId: number,
    windowId = conn.topology.windowOf(paneId),
  ): boolean {
    return (
      this.hasPendingBootstrap(conn) ||
      conn.inFlight.has(READY_REPLAY) ||
      conn.locating.has(paneId) ||
      (windowId !== undefined && conn.refreshing.has(windowId))
    );
  }

  // [LAW:parse-dont-validate] A refusal or bad row supplies no topology evidence.
  private readListing(
    command: TmuxCommand,
    reply: Outcome<CommandResponse>,
    match: (row: PaneListEntry) => boolean = () => true,
  ): PaneListEntry[] {
    if (!reply.ok) throw reply.error;
    const rows = readListReply(command, reply.value, parsePaneListLine);
    const locations = new Map<number, number>();
    for (const row of rows) {
      const previous = locations.get(row.paneId);
      if (!match(row) || (previous !== undefined && previous !== row.windowId))
        throw new TmuxReplyFormatError(command, reply.value.output);
      locations.set(row.paneId, row.windowId);
    }
    return rows;
  }

  private bootstrap(checkPresence = false): void {
    const conn = this.connection;
    if (
      conn.phase !== "live" ||
      !this.canWrite() ||
      (!checkPresence && !this.needsTopology())
    )
      return;
    const sent = conn.epoch.markPresence();
    const candidates = new Set([
      ...this.trackedPanes(conn),
      ...this.heldPaneIds(conn.hold),
    ]);
    const since = conn.outputRevision;
    conn.pendingPresence.clear();
    // An independent request can overtake the earlier full listing.
    if (!this.stream && conn.bootstrap !== undefined)
      conn.inFlight.delete(conn.bootstrap);
    conn.bootstrap = sent;
    const command = listPaneTopology();
    this.query(
      conn,
      command,
      (reply) => {
        const at = this.stream ? conn.epoch.markPresence() : sent;
        this.settleBootstrap(conn, at, command, reply, candidates, since);
      },
      sent,
    );
  }

  private settleBootstrap(
    conn: LiveConnection,
    at: number,
    command: TmuxCommand,
    reply: Outcome<CommandResponse>,
    candidates: Set<number>,
    since: number,
  ): void {
    const { topology, epoch } = conn;
    if (this.stream) {
      for (const id of this.trackedPanes(conn)) candidates.add(id);
      for (const id of this.heldPaneIds(conn.hold)) candidates.add(id);
    }
    let rows: PaneListEntry[];
    try {
      rows = this.readListing(command, reply);
    } catch (cause) {
      this.reportPresenceError(
        conn,
        [...candidates].filter(
          (id) =>
            !topology.hasNewerEvidence(id, at) &&
            !this.receivedNewerOutput(conn, id, since),
        ),
        cause,
      );
      this.reportError(
        Object.assign(topologyError("bootstrap", cause), {
          kind: "bootstrap" as const,
        }),
      );
      return;
    }
    const present = new Set(rows.map(({ paneId }) => paneId));
    const known = new Set([...topology.paneIds(), ...candidates]);
    const windowCurrent = (windowId: number) =>
      epoch.isWindowCurrent(windowId, at);
    const absent = [...known].filter((paneId) => {
      const windowId = topology.windowOf(paneId);
      return (
        !present.has(paneId) &&
        (windowId === undefined || windowCurrent(windowId))
      );
    });
    const leftWindows = topology.seed(
      this.needsTopology()
        ? rows
        : rows.filter(({ paneId }) => known.has(paneId)),
      at,
      windowCurrent,
    );
    epoch.recordFullListing(at);
    if (!this.stream) this.supersedeTargetedListings(conn, at);
    for (const paneId of absent) this.retirePane(conn, paneId, at, since);
    const contradicted = this.protectLayouts(conn, at, {
      leftWindows,
      lostPanes: new Set(),
    });
    this.confirmRows(conn, rows, at);
    this.pruneHeld(conn);
    this.reconcileInterest();
    if (this.connection === conn) this.requery(contradicted);
  }

  private supersedeTargetedListings(conn: LiveConnection, at: number): void {
    for (const query of conn.inFlight)
      if (typeof query === "number" && query < at) conn.inFlight.delete(query);
    for (const [paneId, sent] of conn.locating) {
      if (sent >= at) continue;
      conn.locating.delete(paneId);
      conn.located.delete(paneId);
    }
    for (const [windowId, sent] of conn.refreshing)
      if (sent < at) conn.refreshing.delete(windowId);
  }

  // The latest layout can contradict a row for a pane not known when the
  // layout arrived. Apply that evidence before exposing any listing result.
  private protectLayouts(
    conn: LiveConnection,
    at: number,
    contradicted: Contradiction,
    windowId?: number,
  ): Contradiction {
    const leftWindows = new Set(contradicted.leftWindows);
    const lostPanes = new Set(contradicted.lostPanes);
    for (const [id, layout] of conn.epoch.layoutsAfter(at, windowId)) {
      const result = conn.topology.unplaceContradicted(
        id,
        layout.panes,
        layout.at,
      );
      for (const left of result.leftWindows) leftWindows.add(left);
      for (const lost of result.lostPanes) lostPanes.add(lost);
    }
    return { leftWindows, lostPanes };
  }

  private confirmRows(
    conn: LiveConnection,
    rows: readonly PaneListEntry[],
    at: number,
  ): void {
    for (const { paneId, windowId } of rows) {
      if (conn.topology.routing(paneId)?.windowId !== windowId) continue;
      if ((conn.pendingPresence.get(paneId) ?? 0) <= at)
        conn.pendingPresence.delete(paneId);
    }
  }

  // The queries that re-place what the table was told it got wrong. A pane
  // lost from one window may still be present in any other window.
  private requery(contradicted: Contradiction, ...windows: number[]): void {
    const conn = this.connection;
    for (const id of new Set([...contradicted.leftWindows, ...windows])) {
      if (this.connection !== conn) return;
      this.refreshWindow(id);
    }
    for (const paneId of contradicted.lostPanes) {
      if (this.connection !== conn) return;
      this.ask(paneId);
    }
  }

  private refreshWindow(windowId: number): void {
    const conn = this.queryConnection();
    if (conn === null) return;
    const sent = conn.epoch.markPresence();
    conn.refreshing.set(windowId, sent);
    const command = listPaneTopology({ windowId });
    this.query(
      conn,
      command,
      (reply) => {
        const latest = conn.refreshing.get(windowId) === sent;
        if (latest) conn.refreshing.delete(windowId);
        const at = this.stream ? conn.epoch.markPresence() : sent;
        this.settleWindowRefresh(conn, windowId, at, command, reply, latest);
      },
      sent,
    );
  }

  private settleWindowRefresh(
    conn: LiveConnection,
    windowId: number,
    at: number,
    command: TmuxCommand,
    reply: Outcome<CommandResponse>,
    latest: boolean,
  ): void {
    if (!conn.epoch.isWindowCurrent(windowId, at)) return;
    let rows: PaneListEntry[];
    try {
      rows = this.readListing(
        command,
        reply,
        (row) => row.windowId === windowId,
      );
    } catch (cause) {
      if (!latest && !this.stream) return;
      // The reason we needed a refresh is still unresolved. A refusal
      // cannot invalidate the members or links we still know.
      const affected = [...this.trackedPanes(conn)].filter(
        (id) =>
          conn.topology.windowOf(id) === windowId &&
          conn.topology.routing(id) === undefined,
      );
      this.reportPresenceError(conn, affected, cause);
      if (!this.hasPendingBootstrap(conn)) this.bootstrap();
      this.reportError(
        Object.assign(topologyError(`refresh of @${windowId}`, cause), {
          kind: "window-refresh" as const,
          windowId,
        }),
      );
      return;
    }
    const updated = conn.topology.updateWindow(windowId, rows, at);
    if (!this.stream && this.hasListingBefore(conn, at))
      conn.epoch.recordWindow(windowId, at);
    const contradicted = this.protectLayouts(conn, at, updated, windowId);
    this.confirmRows(conn, rows, at);
    this.pruneHeld(conn);
    this.reconcileInterest();
    if (this.connection === conn) this.requery(contradicted);
  }

  // A full listing, this pane's lookup or its known window can place it.
  // Unrelated window requests may still be unanswered when we need this pane.
  private locate(paneId: number): void {
    const conn = this.queryConnection();
    if (
      conn === null ||
      this.hasPendingPlacement(conn, paneId) ||
      conn.located.has(paneId)
    )
      return;
    this.ask(paneId);
  }

  private ask(paneId: number): void {
    const conn = this.queryConnection();
    if (conn === null) return;
    const pending = conn.locating.get(paneId);
    if (
      pending !== undefined &&
      !conn.topology.hasNewerEvidence(paneId, pending)
    )
      return;
    const sent = conn.epoch.markPresence();
    const since = conn.outputRevision;
    conn.located.add(paneId);
    conn.locating.set(paneId, sent);
    const command = listPaneTopology({ paneId });
    this.query(
      conn,
      command,
      (reply) => {
        const latest = conn.locating.get(paneId) === sent;
        if (latest) conn.locating.delete(paneId);
        if (!latest && !this.stream) return;
        const at = this.stream ? conn.epoch.markPresence() : sent;
        this.settleLocate(conn, paneId, at, since, command, reply);
      },
      sent,
    );
  }

  private settleLocate(
    conn: LiveConnection,
    paneId: number,
    at: number,
    since: number,
    command: TmuxCommand,
    reply: Outcome<CommandResponse>,
  ): void {
    if (!conn.epoch.isListingCurrent(at)) return;
    let rows: PaneListEntry[];
    try {
      rows = this.readListing(command, reply, (row) => row.paneId === paneId);
    } catch (cause) {
      if (conn.topology.hasNewerEvidence(paneId, at)) return;
      this.reportPresenceError(conn, [paneId], cause);
      if (!this.hasPendingBootstrap(conn)) this.bootstrap();
      this.reportError(
        Object.assign(topologyError(`locate of %${paneId}`, cause), {
          kind: "pane-lookup" as const,
          paneId,
        }),
      );
      return;
    }
    const row = rows[0];
    if (!row) {
      if (!this.stream && this.receivedNewerOutput(conn, paneId, since)) {
        if (!conn.topology.hasNewerEvidence(paneId, at))
          conn.pendingPresence.set(paneId, at);
      } else {
        this.retirePane(conn, paneId, at, since);
      }
      return;
    }
    if (!conn.epoch.isWindowCurrent(row.windowId, at)) return;
    const leftWindows = conn.topology.updatePane(rows, at);
    const contradicted = this.protectLayouts(
      conn,
      at,
      { leftWindows, lostPanes: new Set() },
      row.windowId,
    );
    this.confirmRows(conn, rows, at);
    this.pruneHeld(conn);
    this.reconcileInterest();
    if (this.connection === conn) this.requery(contradicted);
  }
}

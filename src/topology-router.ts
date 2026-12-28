import type { LineRequests } from "./command-line.js";
import type { ConnectionState } from "./connection-state.js";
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

import type {
  CommandResponse,
  PaneAction,
  TmuxMessage,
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
  PaneInterestTracker,
  TopologyEpochTracker,
  type Contradiction,
  parsePaneListLine,
  parseListReply,
  serverScope,
  type AttachOptions,
  type BytesSink,
  type ChunkPayload,
  type PaneListEntry,
} from "./pane-output.js";
import { resetBeforeFlush } from "./sinks/decoder.js";
import { IdlePaneSuppressor } from "./idle-pane-suppressor.js";
import type { DeliveryQueue, Outcome } from "./delivery-queue.js";
import { TmuxCommandError, TmuxReplyFormatError } from "./errors.js";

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
interface HeldEvent extends Omit<ChunkPayload, "data"> {
  attachedBy: number;
  // [LAW:types-are-the-program] A gap has no data, distinct from a
  // zero-length write. Pauses can coalesce, but switches are distinct.
  readonly switched?: boolean;
  readonly data: Uint8Array | null;
  readonly notified?: ReadonlySet<BytesSink>;
}
interface Hold {
  events: HeldEvent[];
  // [LAW:one-source-of-truth] Index the final retained event per pane for
  // coalescing breaks without scanning the replay queue on each refusal.
  readonly last: Map<number, HeldEvent>;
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
  readonly flow: OutputFlow;
  readonly run: RunCommand;
  readonly located: Set<number>;
  readonly hold: Hold;
  readonly inFlight: Set<symbol>;
  bootstrap: symbol;
}
type Connection =
  | { readonly phase: "none" }
  | LiveConnection
  | {
      readonly phase: "lost";
      readonly attachedBy: number;
    };

const NO_CONNECTION: Connection = { phase: "none" };

// [LAW:one-source-of-truth] A pause, pane Off and the client flag
// overlap. Undoing one must never grant coverage through another.
class OutputFlow {
  // [LAW:no-ambient-temporal-coupling] Interest can change again before
  // tmux reports an idle pause. Sending continue does not acknowledge it.
  readonly pauses = new Map<number, "requested" | "paused">();
  private readonly off = new Set<number>();
  private noOutput = false;

  change({ type, paneId }: OutputChange) {
    const disabled = type === "output-disabled";
    if (paneId === undefined) this.noOutput = disabled;
    else if (disabled) this.off.add(paneId);
    else this.off.delete(paneId);
  }
  block(id: number): OutputBlock {
    if (this.pauses.get(id) === "paused") return "continue";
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

  // Only IDs known before requesting a full listing can be retired by it.
  retireMissing() {
    const ids = new Set([...this.pauses.keys(), ...this.off]);
    return (listing: PaneTopologyManager) => {
      for (const id of ids) {
        if (listing.get(id)) continue;
        this.retire(id);
      }
    };
  }
}

/**
 * Reporting seam for a failed topology bootstrap.
 *
 * [LAW:effects-at-boundaries] The router is a pure substrate with no emitter; it
 *   cannot perform the notification itself. It DESCRIBES the failure by calling
 *   this seam, and the transport adapter (which owns an emitter) PERFORMS the
 *   emission — wiring it to a `topology-error` event.
 * [LAW:no-silent-failure] This is a required construction dependency, not an
 *   optional callback: a TopologyRouter that silently drops bootstrap failures
 *   is not constructible.
 */
// Cap on output held for unplaced panes (see TopologyRouter.hold).
export const HELD_BYTES_LIMIT = 4 * 1024 * 1024;

export type ReportTopologyError = (error: Error) => void;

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

// tmux's %error answer to `list-panes -t @W` / `-t %P` for a window or pane
// that no longer exists. (`display-message -p -t %P` cannot say this: for a
// gone pane it prints an empty line and succeeds.)
function isTargetGone(err: unknown, target: "window" | "pane"): boolean {
  return (
    err instanceof TmuxCommandError &&
    err.message.startsWith(`can't find ${target}`)
  );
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
  private readonly sinks = new SinkRegistry();
  // [LAW:one-source-of-truth] PaneTopologyManager is the sole topology table.
  private readonly topology = new PaneTopologyManager();
  // [LAW:single-enforcer] TopologyEpochTracker is the ONE race-protection mechanism.
  //   No second staleness guard co-exists with it.
  private readonly epoch = new TopologyEpochTracker();

  // The runner the transport adapter injected on connection-ready. Topology
  // queries use it only while `live`: a query's answer must come from the
  // connection it was asked on. Pane actions use it while `lost` too, because
  // an adapter may keep it through a reconnect backoff so queued actions reach
  // the next connection.
  // [LAW:no-ambient-temporal-coupling] none → live → (lost →) none.
  //   onTransportReady, onTransportLost and onTransportClose own the moves.
  private connection: Connection = NO_CONNECTION;

  // Idle-pane suppression. Both null when the feature is off (the default), in
  // which case every `this.interest?.recompute()` is a genuine no-op and the
  // router issues no pane-action traffic. [LAW:no-mode-explosion]
  // [LAW:dataflow-not-control-flow] Presence of `interest` IS the enablement;
  //   no call site branches on a boolean flag.
  private readonly suppressor: IdlePaneSuppressor | null;
  private readonly interest: PaneInterestTracker | null;

  // [LAW:effects-at-boundaries] The one seam from a failed bootstrap effect to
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
    if (options?.idlePaneSuppression === true) {
      // [LAW:effects-at-boundaries] The suppressor's only path to tmux is this
      //   sender, which drops actions when there is no connection.
      this.suppressor = new IdlePaneSuppressor((paneId, action) =>
        this.sendPaneAction(paneId, action),
      );
      this.interest = new PaneInterestTracker(
        this.sinks,
        this.topology,
        this.suppressor,
      );
    } else {
      this.suppressor = null;
      this.interest = null;
    }
  }

  // [LAW:dataflow-not-control-flow] One predicate answers "does anything need
  //   the topology table populated" — topology-scoped sinks, or idle suppression
  //   (which must know every pane to pause the idle ones).
  private needsTopology(): boolean {
    return this.sinks.hasTopologyDependentSinks() || this.interest !== null;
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

  // [LAW:effects-at-boundaries] The single seam from suppression policy to tmux.
  //   Drops the action when no connection can carry it — a detached control-mode
  //   client's pauses are moot, so teardown-time continues simply do not fire.
  private sendPaneAction(paneId: number, action: PaneAction): void {
    if (this.connection.phase !== "live" || !this.canWrite()) return;
    const conn = this.connection;
    if (action === "pause" && !conn.flow.pauses.has(paneId))
      conn.flow.pauses.set(paneId, "requested");
    void this.delivery.settle(
      () => conn.run(refreshClientPaneAction(paneId, action)),
      (reply) => {
        if (
          action === "pause" &&
          !reply.ok &&
          conn.flow.pauses.get(paneId) === "requested"
        )
          conn.flow.pauses.delete(paneId);
        // [LAW:no-silent-failure] A viewer waiting for a real continue
        // cannot recover from a refusal on a still-live connection.
        if (
          this.connection !== conn ||
          !this.canWrite() ||
          reply.ok ||
          action !== "continue" ||
          conn.flow.pauses.get(paneId) !== "paused" ||
          isTargetGone(reply.error, "pane")
        )
          return;
        this.reportError(
          Object.assign(topologyError("continue of %" + paneId, reply.error), {
            paneId,
          }),
        );
      },
    );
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
   * Idempotent for the same readiness state — re-calling with the same
   * runner triggers a fresh bootstrap. A replacement runner starts a new
   * stream. Queued sends in `beforeBootstrap` run after that boundary.
   */
  onTransportReady(runCommand: RunCommand, beforeBootstrap?: () => void): void {
    this.delivery.step(() => this.ready(runCommand, beforeBootstrap));
  }

  private ready(runCommand: RunCommand, beforeBootstrap?: () => void): void {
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
      this.connection = {
        phase: "live",
        flow: new OutputFlow(),
        run: runCommand,
        located: new Set(),
        hold: {
          events: [],
          last: new Map(),
          clientGaps: [],
          bytes: 0,
          refusedBytes: 0,
        },
        inFlight: new Set(),
        bootstrap: Symbol(),
      };
    }
    // [LAW:single-enforcer] A new runner is a connection change even when
    //   no loss announced the old one (an adapter may re-announce ready):
    //   the epoch makes the old runner's answers stale.
    this.epoch.supersedeAll();
    // Queued commands may synchronously deliver bytes. They follow the
    // stream boundary and precede the topology query they can affect.
    if (beforeBootstrap) {
      const { inFlight } = this.connection;
      const replay = Symbol();
      inFlight.add(replay);
      try {
        beforeBootstrap();
      } finally {
        inFlight.delete(replay);
      }
    }
    // [LAW:no-ambient-temporal-coupling] No interest "replay" is needed here.
    //   Before a runner exists, sendPaneAction drops every action — but the
    //   only panes the tracker can mark interesting pre-ready are pane-scope
    //   ones (topology is empty until bootstrap), so the dropped action is a
    //   Continue, and a control-mode client's panes default to RUNNING. A
    //   dropped pre-ready Continue therefore targets an already-running pane: a
    //   no-op, not lost state. Nothing is ever paused pre-ready, because pausing
    //   requires a delivered Pause, which cannot happen without a runner.
    //   The bootstrap below recomputes the full universe and pauses the
    //   genuinely-idle panes with the runner set.
    this.bootstrap();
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
    if (this.connection.phase !== "live" || this.connection.run !== run) return;
    this.abandon(this.connection.hold);
    this.connection = {
      phase: "lost",
      attachedBy: this.sinks.attachSeq(),
    };
    // [LAW:single-enforcer] The epoch is the one staleness authority: losing
    //   the connection supersedes every query in flight on it.
    this.epoch.supersedeAll();
    // The rows describe a server this client can no longer see; the next
    // connection's bootstrap holds output until it seeds, so none misroutes.
    this.clearTopology();
  };

  // [LAW:single-enforcer] Pause state belongs to the server that applied
  // it. A replacement server starts with every pane running.
  private clearTopology(): void {
    this.topology.seed([]);
    this.suppressor?.dispose();
    this.interest?.recompute();
  }

  /**
   * Called by the transport adapter when the connection closes.
   *
   * Calls `end()` exactly once on every still-attached sink and clears all
   * buckets; a write still queued for one of them is dropped. After this call
   * no command is issued and every query in flight is stale.
   */
  onTransportClose(): void {
    this.delivery.step(this.close);
  }

  private readonly close = (): void => {
    if (this.connection.phase === "live") this.abandon(this.connection.hold);
    this.connection = NO_CONNECTION;
    this.epoch.supersedeAll();
    // [LAW:no-ambient-temporal-coupling] There is no connection now, so the
    //   suppressor's continue actions drop at the sender — this clears local
    //   paused-pane state without writing to a dead transport.
    this.clearTopology();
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
            this.connection.flow.pauses.get(scope.paneId) === "requested",
        );
      const posted = this.posting(sink);
      const dispose = this.sinks.attach(posted, scope);
      // [LAW:dataflow-not-control-flow] Bootstrap trigger is driven by the data
      //   of the scope value and the connection's phase — not by a flag.
      if (
        (scope.kind === "session" || scope.kind === "window") &&
        this.connection.phase === "live" &&
        (!this.stream ||
          !this.connection.inFlight.has(this.connection.bootstrap))
      ) {
        this.bootstrap();
      }
      // Attaching changed this scope's admit count. Recompute against current
      // topology (covers server/pane scope immediately); a session/window
      // attach that triggered a bootstrap recomputes again when seed() lands.
      this.interest?.recompute();
      return () =>
        this.delivery.step(() => {
          posted.cancel();
          dispose();
          this.interest?.recompute();
        });
    });
  }

  // [LAW:no-ambient-temporal-coupling] A prior recipient that ends while
  // replay is pending still needs the interruption before its final flush.
  // Only those attachments and panes with a held break occupy space here.
  private readonly deferred = new WeakMap<BytesSink, Set<number>>();

  // The sink the registry holds for a consumer's: its writes and its end are
  // posted, so they reach the consumer after the step that routed them. The
  // deliverers are bound once here, not per chunk.
  // [LAW:dataflow-not-control-flow] Ending swaps the sink the queued writes
  //   go to, so none reaches the consumer once its disposer or the
  //   connection's close has run; its end follows, exactly once.
  private posting(sink: BytesSink) {
    let writeTo = (chunk: ChunkPayload): void => sink.write(chunk);
    let reset = (paneId?: number): void => sink.gap?.(paneId);
    const write = (chunk: ChunkPayload): void => writeTo(chunk);
    const gap = (paneId?: number): void => reset(paneId);
    const end = (): void => sink.end();
    const posted: BytesSink & { cancel(): void } = {
      write: (chunk) => this.delivery.post(write, chunk),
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
        reset = resetBeforeFlush(sink) ?? (() => undefined);
      },
      end: () => {
        writeTo = () => undefined;
        const pending = this.deferred.get(posted);
        if (pending) {
          this.deferred.delete(posted);
          for (const id of pending) this.delivery.post(gap, id);
        }
        this.delivery.post(end, undefined);
      },
    };
    return posted;
  }

  private reportError(error: Error): void {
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

  // Bound once, as is every per-message transition: a step allocates no closure.
  private readonly route = (payload: ChunkPayload): void => {
    if (this.connection.phase === "live")
      this.connection.flow.writing(payload.paneId);
    // [LAW:no-ambient-temporal-coupling] A listing can resume an idle
    // pane synchronously before its pending bytes have replayed. A reader
    // with pending output stays in replay order until the queue drains.
    const pending =
      this.connection.phase === "live" &&
      this.connection.hold.last.has(payload.paneId);
    const meta = pending ? undefined : this.topology.get(payload.paneId);
    this.sinks.dispatch(payload, meta);
    // A pane topology does not know yet matched no window/session scope. Hold
    // the chunk for replay instead of losing it: output provoked from another
    // tmux client is not ordered with our command stream, so it can land
    // before the attach-triggered bootstrap does, and a new pane's can land
    // before its %window-add or %layout-change refresh is asked.
    if (meta !== undefined) return;
    const conn = this.connection;
    if (conn.phase !== "live" || !this.needsTopology()) return;
    if (!this.canWrite() && !conn.inFlight.size) {
      this.sinks.scopedGap(payload.paneId);
      return;
    }
    // [LAW:no-ambient-temporal-coupling] Asking can synchronously deliver
    // more output, a pause, or a refusal. Commit the triggering bytes first.
    if (payload.data.byteLength && this.sinks.hasTopologyDependentSinks()) {
      if (conn.inFlight.size || !conn.located.has(payload.paneId))
        this.hold(conn.hold, payload);
      else this.sinks.scopedGap(payload.paneId);
    }
    this.locate(payload.paneId);
  };

  // [LAW:no-silent-failure] A query can stall (tmux's command queue is serial:
  //   one `run-shell 'sleep 30'` delays every reply behind it), so the hold is
  //   capped. Past the cap the newest chunks are refused, keeping the earliest
  //   output this hold exists for, and the refusal is reported, not hidden.
  private hold(hold: Hold, payload: ChunkPayload): void {
    const size = payload.data.byteLength;
    if (hold.bytes + size > HELD_BYTES_LIMIT) {
      hold.refusedBytes += size;
      this.interruptScoped(payload.paneId);
      return;
    }
    hold.bytes += size;
    // ChunkPayload data is valid only until its step's drain has run; a held
    // chunk outlives the step, so it is copied.
    const held = {
      ...payload,
      data: new Uint8Array(payload.data),
      attachedBy: this.sinks.attachSeq(),
    };
    hold.events.push(held);
    hold.last.set(payload.paneId, held);
  }

  // [LAW:no-ambient-temporal-coupling] Order a gap after the held
  // prefix, even when placement is still pending at the first pause.
  private interruptScoped(paneId: number, switched = false): void {
    const conn = this.connection;
    const by = this.sinks.attachSeq();
    const meta = this.topology.get(paneId);
    if (conn.phase !== "live") return this.sinks.scopedGap(paneId, by, meta);
    const { hold } = conn;
    const last = hold.last.get(paneId);
    if (
      !last &&
      (meta || !conn.inFlight.size || !this.sinks.hasTopologyDependentSinks())
    )
      return this.sinks.scopedGap(paneId, by, meta);
    if (last?.data === null && !last.switched && !switched) {
      // A reader joining between two pauses must hear the later one.
      last.attachedBy = by;
      return;
    }
    // Previous recipients need the break immediately if no bytes precede
    // it in the hold. A pending listing can reveal additional recipients.
    const notified = last
      ? undefined
      : new Set(this.sinks.scopedReaders(paneId, by));
    if (notified?.size) this.sinks.scopedGap(paneId, by);
    const gap = { paneId, data: null, attachedBy: by, notified, switched };
    hold.events.push(gap);
    hold.last.set(paneId, gap);
    for (const reader of this.sinks.scopedReaders(paneId, by)) {
      const pending = this.deferred.get(reader) ?? new Set<number>();
      pending.add(paneId);
      this.deferred.set(reader, pending);
    }
  }

  // Replay every held chunk whose pane topology now knows, in arrival order,
  // to the window/session attachments that existed when it arrived. Chunks
  // still unplaced wait while a query remains outstanding; once none does,
  // their pane is located, and once that has answered too, nothing can place
  // them and they are dropped (pane/server sinks already got them live). Runs
  // synchronously at the end of every query, so per-pane order holds against
  // any chunk dispatched after it.
  // [LAW:dataflow-not-control-flow] Called unconditionally on every settle;
  //   an empty hold makes it a no-op.
  private releaseHeld(conn: LiveConnection): void {
    const { hold } = conn;
    // [LAW:no-ambient-temporal-coupling] The first listing can reveal
    // panes with no prior bytes. Their client-wide break precedes any
    // bytes held since. Known panes already have their own ordered break.
    for (const { by, covered } of hold.clientGaps) {
      for (const id of this.topology.paneIds()) {
        if (covered.has(id)) continue;
        this.sinks.scopedGap(id, by, this.topology.get(id));
        covered.add(id);
      }
    }
    if (!conn.inFlight.size) hold.clientGaps.length = 0;
    if (hold.refusedBytes > 0) {
      this.reportError(
        new Error(
          `topology hold overflow: ${hold.refusedBytes} bytes of early output ` +
            `for unplaced panes were not delivered to session/window sinks`,
        ),
      );
      hold.refusedBytes = 0;
    }
    const unplaced: HeldEvent[] = [];
    for (const event of hold.events) {
      const { paneId, data, attachedBy, age } = event;
      const meta = this.topology.get(paneId);
      if (meta === undefined) {
        unplaced.push(event);
        continue;
      }
      hold.last.delete(paneId);
      if (data === null)
        this.sinks.scopedGap(paneId, attachedBy, meta, event.notified);
      else
        this.sinks.dispatch({ paneId, data, age }, meta, {
          kind: "replay",
          attachedBy,
        });
    }
    // [LAW:no-ambient-temporal-coupling] Publish retained events before a
    // synchronous locate can append to them or settle another query.
    hold.events = unplaced;
    hold.bytes = unplaced.reduce((n, h) => n + (h.data?.byteLength ?? 0), 0);
    // [LAW:dataflow-not-control-flow] Give each remaining pane its lookup before abandoning the hold.
    for (const paneId of hold.last.keys()) {
      if (this.connection !== conn || conn.inFlight.size) return;
      this.locate(paneId);
    }
    if (this.connection === conn && !conn.inFlight.size) this.abandon(hold);
  }

  // [LAW:single-enforcer] Exhausted lookups and a retiring transport
  // both abandon unplaced bytes. Leave every continuous pane alone.
  private abandon(hold: Hold): void {
    for (const { paneId, attachedBy } of hold.last.values())
      this.sinks.scopedGap(paneId, attachedBy);
    hold.last.clear();
    hold.events.length = 0;
    hold.bytes = 0;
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
    this.sinks.directGap(undefined);
    const panes = new Set(this.sinks.scopedPaneIds());
    if (this.sinks.hasTopologyDependentSinks())
      for (const id of this.topology.paneIds()) panes.add(id);
    if (this.connection.phase === "live")
      for (const id of this.connection.hold.last.keys()) panes.add(id);
    for (const id of panes)
      this.interruptScoped(id, cause === "session-changed");
    if (
      this.connection.phase === "live" &&
      this.connection.inFlight.size &&
      this.sinks.hasTopologyDependentSinks()
    )
      this.connection.hold.clientGaps.push({
        by: this.sinks.attachSeq(),
        covered: panes,
      });
  }

  private readonly routeNotification = (
    msg: TmuxMessage | OutputChange,
  ): void => {
    switch (msg.type) {
      case "continue":
        if (this.connection.phase === "live")
          this.connection.flow.pauses.delete(msg.paneId);
        break;
      case "output-enabled":
        if (this.connection.phase === "live") this.connection.flow.change(msg);
        break;
      case "pause":
      case "output-disabled":
        if (this.connection.phase === "live") {
          if (msg.type === "pause")
            this.connection.flow.pauses.set(msg.paneId, "paused");
          else this.connection.flow.change(msg);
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
        // are unplaced and any query sent before the change is discarded; the
        // refresh re-places them, or fails because the window no longer
        // exists and leaves it removed.
        this.topology.removeWindow(msg.windowId);
        this.epoch.invalidateWindow(msg.windowId);
        this.interest?.recompute();
        this.refreshWindow(msg.windowId);
        break;
      case "layout-change":
        // A moved pane keeps its old entry, and tmux sends %output for it
        // before list-panes answers. join-pane/move-pane show up as a pane
        // the layout lists but the table places elsewhere; break-pane only as
        // the source layout omitting the pane, then %window-add. Either way
        // the pane is unplaced now and its output held until a refresh places
        // it. The layout cannot place anything: tmux 3.8 omits floating
        // panes, and it carries no session, so list-panes decides membership.
        // A layout that did not parse lists nothing, so it contradicts nothing.
        if (this.needsTopology()) {
          if (msg.layout.kind === "parsed") {
            const panes = msg.layout.panes.map((p) => p.paneId);
            this.epoch.recordLayout(msg.windowId, panes);
            this.requery(
              this.topology.unplaceContradicted(msg.windowId, panes),
              msg.windowId,
            );
          } else {
            this.epoch.forgetLayout(msg.windowId);
            this.refreshWindow(msg.windowId);
          }
        }
        break;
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
        this.bootstrap();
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
    query = Symbol(),
  ): void {
    conn.inFlight.add(query);
    const complete = (reply: Outcome<CommandResponse>) => {
      try {
        if (reply.ok || this.canWrite()) settle(reply);
      } finally {
        if (conn.inFlight.delete(query) && this.connection === conn)
          this.releaseHeld(conn);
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

  // [LAW:single-enforcer] One bootstrap implementation. No transport adapter
  //   re-implements it.
  private bootstrap(): void {
    const conn = this.queryConnection();
    if (conn === null) return;
    // [LAW:single-enforcer] A full listing supersedes every earlier
    // query. None can place held output or delay a new locate now.
    const gen = this.epoch.startBootstrap();
    const retireMissing = conn.flow.retireMissing();
    conn.inFlight.clear();
    conn.bootstrap = Symbol();
    const command = listPaneTopology();
    // [LAW:no-ambient-temporal-coupling] The reply is an entry point: it
    //   settles as one step, so no sink or listener runs mid-settle.
    this.query(
      conn,
      command,
      (reply) => this.settleBootstrap(gen, command, reply, retireMissing),
      conn.bootstrap,
    );
  }

  private settleBootstrap(
    gen: number,
    command: string,
    reply: Outcome<CommandResponse>,
    retireMissing: (listing: PaneTopologyManager) => void,
  ): void {
    try {
      // A failed reply takes the same path as a reply that does not parse.
      if (!reply.ok) throw reply.error;
      const r = reply.value;
      if (!this.epoch.isBootstrapCurrent(gen)) {
        // A window-close mid-flight makes this result stale without starting a
        // replacement. Still the latest bootstrap means nothing newer will
        // seed, so re-query: otherwise the topology stays empty and every held
        // chunk is dropped. The re-run counts itself in flight before this
        // finally releases, so held chunks wait for it.
        if (this.epoch.isLatestBootstrap(gen)) this.bootstrap();
        return;
      }
      this.topology.seed(parseListReply(command, r.output, parsePaneListLine));
      retireMissing(this.topology);
      // [LAW:single-enforcer] A bootstrap sent before a move lists the moved
      //   pane in its old window; the epoch tracker hands back the layouts
      //   seen since it started, and their windows' refreshes already follow
      //   the move, so only what the layouts contradict is asked again.
      const left = new Set<number>();
      const lost = new Set<number>();
      for (const [windowId, panes] of this.epoch.takeLayouts()) {
        const c = this.topology.unplaceContradicted(windowId, panes);
        for (const id of c.leftWindows) left.add(id);
        for (const id of c.lostPanes) lost.add(id);
      }
      this.requery({ leftWindows: left, lostPanes: lost });
      this.interest?.recompute();
    } catch (err) {
      // [LAW:single-enforcer] Respect the ONE staleness authority on the failure
      //   path too: if a newer bootstrap has since started, or the connection
      //   it ran on was lost, the next bootstrap owns the outcome (it will seed
      //   a healthy topology or report its own failure), so this superseded
      //   rejection stays silent — `connection-state` already represents a
      //   drop, and reporting it would be a false alarm on an already-repaired
      //   connection. A failure that is still the latest
      //   bootstrap — including one whose gen was bumped only by a window-close —
      //   IS the authoritative topology state and must surface.
      if (!this.epoch.isLatestBootstrap(gen)) return;
      // [LAW:no-silent-failure] The bootstrap effect failed. An empty topology
      //   is NOT a handled fallback here: with no topology, dispatch matches only
      //   pane- and server-scoped sinks (meta === undefined), so every
      //   session/window-scoped consumer would silently receive zero bytes,
      //   indistinguishable from a genuinely empty tmux. Lift the failure to the
      //   seam so the consumer can tell the two apart. [LAW:effects-at-boundaries]
      //   Non-terminal: the event-driven bootstrap triggers (session-changed,
      //   window events, a new topology-scoped attach) re-attempt this, so a
      //   later success recovers a starved sink — no ambient retry timer needed.
      //   [LAW:no-ambient-temporal-coupling]
      this.reportError(topologyError("bootstrap", err));
    }
  }

  // The queries that re-place what the table was told it got wrong. A new
  // refresh supersedes any sent before the move. A lost pane is asked about at
  // once, whatever else is in flight: a listing in flight may name the window
  // it went to, but none is known to, and a redundant ask costs one reply.
  private requery(c: Contradiction, ...windows: number[]): void {
    for (const id of new Set([...c.leftWindows, ...windows])) {
      this.refreshWindow(id);
    }
    for (const paneId of c.lostPanes) this.ask(paneId);
  }

  // [LAW:single-enforcer] The one place a window's listing is applied, from a
  //   refresh or a locate, once the epoch has judged it current.
  private applyListing(
    windowId: number,
    rows: readonly Omit<PaneListEntry, "windowId">[],
  ): void {
    this.requery(this.topology.updateWindow(windowId, rows));
    this.interest?.recompute();
  }

  private refreshWindow(windowId: number): void {
    const conn = this.queryConnection();
    if (conn === null) return;
    const gen = this.epoch.startWindowRefresh(windowId);
    const command = listPaneTopology({ windowId });
    this.query(conn, command, (reply) =>
      this.settleWindowRefresh(windowId, gen, command, reply),
    );
  }

  private settleWindowRefresh(
    windowId: number,
    gen: number,
    command: string,
    reply: Outcome<CommandResponse>,
  ): void {
    try {
      if (!reply.ok) throw reply.error;
      const r = reply.value;
      if (!this.epoch.isListingCurrent(windowId, gen)) return;
      this.applyListing(
        windowId,
        parseListReply(command, r.output, parsePaneListLine),
      );
    } catch (err) {
      // [LAW:single-enforcer] Same staleness authority as the success path: a
      //   newer refresh (a window-close's among them) or the connection's
      //   loss owns this window now.
      if (!this.epoch.isListingCurrent(windowId, gen)) return;
      // A refresh is sent because the window's rows are suspect, so they go
      // whatever the failure; their panes are held, not misrouted.
      this.topology.removeWindow(windowId);
      this.interest?.recompute();
      // A window that no longer exists is the answer a close's refresh
      // expects; any other failure may have left a live window's panes
      // unplaced, so re-place them with the server-wide query and report it.
      if (!isTargetGone(err, "window")) {
        this.bootstrap();
        this.reportError(topologyError(`refresh of @${windowId}`, err));
      }
    }
  }

  // Locate a pane that printed before topology knew it, once per pane per
  // connection. Asking once bounds a failing ask to one report per pane, not
  // one per chunk it prints.
  // [LAW:single-enforcer] The output path's gate on ask(): asked only once
  //   nothing else is outstanding, since any query in flight may place the
  //   pane itself (the bootstrap, or the refresh its %window-add or
  //   %layout-change started), and a pane placed that way costs no query of
  //   its own. Arrival and every release both ask here. A pane a layout or
  //   listing lost is asked about by requery() without this gate: no query in
  //   flight is known to place it, and it can be lost again after it was
  //   asked about.
  private locate(paneId: number): void {
    const conn = this.queryConnection();
    if (conn === null || conn.inFlight.size > 0 || conn.located.has(paneId))
      return;
    conn.located.add(paneId);
    this.ask(paneId);
  }

  // Ask tmux for the window a pane is in. tmux never reuses a pane id, so the
  // answer is final whenever it comes: a listing of the pane's window, or
  // "can't find pane" — gone, along with any output it could still print.
  private ask(paneId: number): void {
    const conn = this.queryConnection();
    if (conn === null) return;
    const gen = this.epoch.startLocate();
    const command = listPaneTopology({ paneId });
    this.query(conn, command, (reply) =>
      this.settleLocate(paneId, gen, command, reply),
    );
  }

  private settleLocate(
    paneId: number,
    gen: number,
    command: string,
    reply: Outcome<CommandResponse>,
  ): void {
    try {
      // [LAW:single-enforcer] The epoch's rule, success and failure alike: a
      //   newer bootstrap owns this pane's placement, and an answer from a
      //   connection no longer current says nothing about this one.
      if (!this.epoch.isLocateCurrent(gen)) return;
      if (!reply.ok) throw reply.error;
      const { output } = reply.value;
      const rows = parseListReply(command, output, parsePaneListLine);
      const row = rows.find((e) => e.paneId === paneId);
      // The listing of a pane's window that omits the pane is not an answer.
      if (row === undefined) throw new TmuxReplyFormatError(command, output);
      // -t checks the target. -a supplies all links, including unrelated windows. A
      // refresh or window event sent after it owns the window instead.
      if (!this.epoch.isListingCurrent(row.windowId, gen)) return;
      this.applyListing(
        row.windowId,
        rows.filter((r) => r.windowId === row.windowId),
      );
    } catch (err) {
      // A gone pane is the answer that ends its hold. Any other failure may
      // leave a live pane unplaced, so — as a failed window refresh does —
      // re-place it with the server-wide query, and report it.
      if (isTargetGone(err, "pane")) {
        if (this.connection.phase === "live")
          this.connection.flow.retire(paneId);
      } else {
        this.bootstrap();
        this.reportError(topologyError(`locate of %${paneId}`, err));
      }
    }
  }
}

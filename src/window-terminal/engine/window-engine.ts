// src/window-terminal/engine/window-engine.ts
//
// `WindowEngine` — one tmux window followed over one connection: it puts the
// window's facts together on arrival, keeps them current from tmux's
// notifications, runs one `PaneStream` per pane with a surface for each, and
// publishes the terminal's state. DOM-free; the renderer is a port.
//
// [LAW:effects-at-boundaries] Every tmux effect of the window lives here; the
//   facts, the view and the phase come from the pure `window-model.ts`.
// [LAW:single-enforcer] The connection's state is the one signal for "the
//   facts may be behind": leaving `ready` marks them unsynced, reaching `ready`
//   while unsynced bootstraps. The engine does not listen to `reconnected`;
//   each `PaneStream` does, for its own picture.
// [LAW:no-silent-failure] A tmux command that fails while tmux is reachable
//   reaches `onError`; a lost connection is the `stale` phase, never an error.

import type { TmuxEventMap } from "../../emitter.js";
import {
  TmuxReplyFormatError,
  isConnectionGone,
  isLiveSendRefusal,
  successfulResult,
} from "../../errors.js";
import { listPanes } from "../../commands/index.js";
import { DeliveryQueue } from "../../delivery-queue.js";
import { latin1ToText } from "../../protocol/byte-codec.js";
import { cleanup } from "../cleanup.js";
import {
  paneIdOf,
  paneNumber,
  windowNumber,
  type PaneId,
  type WindowId,
} from "../ids.js";
import {
  ALL_WINDOWS_COMMAND,
  ATTACHED_WINDOWS_COMMAND,
  FLAGS_FORMAT,
  PANE_META_FORMAT,
  parseFlags,
  parseMembership,
  parsePaneMeta,
  parseSnapshot,
  snapshotCommand,
} from "./bootstrap.js";
import { PaneStream, type TerminalConnection } from "./pane-stream.js";
import { terminalInput } from "./terminal-input.js";
import { rethrowUnlessUnsubscribed } from "./teardown.js";
import type { TerminalSink } from "./terminal-sink.js";
import {
  deliver,
  invoke,
  Listeners,
  reportToHost,
  type Listener,
} from "../../deliver.js";
import { uniqueToken } from "../../token.js";
import {
  deriveView,
  factsFromSnapshot,
  paneDiff,
  resizedPanes,
  phaseFor,
  reduceWindow,
  type FocusPolicy,
  type Sync,
  type WindowEvent,
  type WindowFacts,
  type WindowTerminalError,
  type WindowTerminalState,
  type WindowView,
} from "./window-model.js";

/**
 * What the renderer gives a pane: where its picture goes, why it failed to
 * open (empty when it opened; the engine reports each), and its teardown.
 */
export interface PaneSurface {
  readonly sink: TerminalSink;
  readonly failures: readonly unknown[];
  dispose(): void;
}

/** What the engine tells the host's `onError`, before the window is named. */
type Report = Omit<WindowTerminalError, "windowId">;

/**
 * The renderer, as the engine sees it. `keys` sends the input bytes produced
 * in the pane's surface (typing, pastes, mouse reports) to that pane, and to
 * no other.
 */
export interface PaneSurfaces {
  create(pane: PaneId, keys: (bytes: Uint8Array) => void): PaneSurface;
}

export interface WindowEngineOptions {
  readonly connection: TerminalConnection;
  readonly windowId: WindowId;
  /** Scrollback lines captured per pane on arrival. */
  readonly history: number;
  readonly surfaces: PaneSurfaces;
  readonly now: () => number;
  readonly deliveries?: DeliveryQueue;
}

interface PaneSlot {
  readonly stream: PaneStream;
  readonly surface: PaneSurface;
  readonly offState: () => void;
}

interface Publication {
  readonly state: WindowTerminalState;
  readonly reports: readonly Report[];
  readonly moveFocus?: (pane: PaneId) => void;
  readonly resize?: ReadonlySet<PaneId>;
}

export class WindowEngine {
  private readonly connection: TerminalConnection;
  private readonly windowId: WindowId;
  private readonly windowN: number;
  private readonly history: number;
  private readonly surfaces: PaneSurfaces;
  private readonly now: () => number;
  private readonly flagsName: string;
  private readonly metaName: string;
  private readonly deliveries: DeliveryQueue;

  private current: WindowTerminalState = { phase: "connecting" };
  private latest = this.current;
  private sync: Sync = { kind: "unsynced" };
  private facts: WindowFacts | null = null;
  private policy: FocusPolicy = { kind: "follow-active" };
  private readonly panes = new Map<PaneId, PaneSlot>();
  // [LAW:no-ambient-temporal-coupling] A bootstrap's replies apply only while
  //   this still holds the number it started with; leaving `ready`, a new
  //   bootstrap, `gone` and `dispose` all move it on.
  private epoch = 0;
  // Window events since the running bootstrap began, replayed over its
  // snapshot: each carries a whole value, so replaying from any point before
  // the snapshot ends at tmux's latest. `null` when no bootstrap runs.
  private queue: WindowEvent[] | null = null;
  private subscribed = false;
  private ended = false;

  private readonly stateListeners = new Listeners<WindowTerminalState>();
  private readonly errorListeners = new Listeners<WindowTerminalError>();

  private readonly onConnectionState = (
    ev: TmuxEventMap["connection-state"],
  ): void => {
    if (this.ended || this.latest.phase === "gone") return;
    if (ev.state.status === "ready") {
      if (this.sync.kind === "unsynced") this.bootstrap();
    } else if (this.sync.kind !== "gone") {
      this.epoch++;
      this.queue = null;
      this.sync = { kind: "unsynced" };
    }
    this.publish();
  };
  private readonly onLayout = (ev: TmuxEventMap["layout-change"]): void => {
    if (ev.windowId === this.windowN)
      this.apply({ kind: "layout", layout: ev });
  };
  private readonly onActive = (
    ev: TmuxEventMap["window-pane-changed"],
  ): void => {
    if (ev.windowId === this.windowN) {
      this.apply({ kind: "active", pane: paneIdOf(ev.paneId) });
    }
  };
  private readonly onRenamed = (
    ev:
      | TmuxEventMap["window-renamed"]
      | TmuxEventMap["unlinked-window-renamed"],
  ): void => {
    if (ev.windowId === this.windowN) {
      this.apply({ kind: "renamed", name: latin1ToText(ev.name) });
    }
  };
  private readonly onClosed = (
    ev: TmuxEventMap["window-close"] | TmuxEventMap["unlinked-window-close"],
  ): void => {
    // Closed, or unlinked from this client's session: the bootstrap's
    // membership read tells which.
    if (ev.windowId === this.windowN) this.rebootstrap();
  };
  private readonly onSessionChanged = (): void => this.rebootstrap();
  private readonly onSubscription = (
    ev: TmuxEventMap["subscription-changed"],
  ): void => {
    if (ev.name === this.flagsName) {
      const flags = parseFlags(ev.value);
      if (flags === null) this.malformedValue(ev.value);
      else this.apply({ kind: "flags", flags });
    } else if (ev.name === this.metaName && ev.windowId === this.windowN) {
      const meta = parsePaneMeta(ev.value);
      if (ev.paneId === null || meta === null) this.malformedValue(ev.value);
      else this.apply({ kind: "pane-meta", pane: paneIdOf(ev.paneId), meta });
    }
  };

  constructor(opts: WindowEngineOptions) {
    this.connection = opts.connection;
    this.windowId = opts.windowId;
    this.windowN = windowNumber(opts.windowId);
    this.history = opts.history;
    this.surfaces = opts.surfaces;
    this.now = opts.now;
    this.deliveries = opts.deliveries ?? new DeliveryQueue();
    // [LAW:one-source-of-truth] Names unique to this engine: tmux keys
    //   subscriptions by name per control client, and every page behind one
    //   bridge shares that client.
    const token = uniqueToken();
    this.flagsName = `wt-${token}-flags-${opts.windowId}`;
    this.metaName = `wt-${token}-panes-${opts.windowId}`;

    const c = this.connection;
    c.on("connection-state", this.onConnectionState);
    c.on("layout-change", this.onLayout);
    c.on("window-pane-changed", this.onActive);
    c.on("window-renamed", this.onRenamed);
    c.on("unlinked-window-renamed", this.onRenamed);
    c.on("window-close", this.onClosed);
    c.on("unlinked-window-close", this.onClosed);
    c.on("session-changed", this.onSessionChanged);
    c.on("subscription-changed", this.onSubscription);

    if (c.connectionState.status === "ready") this.bootstrap();
    this.publish();
  }

  get state(): WindowTerminalState {
    return this.current;
  }

  /** Calls `cb` with the current state now, then on every change. */
  onState(cb: Listener<WindowTerminalState>): () => void {
    if (this.ended) {
      invoke(cb, this.current);
      return () => undefined;
    }
    const off = this.stateListeners.add(cb);
    this.deliveries.step(() => invoke(cb, this.current));
    return off;
  }

  onError(cb: Listener<WindowTerminalError>): () => void {
    return this.ended ? () => undefined : this.errorListeners.add(cb);
  }

  /**
   * Pin this browser's keys to `pane`. Never moves tmux's active pane.
   * Throws `RangeError` for a pane the window does not hold.
   */
  focus(pane: PaneId, moveFocus?: (pane: PaneId) => void): void {
    if (this.ended || this.latest.phase === "gone") return;
    if (this.facts?.panes.some((p) => p.id === pane) !== true) {
      throw new RangeError(`${pane} is not a pane of ${this.windowId}`);
    }
    this.policy = { kind: "pinned", pane };
    this.publish([], { moveFocus });
  }

  dispose(): void {
    this.end();
  }

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  private rebootstrap(): void {
    if (this.ended || this.latest.phase === "gone") return;
    if (this.sync.kind === "gone") return;
    if (this.connection.connectionState.status !== "ready") return;
    this.bootstrap();
  }

  private bootstrap(): void {
    const epoch = ++this.epoch;
    this.queue = [];
    void this.runBootstrap(epoch).catch((err: unknown) => {
      if (epoch !== this.epoch) return;
      this.queue = null;
      // A lost connection re-bootstraps when it is ready again.
      if (
        isConnectionGone(err) &&
        !isLiveSendRefusal(err, this.connection.connectionState)
      )
        return;
      this.sync = {
        kind: "gone",
        reason: "bootstrap-failed",
        detail: err instanceof Error ? err.message : String(err),
      };
      this.publish([{ seam: "bootstrap", cause: err }]);
    });
  }

  private async runBootstrap(epoch: number): Promise<void> {
    const c = this.connection;
    const [attached, all] = await Promise.all([
      c.execute(ATTACHED_WINDOWS_COMMAND),
      c.execute(ALL_WINDOWS_COMMAND),
    ]);
    if (epoch !== this.epoch) return;
    const membership = parseMembership(this.windowId, attached, all);
    if (membership !== "attached") {
      this.sync = { kind: "gone", reason: membership };
      this.publish();
      return;
    }
    this.subscribe();
    const [snapshot, panes] = await Promise.all([
      c.execute(snapshotCommand(this.windowId)),
      listPanes(c),
    ]);
    if (epoch !== this.epoch) return;
    const first = factsFromSnapshot(
      parseSnapshot(this.windowId, snapshot, panes),
    );
    if (first.kind === "malformed") {
      throw new TmuxReplyFormatError(
        snapshotCommand(this.windowId),
        snapshot.output,
      );
    }
    const next = fold(first.facts, this.queue ?? []);
    this.queue = null;
    this.sync = { kind: "synced" };
    this.commit(next);
  }

  /**
   * The window's flags and its panes' titles and commands. Re-issued by every
   * bootstrap: a reconnect can be a new control client, and the same name
   * replaces.
   */
  private subscribe(): void {
    const onFail = (err: unknown): void => {
      if (
        !isConnectionGone(err) ||
        isLiveSendRefusal(err, this.connection.connectionState)
      ) {
        this.report({ seam: "subscribe", cause: err });
      }
    };
    this.subscribed = true;
    void this.connection
      .subscribeRaw(this.flagsName, this.windowId, FLAGS_FORMAT)
      .then(successfulResult)
      .catch(onFail);
    void this.connection
      .subscribeRaw(this.metaName, "%*", PANE_META_FORMAT)
      .then(successfulResult)
      .catch(onFail);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private apply(ev: WindowEvent): void {
    if (this.ended || this.latest.phase === "gone") return;
    this.queue?.push(ev);
    if (this.facts === null || this.sync.kind !== "synced") return;
    this.commit(fold(this.facts, [ev]));
  }

  /**
   * Take folded facts as the window's, publish them, and take again every
   * pane a layout change in the fold resized.
   * [LAW:single-enforcer] The one place facts are taken, so a layout change
   *   resizes a pane whether it arrived synced or during a bootstrap: a
   *   reconnect's capture can be taken before a change the bootstrap replays.
   */
  private commit(next: Folded): void {
    this.facts = next.facts;
    this.publish([...next.reports, ...this.reconcilePanes()], {
      resize: next.resized,
    });
  }

  private malformedValue(value: string): void {
    this.report({
      seam: "subscribe",
      cause: new TmuxReplyFormatError("refresh-client -B", [value]),
    });
  }

  // -------------------------------------------------------------------------
  // Panes
  // -------------------------------------------------------------------------

  /**
   * One stream and one surface per pane in the layout. A zoom hides panes; it
   * never removes them, so zooming detaches nothing.
   */
  private reconcilePanes(): Report[] {
    const facts = this.facts;
    if (facts === null) return [];
    const { added, removed } = paneDiff(
      [...this.panes.keys()],
      facts.panes.map((p) => p.id),
    );
    const reports: Report[] = [];
    const retiring = removed.flatMap((id) => {
      const slot = this.panes.get(id);
      this.panes.delete(id);
      return slot === undefined ? [] : [{ id, slot }];
    });
    for (const { id, slot } of retiring) {
      this.releasePane(id, () => this.disposePane(slot), reports);
    }
    for (const id of added) {
      if (this.ended) break;
      this.createPane(id, reports);
    }
    // A surface can end the engine while reconciliation still owns panes
    // and their failures. The error listeners have already been cleared.
    if (this.ended) {
      for (const { cause } of reports) reportToHost(cause);
      return [];
    }
    return reports;
  }

  private createPane(id: PaneId, reports: Report[]): void {
    const paneId = paneNumber(id);
    // [LAW:no-ambient-temporal-coupling] A membership check can be in
    // flight with the old layout visible. A pane id can also be reused.
    const live = () => {
      const slot = this.panes.get(id);
      return !this.ended &&
        this.current.phase === "live" &&
        this.queue === null &&
        slot !== undefined &&
        slot.surface === surface &&
        slot.stream.hasPicture
        ? slot.surface.sink
        : undefined;
    };
    const keys = terminalInput(this.connection, paneId, live, (cause) => {
      if (
        !isConnectionGone(cause) ||
        isLiveSendRefusal(cause, this.connection.connectionState)
      ) {
        this.report({ seam: "send-keys", paneId: id, cause });
      }
    });
    const surface = this.surfaces.create(id, keys);
    for (const cause of surface.failures) {
      reports.push({ seam: "render", paneId: id, cause });
    }
    // A host addon can dispose the terminal while its pane is opening.
    if (this.ended) {
      this.releasePane(id, () => surface.dispose(), reports);
      return;
    }
    const stream = new PaneStream({
      client: this.connection,
      paneId,
      historyLines: this.history,
    });
    stream.on("error", (e) =>
      this.report({ seam: e.phase, paneId: id, cause: e.cause }),
    );
    // Attached before the state listener: the change this call makes is
    // published once, by whoever is reconciling.
    stream.attach(surface.sink);
    const offState = stream.on("state-changed", () => this.publish());
    const slot = { stream, surface, offState };
    if (this.ended) {
      this.releasePane(id, () => this.disposePane(slot), reports);
      return;
    }
    this.panes.set(id, slot);
  }

  private releasePane(
    id: PaneId,
    release: () => void,
    reports: Report[],
  ): void {
    try {
      release();
    } catch (cause) {
      reports.push({ seam: "render", paneId: id, cause });
    }
  }

  private disposePane(slot: PaneSlot): void {
    cleanup(
      slot.offState,
      () => slot.stream.dispose(),
      () => slot.surface.dispose(),
    );
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private view(): WindowView | null {
    if (this.facts === null) return null;
    const resyncing = new Set<PaneId>();
    for (const [id, slot] of this.panes) {
      if (slot.stream.state === "seeding") resyncing.add(id);
    }
    return deriveView(this.facts, this.policy, resyncing);
  }

  // [LAW:no-ambient-temporal-coupling] A unit of work the engine runs (a
  //   bootstrap, a window event) reaches the host once it is done, never in
  //   the middle of it: its state is set before any listener runs, so a
  //   listener to the reports it gathered reads the state they came with. A
  //   listener that disposes the terminal ends a whole engine, and nothing is
  //   delivered after that.
  private publish(
    reports: readonly Report[] = [],
    effects: Pick<Publication, "moveFocus" | "resize"> = {},
  ): void {
    if (this.ended || this.latest.phase === "gone") return;
    const state = phaseFor(
      this.connection.connectionState,
      this.sync,
      this.view(),
      this.latest,
      this.now(),
    );
    this.latest = state;
    this.deliveries.step(() =>
      this.deliveries.post(this.deliver, { state, reports, ...effects }),
    );
  }

  private readonly deliver = ({
    state,
    reports,
    moveFocus,
    resize,
  }: Publication): void => {
    if (this.ended) return;
    this.current = state;
    // A state subscriber installed by an error observer already replays
    // this publication. Only the listeners present before the reports need it.
    const listeners = this.stateListeners.snapshot();
    if (moveFocus !== undefined && "window" in state) {
      invoke(moveFocus, state.window.focus);
    }
    for (const report of reports) this.deliverReport(report);
    deliver(listeners, state);
    if (state.phase === "gone") {
      this.end();
      return;
    }
    // A stream publishes its own seeding phase over the layout just received.
    if (resize !== undefined) {
      for (const id of resize) this.panes.get(id)?.stream.resized();
    }
  };

  private report(e: Report): void {
    if (this.ended || this.latest.phase === "gone") return;
    this.deliveries.step(() => this.deliveries.post(this.deliverReport, e));
  }

  private readonly deliverReport = (e: Report): void => {
    deliver(this.errorListeners.snapshot(), { windowId: this.windowId, ...e });
  };

  /**
   * The one teardown: `gone` and `dispose` both end here, once. A state
   * listener that disposes on `gone` ends the engine before `publish` does.
   */
  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.epoch++;
    this.queue = null;
    this.stateListeners.clear();
    this.errorListeners.clear();
    const panes = [...this.panes.values()];
    this.panes.clear();
    const c = this.connection;
    const unsubscribe = (name: string): void => {
      if (!this.subscribed || c.connectionState.status === "closed") return;
      void c
        .unsubscribe(name)
        .then(successfulResult)
        .catch(rethrowUnlessUnsubscribed);
    };
    cleanup(
      () => c.off("connection-state", this.onConnectionState),
      () => c.off("layout-change", this.onLayout),
      () => c.off("window-pane-changed", this.onActive),
      () => c.off("window-renamed", this.onRenamed),
      () => c.off("unlinked-window-renamed", this.onRenamed),
      () => c.off("window-close", this.onClosed),
      () => c.off("unlinked-window-close", this.onClosed),
      () => c.off("session-changed", this.onSessionChanged),
      () => c.off("subscription-changed", this.onSubscription),
      ...panes.map((slot) => () => this.disposePane(slot)),
      () => unsubscribe(this.flagsName),
      () => unsubscribe(this.metaName),
    );
  }
}

interface Folded {
  readonly facts: WindowFacts;
  readonly reports: readonly Report[];
  /** The panes some event in the fold resized. */
  readonly resized: ReadonlySet<PaneId>;
}

/**
 * Events over the facts, in order. An event they cannot take leaves them as
 * they were, and is reported.
 */
function fold(facts: WindowFacts, events: readonly WindowEvent[]): Folded {
  const reports: Report[] = [];
  const resized = new Set<PaneId>();
  let now = facts;
  for (const ev of events) {
    const next = reduceWindow(now, ev);
    if (next.kind !== "facts") {
      reports.push({ seam: "layout", cause: new Error(next.reason) });
      continue;
    }
    for (const id of resizedPanes(now, next.facts)) resized.add(id);
    now = next.facts;
  }
  return { facts: now, reports, resized };
}

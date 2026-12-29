// src/mobx/reconcile.ts
// What the model holds on the server follows what is observed: the reconcile
// that steps every feed and screen, and the ledger of what they hold and
// what failed.

import {
  compareStructural,
  computed,
  createAtom,
  observable,
  runInAction,
  type IComputedValue,
} from "mobx";
import type { TmuxClient } from "../client.js";
import { ModelTrace } from "./trace.js";
import type { LaidOut } from "../window-terminal/engine/window-model.js";
import { Feed, type FeedHub, type Generation, type Step } from "./feed.js";
import {
  CLIENTS,
  fieldFeeds,
  fieldSpec,
  LISTING,
  UNSAMPLED_LISTING,
  variableGroup,
  windowLayout,
  type Fields,
  type ListedClients,
  type Listing,
  type WindowLayout,
} from "./feeds.js";
import { memo } from "./memo.js";
import type { Owner } from "./records.js";
import type { Registry } from "./registry.js";
import type { Sources } from "./sources.js";
import type { HeldSubscription } from "./seam.js";
import type { VariableName } from "./variable.js";

// The model's core holds no Node or DOM types; the microtask queue is in
// every host.
declare const queueMicrotask: (callback: () => void) => void;

/** What the model holds open on the server. */
export interface Held {
  readonly subscriptions: readonly HeldSubscription[];
  /** The panes whose output the model receives. */
  readonly panes: readonly number[];
}

// What the reconcile asks of every feed, whatever it reads.
interface Reconciled {
  readonly held: Generation | undefined;
  readonly failures: readonly (readonly [string, Error])[];
  step(): readonly Step[];
  report(name: string, value: string): boolean;
}

const NOTHING_HELD: Held = { subscriptions: [], panes: [] };

const ascending = (ids: Iterable<number>): number[] =>
  [...ids].sort((a, b) => a - b);
function sameFailures(
  a: ReadonlyMap<string, Error>,
  b: ReadonlyMap<string, Error>,
): boolean {
  return (
    a.size === b.size && [...a].every(([key, error]) => b.get(key) === error)
  );
}

/**
 * The model's feeds and screens, each held open on the server while
 * something observes it, and the ledger of what they hold and what failed.
 */
export class Reconciler implements FeedHub {
  readonly trace: ModelTrace;
  readonly listing: Feed<Listing, 0>;
  readonly clients: Feed<ListedClients, 0>;
  readonly fields: Fields;
  private readonly variables = new Map<string, Feed<string>>();
  // A feed or screen made in a derivation is seen by `held` and `failures`
  // from the reconcile that follows, the first that can open anything for it.
  private readonly members = createAtom("members");
  private readonly heldValue: IComputedValue<Held>;
  private readonly failuresValue: IComputedValue<ReadonlyMap<string, Error>>;
  // [LAW:no-silent-failure] Each window whose last layout tmux sent could not
  //   be read. A layout is no feed's report, so it is listed here, until a
  //   readable one comes or the window is gone.
  private readonly unreadLayouts = observable.map<number, Error>(
    {},
    { deep: false },
  );
  private scheduled = false;

  constructor(
    private readonly client: Pick<TmuxClient, "request">,
    private readonly sources: Sources,
    private readonly registry: Registry,
    private readonly lifecycle: {
      readonly live: boolean;
      readonly available: boolean;
    },
  ) {
    this.trace = new ModelTrace(lifecycle);
    this.listing = new Feed(LISTING, this, ([change]) => {
      const listing = this.listing.known(0);
      if (listing === undefined) return;
      if (change?.previous) {
        const geometry = new Set<number>();
        for (const [id, from] of change.previous.panes) {
          if (!listing.panes.has(id) || from !== listing.panes.get(id))
            this.paneLeft(id, from, geometry);
        }
        this.fields.geometry.recover([...geometry]);
      }
      registry.prune(listing);
      // tmux never reuses an id, so a window gone from the listing sends
      // no layout that could be read.
      for (const windowId of this.unreadLayouts.keys()) {
        if (!listing.windows.has(windowId)) this.unreadLayouts.delete(windowId);
      }
    });
    this.clients = new Feed<ListedClients, 0>(
      {
        ...CLIENTS,
        read: (value) => {
          const clients = CLIENTS.read(value)?.get(0);
          return clients && new Map([[0, this.sources.external(clients)]]);
        },
      },
      this,
      () => {
        const listed = this.clients.known(0);
        if (listed !== undefined) {
          registry.pruneClients(listed);
        }
      },
    );
    this.fields = fieldFeeds(this, (changes) => {
      for (const { id, previous, value } of changes) {
        if (value !== undefined) this.acceptLayout(id, value, previous, false);
      }
    });
    this.heldValue = computed(() => this.readHeld(), {
      equals: compareStructural,
    });
    this.failuresValue = computed(() => this.readFailures(), {
      equals: sameFailures,
    });
  }

  get available(): boolean {
    return this.lifecycle.available;
  }

  /** What the model holds open on the server. */
  get held(): Held {
    return this.heldValue.get();
  }

  layoutFailure(id: number): Error | undefined {
    return this.unreadLayouts.get(id) ?? this.fields.layout.failure(id);
  }

  /** The failures of every feed and screen, by source. */
  get failures(): ReadonlyMap<string, Error> {
    return this.failuresValue.get();
  }

  /** `#{name}` for one owner's id, read by a feed of its own. */
  variable(owner: Owner, name: VariableName, id: number): string | undefined {
    // Read while the model is not live, it observes the lifecycle, so it
    // makes its feed once the model is.
    if (!this.lifecycle.live) return undefined;
    // The feed goes with the reconcile that finds it idle.
    return memo(
      this.variables,
      `${owner} ${name}`,
      () => new Feed(fieldSpec(variableGroup(owner, name)), this),
    ).get(id);
  }

  /** Write a subscription's report into the feed that holds it. */
  report(name: string, value: string): void {
    for (const feed of this.feeds()) if (feed.report(name, value)) return;
    if (this.trace.enabled)
      this.trace.emit({ event: "report", outcome: "ignored" });
  }

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.reconcile());
  }

  private reconcile(): void {
    this.scheduled = false;
    if (!this.lifecycle.live) return;
    // [LAW:one-source-of-truth] A line's answers reach the model together
    //   unless tmux writes something else between them.
    const [first, ...rest] = runInAction(() =>
      this.feeds().flatMap((feed) => feed.step()),
    );
    // [LAW:no-ambient-temporal-coupling] A transport can deliver multiple
    //   notifications inside send, including a screen's subscription or
    //   capture. Each must finish its own action.
    if (first !== undefined) this.trace.send(this.client, [first, ...rest]);
    for (const [key, feed] of this.variables) {
      if (feed.idle) this.variables.delete(key);
    }
    for (const screen of this.registry.screens()) screen.reconcile();
    this.sources.reconcile();
    this.members.reportChanged();
  }

  layout(windowId: number, laid: LaidOut, current?: () => boolean): void {
    // tmux moves the view of each client showing the window, offset and
    // all, as it lays the window out (3.8 `tty_update_window_offset`).
    this.clients.want([0]);
    const previous = this.fields.layout.known(windowId);
    if (laid.kind === "malformed" || laid.panes.length === 0) {
      // A window with only floating panes has no tiled extent.
      this.fields.layout.recover([windowId]);
    }
    if (laid.kind === "malformed") {
      this.unreadLayouts.set(
        windowId,
        new Error(`window @${windowId}'s layout: ${laid.reason}`),
      );
      // A layout that cannot be read may name panes the listing lacks.
      this.listing.want([0]);
      return;
    }
    const layout = windowLayout(laid);
    this.fields.layout.publish(
      windowId,
      layout,
      layout.cells.size ? current : undefined,
    );
    if (!compareStructural(previous, layout))
      this.acceptLayout(windowId, layout, previous, true);
  }

  // [LAW:single-enforcer] Valid notices and accepted samples publish
  // placement in the same action as their cells and zoom.
  private acceptLayout(
    windowId: number,
    { cells }: WindowLayout,
    previous: WindowLayout | undefined,
    direct: boolean,
  ): void {
    this.unreadLayouts.delete(windowId);
    const known = this.listing.known(0);
    const geometry = new Set<number>();
    for (const [id, cell] of cells) {
      const from = known?.panes.get(id);
      if (known?.panes.has(id) && from !== windowId)
        this.paneLeft(id, from, geometry);
      if (
        direct ||
        (previous && !compareStructural(previous.cells.get(id), cell))
      )
        geometry.add(id);
    }
    // A sample's first tiled tree can identify a pane, but does not tell
    // which of the other listed panes were tiled before it.
    const prior =
      previous?.cells.keys() ??
      (direct && cells.size
        ? known?.windows.get(windowId)?.paneIds
        : undefined);
    const left = [...(prior ?? [])].filter((id) => !cells.has(id));
    for (const id of left) geometry.add(id);
    // Preserve unrelated facts and positions from an already outstanding
    // listing. Only a listing can establish the position of a new pane.
    this.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      const windows = listing.windows.has(windowId)
        ? listing.windows
        : new Map(listing.windows).set(windowId, {});
      let panes: Map<number, number | undefined> | undefined;
      for (const id of left) {
        if (listing.panes.get(id) !== windowId) continue;
        (panes ??= new Map(listing.panes)).set(id, undefined);
      }
      for (const id of cells.keys()) {
        if (listing.panes.get(id) !== windowId)
          (panes ??= new Map(listing.panes)).set(id, windowId);
      }
      return panes || windows !== listing.windows
        ? { ...listing, windows, panes: panes ?? listing.panes }
        : listing;
    });
    // Terminal measurements can differ from the cells around them.
    this.fields.geometry.recover([...geometry]);
    for (const screen of this.registry.screens()) {
      const cell = cells.get(screen.paneId);
      if (cell !== undefined) screen.laidOut(cell);
    }
  }

  movedPane(id: number, from: number | undefined, to: number): void {
    if (from === to) return;
    const geometry = new Set<number>();
    this.paneLeft(id, from, geometry);
    this.fields.geometry.recover([...geometry]);
  }

  // [LAW:single-enforcer] When a pane leaves a window, a layout which
  // included it can no longer describe the remaining cells or their zoom.
  private paneLeft(
    id: number,
    windowId: number | undefined,
    geometry: Set<number>,
  ): void {
    geometry.add(id);
    if (windowId === undefined) return;
    const layout = this.fields.layout.known(windowId);
    if (layout && !layout.cells.has(id)) return;
    // The source's first measurement may still show the pane. Supersede
    // that reply even when there is no value to clear yet.
    for (const pane of layout?.cells.keys() ?? []) geometry.add(pane);
    this.fields.layout.recover([windowId]);
  }

  private feeds(): readonly Reconciled[] {
    return [
      this.listing,
      this.clients,
      ...Object.values(this.fields),
      ...this.variables.values(),
    ];
  }

  // Subscriptions and helper connections are only opened once the model is live.
  private readHeld(): Held {
    this.members.reportObserved();
    if (!this.lifecycle.live) return NOTHING_HELD;
    const feeds = this.feeds().flatMap(({ held }) =>
      held === undefined ? [] : [{ name: held.name, ids: held.ids }],
    );
    const seams = this.sources.seams;
    return {
      subscriptions: [...feeds, ...seams.flatMap((s) => s.subscriptions)],
      panes: ascending(new Set(seams.flatMap((s) => s.panes))),
    };
  }

  private readFailures(): ReadonlyMap<string, Error> {
    this.members.reportObserved();
    if (!this.available) return new Map(this.trace.failures);
    const failures = new Map(this.feeds().flatMap((feed) => feed.failures));
    for (const [key, error] of this.trace.failures) failures.set(key, error);
    for (const [key, error] of this.sources.failures) failures.set(key, error);
    for (const screen of this.registry.screens()) {
      const failure = screen.failure;
      if (failure !== undefined) {
        failures.set(`screen %${screen.paneId}`, failure);
      }
    }
    for (const [windowId, failure] of this.unreadLayouts) {
      failures.set(`layout @${windowId}`, failure);
    }
    return failures;
  }
}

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
    this.listing = new Feed(LISTING, this, (feed) => {
      const listing = feed.get(0);
      if (listing === undefined) return;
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
      (feed) => {
        const listed = feed.get(0);
        if (listed !== undefined) {
          registry.pruneClients(listed);
        }
      },
    );
    this.fields = fieldFeeds(this, (layouts) => {
      for (const id of this.unreadLayouts.keys()) {
        if (layouts.held?.ids.includes(id) && layouts.get(id))
          this.unreadLayouts.delete(id);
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

  // [LAW:single-enforcer] Publish the layout now. Ask only for facts
  // outside it, such as terminal dimensions inside borders and scrollbars.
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
    this.unreadLayouts.delete(windowId);
    const layout = windowLayout(laid);
    this.fields.layout.publish(
      windowId,
      layout,
      layout.cells.size ? current : undefined,
    );
    const { cells } = layout;
    // A layout names the tiled panes, including those hidden by zoom.
    // Apply that evidence to a late listing too. Its other sessions and
    // any matching positions are still useful.
    const tiled = new Set(cells.keys());
    const wasTiled = previous && new Set(previous.cells.keys());
    const affected = new Set(tiled);
    const prior =
      wasTiled ?? this.listing.known(0)?.windows.get(windowId)?.paneIds;
    for (const id of prior ?? []) affected.add(id);
    this.listing.edit(0, (listing = UNSAMPLED_LISTING) => {
      const listed = listing.windows.get(windowId)?.paneIds ?? [];
      const windows = listing.windows.has(windowId)
        ? listing.windows
        : new Map(listing.windows).set(windowId, {});
      let panes: Map<number, number | undefined> | undefined;
      for (const id of wasTiled ?? listed) {
        if (tiled.has(id) || listing.panes.get(id) !== windowId) continue;
        (panes ??= new Map(listing.panes)).set(id, undefined);
      }
      for (const id of tiled) {
        if (listing.panes.get(id) !== windowId)
          (panes ??= new Map(listing.panes)).set(id, windowId);
      }
      return panes || windows !== listing.windows
        ? { ...listing, windows, panes: panes ?? listing.panes }
        : listing;
    });
    // A terminal measured inside the old cell cannot supply the new
    // geometry, even if its reply is still in flight.
    this.fields.geometry.recover([...affected]);
    for (const screen of this.registry.screens()) {
      const cell = cells.get(screen.paneId);
      if (cell !== undefined) screen.laidOut(cell);
    }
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

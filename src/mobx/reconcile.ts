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
import { sameIds } from "../protocol/id-list.js";
import type { TmuxClient } from "../client.js";
import type { TmuxRequest } from "../command-line.js";
import { paneNumber } from "../window-terminal/ids.js";
import type { LaidOut } from "../window-terminal/engine/window-model.js";
import { Feed, type FeedHub, type Generation, type Step } from "./feed.js";
import {
  CLIENTS,
  fieldFeeds,
  fieldSpec,
  LISTING,
  variableGroup,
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
// A feed's step as one request of the reconcile's line. Its settle writes in
// an action of its own, which joins the action of the chunk that brought the
// answer.
function request(step: Step): TmuxRequest {
  return {
    commands: step.commands,
    settle: (outcome) => {
      // [LAW:no-silent-failure] A line the model's close cut off has no
      //   verdict: the close is the model's, which its connection reports.
      if (outcome.kind !== "cut-off") runInAction(() => step.settle(outcome));
    },
  };
}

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
    private readonly lifecycle: { readonly live: boolean },
  ) {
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
    this.fields = fieldFeeds(this);
    this.heldValue = computed(() => this.readHeld(), {
      equals: compareStructural,
    });
    this.failuresValue = computed(() => this.readFailures(), {
      equals: sameFailures,
    });
  }

  get live(): boolean {
    return this.lifecycle.live;
  }

  /** What the model holds open on the server. */
  get held(): Held {
    return this.heldValue.get();
  }

  /** The failures of every feed and screen, by source. */
  get failures(): ReadonlyMap<string, Error> {
    return this.failuresValue.get();
  }

  /** `#{name}` for one owner's id, read by a feed of its own. */
  variable(owner: Owner, name: VariableName, id: number): string | undefined {
    // Read while the model is not live, it observes the lifecycle, so it
    // makes its feed once the model is.
    if (!this.live) return undefined;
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
  }

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.reconcile());
  }

  private reconcile(): void {
    this.scheduled = false;
    if (!this.live) return;
    runInAction(() => {
      // [LAW:one-source-of-truth] Every step goes in one line: tmux writes
      //   nothing between one line's replies, so their answers are one
      //   moment of tmux's, and reach the model together.
      const [first, ...rest] = this.feeds().flatMap((feed) => feed.step());
      if (first !== undefined) {
        this.client.request([request(first), ...rest.map(request)]);
      }
      for (const [key, feed] of this.variables) {
        if (feed.idle) this.variables.delete(key);
      }
      for (const screen of this.registry.screens()) {
        screen.reconcile();
      }
      this.sources.reconcile();
      this.members.reportChanged();
    });
  }

  /**
   * tmux laid a window's panes out again: the window's size and zoom, its
   * panes' geometry and the views of the clients showing it are read again,
   * and the listing too when the layout names other panes than it places
   * there. Each drawn screen of one is told its cell. Called in an action.
   */
  // [LAW:single-enforcer] Every read a layout notice implies is asked here.
  // [LAW:one-source-of-truth] A pane's geometry, and the window's size and
  //   zoom, are tmux's `pane_*` and `window_*`, read after the notice. A cell
  //   is not a pane's geometry: border status and scrollbars shrink a pane
  //   inside its cell.
  layout(windowId: number, laid: LaidOut): void {
    this.fields.windowSize.want([windowId]);
    // tmux moves the view of each client showing the window, offset and
    // all, as it lays the window out (3.8 `tty_update_window_offset`).
    this.clients.want([0]);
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
    const cells = new Map(
      laid.panes.map(({ id, rect }) => [paneNumber(id), rect]),
    );
    this.fields.geometry.want([...cells.keys()]);
    // A layout names every pane of its window, so a listing that places
    // others there, as after a split that left the active pane alone, is
    // read again whole.
    const listed = this.listing.get(0)?.windows.get(windowId)?.paneIds ?? [];
    if (!sameIds(ascending(listed), ascending(cells.keys()))) {
      this.listing.want([0]);
    }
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

  // [LAW:single-enforcer] The ledger lists nothing while the model is not
  //   live, as every value then reads undefined.
  private readHeld(): Held {
    this.members.reportObserved();
    if (!this.live) return NOTHING_HELD;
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
    if (!this.live) return new Map();
    const failures = new Map(this.feeds().flatMap((feed) => feed.failures));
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

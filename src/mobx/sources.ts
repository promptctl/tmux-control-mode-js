// A control client receives output only for its session's windows.
import { createAtom, runInAction, type IAtom } from "mobx";
import type { TmuxClient } from "../client.js";
import { getOwnClient, getServerPid } from "../commands/index.js";
import { asError } from "../errors.js";
import { spawnWatcherProcess, type WatcherLaunch } from "../watch-server.js";
import {
  layoutPanes,
  type LaidOut,
} from "../window-terminal/engine/window-model.js";
import { clientKey, type ListedClients } from "./feeds.js";
import { memo } from "./memo.js";
import { Seam } from "./seam.js";

interface SessionSource {
  readonly demand: IAtom;
  observed: boolean;
  client?: TmuxClient;
  ready?: Seam;
  failure?: Error;
}

interface Host {
  readonly pid: number | undefined;
  refreshClients(): void;
  afterDetach(forget: () => void): void;
  schedule(): void;
  sessionFor(windowId: number): number | undefined;
  layout(windowId: number, layout: LaidOut, current: () => boolean): void;
}

export class Sources {
  private readonly sessions = new Map<number, SessionSource>();
  // A wrapper process may have a different PID from tmux's client.
  private readonly helpers = new Set<{ key?: string }>();
  private visible = new Set<string>();

  constructor(
    readonly primary: Seam,
    private readonly host: Host,
    private readonly options: WatcherLaunch,
  ) {}

  remote(id: number): Seam | undefined {
    const entry: SessionSource = memo(this.sessions, id, () => {
      const observe = (active: boolean) => {
        entry.observed = active;
        if (!active && entry.failure) this.retire(id, entry);
        this.host.schedule();
      };
      this.host.schedule();
      return {
        observed: false,
        demand: createAtom(
          "session output $" + id,
          () => observe(true),
          () => observe(false),
        ),
      };
    });
    entry.demand.reportObserved();
    return entry.ready;
  }

  // [LAW:no-ambient-temporal-coupling] Filter at the report's place
  // in the stream. While tmux is identifying an attachment, hold back
  // newly seen control clients. Read again once it identifies itself.
  external(listed: ListedClients): ListedClients {
    const hidden = new Set([...this.helpers].map((h) => h.key));
    const visible = new Map(
      [...listed].filter(
        ([key, client]) =>
          client.kind !== "control" ||
          (!hidden.has(key) &&
            (!hidden.has(undefined) || this.visible.has(key))),
      ),
    );
    this.visible = new Set(visible.keys());
    return visible;
  }

  get seams(): Seam[] {
    return [
      this.primary,
      ...[...this.sessions.values()].flatMap((entry) =>
        entry.ready ? [entry.ready] : [],
      ),
    ];
  }

  get failures(): ReadonlyMap<string, Error> {
    const failures = new Map<string, Error>();
    for (const [id, entry] of this.sessions) {
      if (entry.failure) failures.set("session $" + id, entry.failure);
    }
    return failures;
  }

  reconcile(): void {
    for (const [id, entry] of this.sessions) {
      if (!entry.observed) this.retire(id, entry);
      else if (!entry.client && !entry.failure) void this.attach(id, entry);
    }
  }

  dispose(): void {
    for (const [id, entry] of this.sessions) this.retire(id, entry);
  }

  private retire(id: number, entry: SessionSource): void {
    this.sessions.delete(id);
    entry.client?.close();
  }

  private async attach(id: number, entry: SessionSource): Promise<void> {
    const fail = (error: Error) => {
      if (this.sessions.get(id) !== entry || entry.failure) return;
      entry.failure = error;
      delete entry.ready;
      entry.client?.close();
      this.host.schedule();
      runInAction(() => entry.demand.reportChanged());
    };
    try {
      const { client, transport } = spawnWatcherProcess({
        ...this.options,
        targetSession: id,
        onSessionEnd: "server-default",
      });
      entry.client = client;
      const identity: { key?: string } = {};
      this.helpers.add(identity);
      transport.onClose(() =>
        this.host.afterDetach(() => {
          this.helpers.delete(identity);
          if (!identity.key) this.host.refreshClients();
        }),
      );
      client.on("connection-state", ({ state }) => {
        if (state.status === "closed")
          fail(
            new Error(
              (state.reason === "refused"
                ? state.error.message
                : state.detail) ??
                "Watch of session $" + id + " ended (" + state.reason + ")",
            ),
          );
      });
      client.on("session-changed", ({ sessionId }) => {
        if (sessionId !== id) fail(new Error("Watcher left session $" + id));
      });
      // Layouts, unlike server-wide notices, reach only attached sessions.
      client.on("layout-change", (event) =>
        runInAction(() => {
          const { windowId } = event;
          const current = () =>
            this.sessions.get(id) === entry &&
            entry.ready !== undefined &&
            this.host.sessionFor(windowId) === id;
          if (current())
            this.host.layout(windowId, layoutPanes(event), current);
        }),
      );
      await client.waitForStartup();
      const [own, server] = await Promise.all([
        getOwnClient(client),
        getServerPid(client),
      ]);
      identity.key = clientKey({ kind: "control", ...own });
      this.host.refreshClients();
      if (this.sessions.get(id) !== entry || entry.failure) return;
      if (server !== this.host.pid)
        throw new Error("Watcher reached a different tmux server");
      entry.ready = new Seam(client);
      this.host.schedule();
      runInAction(() => entry.demand.reportChanged());
    } catch (error) {
      fail(asError(error));
    }
  }
}

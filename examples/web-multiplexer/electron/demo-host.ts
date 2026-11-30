// examples/web-multiplexer/electron/demo-host.ts
// The Electron main process's tmux connection: the one client attached to the
// socket the picker chose, the library's main bridge that serves it to the
// page, the firehose over its panes, and the co-pilot relay.
//
// [LAW:no-shared-mutable-globals] The connection is one value with one owner,
//   this class: a switch, tmux ending the client and the app quitting each
//   move it from one state to the next, and nothing else holds a client or a
//   bridge.
// [LAW:effects-at-boundaries] Electron, tmux and the window are injected
//   (`DemoHostDeps`), so the lifecycle runs over a mock tmux in tests;
//   `main.ts` is the composition root that binds the real ones.

import type { TmuxClient } from "@promptctl/tmux-control-mode-js";
import { whenReady } from "../server/control-client.js";
import type { Firehose, StartFirehose } from "../server/firehose-endpoint.js";
import { suggest, type CompleteChat } from "../server/copilot.js";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";
import {
  parseCopilotRequest,
  refusalResponse,
  type CopilotSuggestResponse,
} from "../shared/copilot-frame.js";
import { describeError } from "../shared/describe-error.js";
import type {
  DemoInvoke,
  HostConnection,
} from "../shared/demo-ipc-channels.js";
import type { DemoIpc } from "../web/demo-ipc.js";
import type { TmuxSockets } from "./tmux-sockets.js";

/** The library's main bridge as the host holds it: installed, then disposed. */
export interface InstalledBridge {
  dispose(): void;
}

/** What main pushes to the page. */
export interface PagePort {
  firehoseBytes(paneId: number, data: Uint8Array): void;
  firehoseEnded(reason: string): void;
  hostConnection(connection: HostConnection): void;
}

export interface DemoHostDeps {
  readonly sockets: TmuxSockets;
  /** A control client attaching to `session` on `socket`, not yet ready. */
  readonly attach: (socket: string, session: string) => TmuxClient;
  /** The library's main bridge over `client`, which the page's proxies reach. */
  readonly installBridge: (client: TmuxClient) => InstalledBridge;
  readonly startFirehose: StartFirehose;
  readonly page: PagePort;
  readonly complete: CompleteChat;
  readonly clock?: Clock;
}

/** A client attached and served to the page. */
interface Link {
  readonly socket: string;
  readonly client: TmuxClient;
  readonly bridge: InstalledBridge;
}

/**
 * The host's connection. [LAW:types-are-the-program] The firehose exists only
 * on a connected link, so it cannot outlive the client whose panes it taps.
 */
type Connection =
  | {
      readonly kind: "connecting";
      readonly socket: string;
      readonly client: TmuxClient;
    }
  | {
      readonly kind: "connected";
      readonly link: Link;
      readonly firehose: Firehose | null;
    }
  // tmux ended a connected client. Its bridge stays installed until the next
  // switch or quit, so the page's proxies hear the close through it.
  | { readonly kind: "ended"; readonly link: Link; readonly reason: string }
  // The attach never completed: nothing is installed.
  | { readonly kind: "failed"; readonly socket: string; readonly error: string }
  | { readonly kind: "shut-down"; readonly socket: string };

export class DemoHost {
  private connection: Connection;
  private readonly clock: Clock;
  /**
   * Settles once the first attach has: connected, or disconnected with why.
   * Never rejects; a later `switchTo` connects after a failed first attach.
   */
  readonly started: Promise<void>;

  /** Attach to `session` on `socket`, making the session if it is missing. */
  constructor(
    private readonly deps: DemoHostDeps,
    socket: string,
    session: string,
  ) {
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    const first = this.begin(socket, () => {
      deps.sockets.ensureSession(socket, session);
      return session;
    });
    this.connection = first;
    this.started = this.settle(first);
  }

  /**
   * Leave the current socket and attach to `socket`'s first session. Rejects,
   * with the host disconnected and saying why, unless it ends connected there;
   * nothing is torn down when `socket` has no live server, or while another
   * attach is in flight.
   */
  async switchTo(socket: string): Promise<void> {
    const from = this.connection;
    if (from.kind === "connecting" || from.kind === "shut-down") {
      throw new Error(`cannot switch sockets: ${reasonOf(from)}`);
    }
    if (!this.deps.sockets.isAlive(socket)) {
      throw new Error(`tmux server on socket "${socket}" is not alive`);
    }
    const tapping = from.kind === "connected" && from.firehose !== null;
    const next = this.begin(socket, () => {
      const session = this.deps.sockets.sessionToAttach(socket);
      this.deps.sockets.ensureSession(socket, session);
      return session;
    });
    // The old client is let go once it is no longer the connection, so the
    // `exit` its close announces finds it already replaced.
    this.move(next);
    // [LAW:single-enforcer] One bridge installed at a time: the library's
    //   main bridge claims ipcMain until disposed, so the old one goes before
    //   `settle` installs the next.
    this.release(from);
    await this.settle(next);
    const to = this.connection;
    // [LAW:no-ambient-temporal-coupling] The page hears that its taps ended
    //   only once the switch has settled, so the feed it reopens meets the
    //   new connection, or the reason there is none.
    if (tapping) {
      this.deps.page.firehoseEnded(
        to.kind === "connected"
          ? `switched to socket ${socket}`
          : `switch to socket ${socket}: ${reasonOf(to)}`,
      );
    }
    if (to.kind !== "connected") throw new Error(reasonOf(to));
  }

  /** The live sockets the picker offers: all but the one attached now. */
  listSockets(): readonly string[] {
    const c = this.connection;
    const attached = c.kind === "connected" ? c.link.socket : null;
    return this.deps.sockets.live().filter((name) => name !== attached);
  }

  /** The connection as the page reads it. */
  view(): HostConnection {
    return viewOf(this.connection);
  }

  /** Tap every pane of the connected client, pushing its bytes to the page. */
  async startFirehose(): Promise<void> {
    const c = this.connection;
    if (c.kind !== "connected") {
      throw new Error(`no tmux connection: ${reasonOf(c)}`);
    }
    const client = c.link.client;
    const firehose =
      c.firehose ??
      this.deps.startFirehose(
        (command) => client.execute(command),
        (paneId, data) => this.deps.page.firehoseBytes(paneId, data),
      );
    this.connection = { ...c, firehose };
    await firehose.start();
  }

  /** Untap, as the page asked: it is not told the taps ended. */
  stopFirehose(): void {
    const c = this.connection;
    if (c.kind !== "connected" || c.firehose === null) return;
    c.firehose.stop();
    this.connection = { ...c, firehose: null };
  }

  /**
   * Answer one co-pilot request: the bytes the page sent, through the same
   * parse and relay as the bridge's `POST /copilot/suggest`.
   * [LAW:single-enforcer] A payload that is not a request's bytes is refused
   * by `parseCopilotRequest`, with its type named, like any malformed body.
   */
  copilotSuggest(payload: unknown): Promise<CopilotSuggestResponse> {
    const parsed = parseCopilotRequest(payload);
    return parsed.kind === "refused"
      ? Promise.resolve(refusalResponse(parsed))
      : suggest(parsed.request, this.deps.complete, this.clock);
  }

  /** Let go of the connection for good: the app is quitting. */
  shutdown(): void {
    const from = this.connection;
    this.move({ kind: "shut-down", socket: socketOf(from) });
    this.release(from);
  }

  /**
   * Move the connection to `next`. [LAW:single-enforcer] Every move the page
   * can see goes through here, so it hears each one as it is made. Tapping
   * changes only the firehose, which the page follows on its own channel.
   */
  private move(next: Connection): void {
    this.connection = next;
    this.deps.page.hostConnection(viewOf(next));
  }

  /**
   * Start attaching to `socket`: the client spawned, or the failure that
   * stopped it. The session is chosen, and made, before tmux is attached.
   */
  private begin(socket: string, session: () => string): Connection {
    let client: TmuxClient;
    try {
      client = this.deps.attach(socket, session());
    } catch (err) {
      return failed(socket, err);
    }
    return { kind: "connecting", socket, client };
  }

  /**
   * Install the page's bridge once `attempt`'s client is ready.
   * [LAW:no-ambient-temporal-coupling] `attempt` is the attach's token: once
   * the connection is anything else, a quit has let the client go, and the
   * attach leaves it be.
   */
  private async settle(attempt: Connection): Promise<void> {
    if (attempt.kind !== "connecting") return;
    const { socket, client } = attempt;
    try {
      await whenReady(client, this.clock);
    } catch (err) {
      if (this.connection === attempt) this.move(failed(socket, err));
      return;
    }
    if (this.connection !== attempt) return;
    let bridge: InstalledBridge;
    try {
      bridge = this.deps.installBridge(client);
    } catch (err) {
      this.move(failed(socket, err));
      client.close();
      return;
    }
    this.move({
      kind: "connected",
      link: { socket, client, bridge },
      firehose: null,
    });
    client.on("exit", ({ reason }) => this.lost(client, reason));
  }

  /**
   * tmux ended `client`, a client that connected: an attaching client's end
   * is `whenReady`'s, which fails the attach with it. A client the host has
   * since let go of ends with nothing left to do.
   */
  private lost(client: TmuxClient, reason: string | undefined): void {
    const c = this.connection;
    if (c.kind !== "connected" || c.link.client !== client) return;
    const why = `tmux connection ended: ${reason ?? "no reason given"}`;
    this.move({ kind: "ended", link: c.link, reason: why });
    console.warn(`[electron] ${why}`);
    if (c.firehose !== null) {
      c.firehose.stop();
      this.deps.page.firehoseEnded(why);
    }
  }

  private release(c: Connection): void {
    switch (c.kind) {
      case "connecting":
        // Its `whenReady` rejects, and the attach finds its token gone.
        c.client.close();
        return;
      case "connected":
        c.firehose?.stop();
        releaseLink(c.link);
        return;
      case "ended":
        releaseLink(c.link);
        return;
      case "failed":
      case "shut-down":
        return;
    }
  }
}

/** A failed attach, logged as it is recorded. */
function failed(socket: string, err: unknown): Connection {
  const error = describeError(err);
  console.error(`[electron] socket "${socket}": ${error}`);
  return { kind: "failed", socket, error };
}

function viewOf(c: Connection): HostConnection {
  switch (c.kind) {
    case "connecting":
      return { kind: "connecting", socket: c.socket };
    case "connected":
      return { kind: "connected", socket: c.link.socket };
    default:
      return { kind: "disconnected", socket: socketOf(c), reason: reasonOf(c) };
  }
}

function socketOf(c: Connection): string {
  return c.kind === "connected" || c.kind === "ended"
    ? c.link.socket
    : c.socket;
}

function releaseLink(link: Link): void {
  link.bridge.dispose();
  link.client.close();
}

/** Why there is no connected client, for a message. */
function reasonOf(c: Connection): string {
  switch (c.kind) {
    case "connecting":
      return `still connecting to socket "${c.socket}"`;
    case "connected":
      return `connected to socket "${c.link.socket}"`;
    case "ended":
      return c.reason;
    case "failed":
      return c.error;
    case "shut-down":
      return "the app is quitting";
  }
}

/**
 * A socket name as the page sends it: a file name in tmux's socket directory.
 * [LAW:parse-dont-validate] The page is untrusted, and `tmux -L` joins the
 * name to that directory, so a path is refused here, before tmux sees it.
 */
export function parseSocketName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value === "." ||
    value === ".." ||
    value.includes("/")
  ) {
    throw new Error("demo:switch-socket: the name must be a socket file name");
  }
  return value;
}

/**
 * Each invoke the page makes, answered by the host, by `DemoIpc` method.
 * [LAW:one-source-of-truth] A handler answers with what the page's method
 * resolves with, read off `DemoIpc` itself.
 */
export type InvokeHandlers = {
  readonly [K in DemoInvoke]: (
    ...args: unknown[]
  ) => ReturnType<DemoIpc[K]> | Awaited<ReturnType<DemoIpc[K]>>;
};

/**
 * The host's answer to each `demo:*` invoke. [LAW:one-source-of-truth] Keyed
 * by `DEMO_INVOKE`, so every channel has exactly one handler.
 */
export function invokeHandlers(host: DemoHost): InvokeHandlers {
  return {
    listSockets: () => host.listSockets(),
    hostConnection: () => host.view(),
    switchSocket: (name) => host.switchTo(parseSocketName(name)),
    startFirehose: () => host.startFirehose(),
    stopFirehose: () => host.stopFirehose(),
    copilotSuggest: (payload) => host.copilotSuggest(payload),
  };
}

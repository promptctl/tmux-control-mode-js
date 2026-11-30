// examples/web-multiplexer/server/control-client.ts
// One source of truth for the demo server's DEDICATED tmux control clients: the
// mirror's output tap and the collaborative input injector each own one for as
// long as the bridge runs, and tmux may restart under them in that time.
//
// THE COLD-START RACE (see tmux-showcase-bhx.14): the FIRST command issued on a
// freshly spawned `tmux -C` client can race the control-mode handshake — it may
// be written before tmux is ready to correlate it. Every command therefore goes
// to a client `ready()` has handed out, and `ready()` hands one out only once it
// has settled. [LAW:one-source-of-truth] [LAW:no-ambient-temporal-coupling] the
// "settled before first command" ordering has a single, named owner.
//
// THE CONNECTION'S LIFETIME: a client whose connection ends is dropped, and a
// `ready()` after the respawn delay spawns a fresh one, so the owner recovers
// when tmux comes back instead of holding a dead client until the bridge
// restarts. [LAW:single-enforcer] The end of a connection is reported here,
// once; the commands it took with it are not reported again
// (`detached-failure.ts`).

import {
  TmuxClient,
  TransportClosedError,
  spawnTmux,
  type ConnectionState,
} from "@promptctl/tmux-control-mode-js";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";
import { demoAttachArgs } from "./tmux-target.js";

/** Start a control client. Injectable so tests can run one over a fake transport. */
export type SpawnControlClient = () => TmuxClient;

/** A `tmux -C` client against the demo's target server. */
export const spawnDemoClient: SpawnControlClient = () =>
  new TmuxClient(spawnTmux(demoAttachArgs()));

/**
 * How long an ended connection stands before `ready()` spawns again: with tmux
 * down, a collaborator holding a key would otherwise fork a `tmux -C` and log
 * its failure per keystroke.
 */
const RESPAWN_DELAY_MS = 1000;

/** How long tmux has to answer a client's startup before the client is let go. */
export const STARTUP_DEADLINE_MS = 10_000;

interface Live {
  readonly kind: "live";
  readonly client: TmuxClient;
  readonly ready: Promise<TmuxClient>;
}

interface Ended {
  readonly kind: "ended";
  readonly error: TransportClosedError;
  readonly at: number;
}

export class DedicatedControlClient {
  private slot: Live | Ended | null = null;
  private closed = false;

  /**
   * `label` prefixes the warning logged when tmux ends the connection under a
   * live owner; `onLost` is how the owner drops whatever it built on that
   * connection.
   */
  constructor(
    private readonly label: string,
    private readonly onLost: () => void,
    private readonly spawn: SpawnControlClient,
    private readonly clock: Clock = SYSTEM_CLOCK,
  ) {}

  /**
   * The live client once it is ready for commands, spawning one if there is
   * none. Rejects with `TransportClosedError` if the connection ends before it
   * is ready, within `RESPAWN_DELAY_MS` of the last one ending, or once this
   * owner has closed.
   */
  ready(): Promise<TmuxClient> {
    if (this.closed) return Promise.reject(new TransportClosedError(undefined));
    const slot = this.slot;
    if (slot?.kind === "live") return slot.ready;
    if (slot !== null && this.clock.now() - slot.at < RESPAWN_DELAY_MS) {
      return Promise.reject(slot.error);
    }
    return this.connect();
  }

  /** Whether `client` is the live one: the client `ready()` hands out now. */
  isLive(client: TmuxClient): boolean {
    return this.slot?.kind === "live" && this.slot.client === client;
  }

  /** Close the live client for good; `ready()` refuses from now on. */
  close(): void {
    this.closed = true;
    const slot = this.slot;
    this.slot = null;
    if (slot?.kind === "live") slot.client.close();
  }

  // [LAW:single-enforcer] Two facts end a live client, each heard once:
  //   `whenReady` settles its startup, and `exit` ends it after.
  private connect(): Promise<TmuxClient> {
    let client: TmuxClient;
    try {
      client = this.spawn();
    } catch (err) {
      // [LAW:no-silent-failure] A spawn that throws is an ending like any
      //   other: logged once, and `ready()` rejects rather than throws.
      const error = new TransportClosedError(describe(err));
      this.slot = { kind: "ended", error, at: this.clock.now() };
      console.warn(`${this.label} tmux did not start: ${describe(err)}`);
      return Promise.reject(error);
    }
    const ready = whenReady(client, this.clock);
    this.slot = { kind: "live", client, ready };
    client.on("exit", ({ reason }) =>
      this.end(client, new TransportClosedError(reason)),
    );
    ready.catch((err: unknown) =>
      this.end(
        client,
        err instanceof TransportClosedError
          ? err
          : new TransportClosedError(describe(err)),
      ),
    );
    return ready;
  }

  /** The live `client`'s connection has ended, as `error` tells. */
  private end(client: TmuxClient, error: TransportClosedError): void {
    // Our own `close()`, or an earlier ending, has already let go of it.
    if (!this.isLive(client)) return;
    this.slot = { kind: "ended", error, at: this.clock.now() };
    // `exit` can come on tmux's `%exit` line, before the transport closes,
    // and a startup past its deadline has not closed at all: release the
    // child rather than leave it to tmux.
    client.close();
    console.warn(
      `${this.label} tmux connection ended: ${error.reason ?? "no reason given"}`,
    );
    this.onLost();
  }
}

/**
 * `client` once it is ready for commands. Rejects with `TransportClosedError`
 * if its connection ends first, or if tmux has not answered its startup
 * within `STARTUP_DEADLINE_MS`; the caller then closes it.
 * [LAW:single-enforcer] The one definition of "settled" for every client the
 * demo spawns (see THE COLD-START RACE).
 */
export function whenReady(
  client: TmuxClient,
  clock: Clock = SYSTEM_CLOCK,
): Promise<TmuxClient> {
  return new Promise<TmuxClient>((resolve, reject) => {
    const onState = ({ state }: { state: ConnectionState }): void => {
      if (state.status === "ready") settle(() => resolve(client));
    };
    const onExit = ({ reason }: { reason?: string }): void =>
      settle(() => reject(new TransportClosedError(reason)));
    const cancelDeadline = clock.after(STARTUP_DEADLINE_MS, () =>
      settle(() =>
        reject(
          new TransportClosedError(
            `tmux did not answer its startup within ${STARTUP_DEADLINE_MS / 1000}s`,
          ),
        ),
      ),
    );
    function settle(outcome: () => void): void {
      cancelDeadline();
      client.off("connection-state", onState);
      client.off("exit", onExit);
      outcome();
    }
    client.on("connection-state", onState);
    client.on("exit", onExit);
    // [LAW:no-ambient-temporal-coupling] Read, then follow: a client already
    //   settled when handed over is answered now. TmuxClient's closed state
    //   keeps no cause, so an ending heard only that way carries none.
    const state = client.connectionState;
    if (state.status === "ready") settle(() => resolve(client));
    else if (state.status === "closed") {
      settle(() => reject(new TransportClosedError(undefined)));
    }
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

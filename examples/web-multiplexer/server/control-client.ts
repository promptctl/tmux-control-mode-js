// examples/web-multiplexer/server/control-client.ts
// One source of truth for the demo server's DEDICATED tmux control clients: the
// mirror's output tap, the collaborative input injector and the firehose
// endpoint each own one for as long as the bridge runs, and tmux may restart
// under them in that time.
//
// TmuxClient.waitForStartup owns the handshake. The demo owns how long
// to wait and when to replace an ended connection.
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
} from "@promptctl/tmux-control-mode-js/protocol";
import { spawnTmux } from "@promptctl/tmux-control-mode-js/transport";
import { SYSTEM_CLOCK, type Clock } from "../shared/clock.js";
import { describeError } from "../shared/describe-error.js";
import { demoAttachArgs } from "./tmux-target.js";

/** Start a control client. Injectable so tests can run one over a fake transport. */
export type SpawnControlClient = () => TmuxClient;

/** A `tmux -C` client against the demo's target server. */
export function spawnDemoClient(socket?: string): TmuxClient {
  return new TmuxClient(spawnTmux(demoAttachArgs(socket)));
}

/**
 * How long an ended connection stands before `ready()` spawns again: with tmux
 * down, a collaborator holding a key would otherwise fork a `tmux -C` and log
 * its failure per keystroke.
 */
const RESPAWN_DELAY_MS = 1000;

/** How long tmux has to answer a client's startup before the client is let go. */
export const STARTUP_DEADLINE_MS = 10_000;

interface Idle {
  readonly kind: "idle";
}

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

/** The owner has closed for good: `ready()` refuses from now on. */
interface Closed {
  readonly kind: "closed";
}

const OWNER_CLOSED = "the demo server closed it";

export class DedicatedControlClient {
  // [LAW:types-are-the-program] One slot: a closed owner holds no client.
  private slot: Idle | Live | Ended | Closed = { kind: "idle" };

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
    const slot = this.slot;
    switch (slot.kind) {
      case "closed":
        return Promise.reject(new TransportClosedError(OWNER_CLOSED));
      case "live":
        return slot.ready;
      case "ended":
        if (this.clock.now() - slot.at < RESPAWN_DELAY_MS) {
          return Promise.reject(slot.error);
        }
        return this.connect();
      case "idle":
        return this.connect();
    }
  }

  /** Whether `client` is the live one: the client `ready()` hands out now. */
  isLive(client: TmuxClient): boolean {
    return this.slot.kind === "live" && this.slot.client === client;
  }

  /** Close the live client for good; `ready()` refuses from now on. */
  close(): void {
    const slot = this.slot;
    this.slot = { kind: "closed" };
    if (slot.kind === "live") slot.client.close();
  }

  private connect(): Promise<TmuxClient> {
    let client: TmuxClient;
    try {
      client = this.spawn();
    } catch (err) {
      // [LAW:no-silent-failure] A spawn that throws is an ending like any
      //   other: logged once, and `ready()` rejects rather than throws.
      const error = new TransportClosedError(describeError(err));
      this.slot = { kind: "ended", error, at: this.clock.now() };
      console.warn(`${this.label} tmux did not start: ${error.reason}`);
      return Promise.reject(error);
    }
    const ready = startupFailure(client, this.clock).then((failure) => {
      const reason = failure ?? exitReason(client);
      if (reason !== undefined) {
        const error = new TransportClosedError(reason);
        this.end(client, error);
        throw error;
      }
      // [LAW:single-enforcer] Startup owns early exits. Only a successful
      // handoff starts watching for the loss of a live client.
      client.on("exit", ({ reason }) =>
        this.end(client, new TransportClosedError(reason)),
      );
      return client;
    });
    this.slot = { kind: "live", client, ready };
    return ready;
  }

  /**
   * The live `client`'s connection has ended, as `error` tells.
   * [LAW:single-enforcer] Startup failures and later exits both start the
   * same respawn delay.
   */
  private end(client: TmuxClient, error: TransportClosedError): void {
    // Our own `close()` may already have let go of it.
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

// [LAW:no-ambient-temporal-coupling] Recheck at the point of handoff.
// A successful startup cannot promise that the connection stayed open.
function exitReason(client: TmuxClient): string | undefined {
  const state = client.startupState;
  return state.status === "ended"
    ? (state.reason ?? "tmux ended the connection with no reason given")
    : undefined;
}

export async function whenReady(
  client: TmuxClient,
  clock: Clock = SYSTEM_CLOCK,
): Promise<TmuxClient> {
  const reason = (await startupFailure(client, clock)) ?? exitReason(client);
  if (reason !== undefined) {
    client.close();
    throw new Error(`tmux did not attach: ${reason}`);
  }
  return client;
}

async function startupFailure(
  client: TmuxClient,
  clock: Clock,
): Promise<string | undefined> {
  const deadline = new AbortController();
  const cancel = clock.after(STARTUP_DEADLINE_MS, () =>
    deadline.abort(
      new Error(
        `tmux did not answer its startup within ${STARTUP_DEADLINE_MS / 1000}s`,
      ),
    ),
  );
  try {
    await client.waitForStartup(deadline.signal);
    return undefined;
  } catch (err) {
    return describeError(err);
  } finally {
    cancel();
  }
}

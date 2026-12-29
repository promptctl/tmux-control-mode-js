import type { ClientSizeClaim, TmuxClient } from "../../client.js";
import type { TmuxEventMap } from "../../emitter.js";
import { isConnectionGone, isLiveSendRefusal } from "../../errors.js";
import type { Grid } from "../engine/terminal-sink.js";
import { windowNumber, type WindowId } from "../ids.js";
import type { SizeClaim } from "./solve.js";

type SizedConnection = Pick<
  TmuxClient,
  "claimSize" | "connectionState" | "on" | "off"
>;

export interface ClientSizeDeclarerOptions {
  readonly connection: SizedConnection;
  readonly windowId: WindowId;
  /** A size command tmux refused. A lost connection is not one. */
  readonly onError: (cause: unknown, retry?: () => Promise<void>) => void;
}

type Held =
  | { readonly claim: ClientSizeClaim; accepted: Grid | undefined }
  | { readonly claim: ClientSizeClaim; readonly releasing: true };

interface Peer {
  held?: Held;
  pending?: Promise<void>;
}

export class ClientSizeDeclarer {
  private readonly connection: SizedConnection;
  private readonly window: number;
  private readonly onError: (
    cause: unknown,
    retry?: () => Promise<void>,
  ) => void;
  private wanted: SizeClaim = { kind: "hold" };
  private peer: Peer = {};
  private disposal: Promise<void> | undefined;

  private readonly onConnectionState = (
    ev: TmuxEventMap["connection-state"],
  ): void => {
    // [LAW:no-ambient-temporal-coupling] A new peer claims independently.
    // The departed peer's delayed replies cannot affect its deduplication.
    if (ev.state.status !== "ready") this.peer = {};
  };

  constructor(opts: ClientSizeDeclarerOptions) {
    this.connection = opts.connection;
    this.window = windowNumber(opts.windowId);
    this.onError = opts.onError;
    this.connection.on("connection-state", this.onConnectionState);
  }

  apply(claim: SizeClaim): Promise<void> {
    this.wanted = claim;
    return this.pump(this.peer);
  }

  /** Withdraw this terminal's overall and per-window sizes. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    this.connection.off("connection-state", this.onConnectionState);
    const held = this.peer.held;
    this.disposal =
      held === undefined
        ? Promise.resolve()
        : this.releaseOnDispose(held.claim);
    return this.disposal;
  }

  private async releaseOnDispose(claim: ClientSizeClaim): Promise<void> {
    const { connection } = this;
    const retry = async (): Promise<void> => {
      try {
        await claim.release();
      } catch (error) {
        if (!gone(error, connection)) throw error;
      }
    };
    try {
      await retry();
    } catch (error) {
      this.onError(error);
      try {
        await retry();
      } catch (error) {
        // The caller can retry the same withdrawal after the terminal is gone.
        this.onError(error, retry);
      }
    }
  }

  private pump(peer: Peer): Promise<void> {
    if (
      this.disposal !== undefined ||
      this.connection.connectionState.status !== "ready"
    ) {
      return Promise.resolve();
    }
    if (peer.pending !== undefined) return peer.pending;
    const wanted = this.wanted;
    const effect = this.next(peer, wanted);
    if (effect === undefined) return Promise.resolve();

    // [LAW:single-enforcer] Only this terminal's frames are coalesced. The
    // client owns precedence and shares accepted effects across terminals.
    peer.pending = effect.then(
      () => this.settled(peer, true),
      (error: unknown) => {
        if (
          this.peer === peer &&
          this.disposal === undefined &&
          !gone(error, this.connection)
        ) {
          this.onError(error);
        }
        return this.settled(peer, this.wanted !== wanted);
      },
    );
    return peer.pending;
  }

  private settled(peer: Peer, advance: boolean): Promise<void> | undefined {
    delete peer.pending;
    if (this.peer === peer && advance) return this.pump(peer);
  }

  private next(peer: Peer, wanted: SizeClaim): Promise<unknown> | undefined {
    if (wanted.kind === "hold") return;
    const held = peer.held;
    if (
      wanted.kind === "release" ||
      (held !== undefined && "releasing" in held)
    ) {
      if (held === undefined) return;
      peer.held = { claim: held.claim, releasing: true };
      return held.claim.release().then(() => {
        delete peer.held;
      });
    }
    const { cols, rows } = wanted.grid;
    const active = held ?? {
      claim: this.connection.claimSize(),
      accepted: undefined,
    };
    if (active.accepted?.cols === cols && active.accepted.rows === rows) return;
    peer.held = active;
    active.accepted = undefined;
    return active.claim.setTerminalSize(this.window, cols, rows).then(() => {
      active.accepted = wanted.grid;
    });
  }
}

function gone(error: unknown, connection: SizedConnection): boolean {
  return (
    isConnectionGone(error) &&
    !isLiveSendRefusal(error, connection.connectionState)
  );
}

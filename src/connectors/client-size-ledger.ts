// [LAW:one-source-of-truth] The client owns all sizing decisions. This
// peer's entry only tracks the claim handles it must eventually release.
import type { TmuxClient } from "../client.js";
import type { ClientSizeClaim, ClientSizeSurface } from "../client-size.js";
import { isConnectionGone, isLiveSendRefusal } from "../errors.js";
import { emptyKeysResponse, type CommandResponse } from "../protocol/types.js";
import { BridgeError } from "./errors.js";
import type { SizeClaimOperation } from "./rpc.js";

export class PeerSizes implements ClientSizeSurface {
  private readonly defaultClaim: ClientSizeClaim;
  private readonly scoped = new Map<number, ClientSizeClaim>();
  private disposal: Promise<void> | undefined;

  constructor(
    private readonly client: Pick<TmuxClient, "claimSize" | "connectionState">,
  ) {
    this.defaultClaim = client.claimSize();
  }

  async setSize(width: number, height: number): Promise<CommandResponse> {
    this.assertLive();
    return this.defaultClaim.setSize(width, height);
  }

  async setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse> {
    this.assertLive();
    return this.defaultClaim.setWindowSize(windowId, width, height);
  }

  async clearWindowSize(windowId: number): Promise<CommandResponse> {
    this.assertLive();
    return this.defaultClaim.clearWindowSize(windowId);
  }

  async dispatch(
    id: number,
    operation: SizeClaimOperation,
  ): Promise<CommandResponse> {
    this.assertLive();
    const claim = this.scoped.get(id);
    if (operation[0] === "release") {
      if (claim === undefined) return emptyKeysResponse();
      const response = await claim.release();
      this.scoped.delete(id);
      return response;
    }

    const scoped = claim ?? this.client.claimSize();
    if (claim === undefined) this.scoped.set(id, scoped);
    switch (operation[0]) {
      case "setSize":
        return scoped.setSize(operation[1], operation[2]);
      case "setWindowSize":
        return scoped.setWindowSize(operation[1], operation[2], operation[3]);
      case "setTerminalSize":
        return scoped.setTerminalSize(operation[1], operation[2], operation[3]);
      case "clearWindowSize":
        return scoped.clearWindowSize(operation[1]);
    }
  }

  /** End participation immediately, then reconcile the surviving effects. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    const claims = [this.defaultClaim, ...this.scoped.values()];
    this.scoped.clear();
    // [LAW:no-ambient-temporal-coupling] Calling every release before an
    // await withdraws the whole peer. No cleanup can select its other claim.
    this.disposal = Promise.allSettled(
      claims.map((claim) => this.releaseOnDeparture(claim)),
    ).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `peer size cleanup failed: ${failures.map(String).join("; ")}`,
        );
      }
    });
    return this.disposal;
  }

  private assertLive(): void {
    if (this.disposal !== undefined) {
      throw new BridgeError("BRIDGE_CLOSED", "peer's size claims are closed");
    }
  }

  private async releaseOnDeparture(claim: ClientSizeClaim): Promise<void> {
    try {
      await claim.release();
    } catch (error) {
      if (this.gone(error)) return;
      try {
        await claim.release();
      } catch (retry) {
        if (!this.gone(retry)) {
          throw new AggregateError(
            [error, retry],
            `${String(error)}; retry failed: ${String(retry)}`,
            { cause: retry },
          );
        }
      }
      throw error;
    }
  }

  private gone(error: unknown): boolean {
    return (
      isConnectionGone(error) &&
      !isLiveSendRefusal(error, this.client.connectionState)
    );
  }
}

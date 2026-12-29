import type { TmuxClient } from "../client.js";
import { releaseCrossSessionLayout } from "../cross-session-layout.js";

export interface PeerLayoutCoverageDeps {
  readonly client: Pick<
    TmuxClient,
    | "enableCrossSessionLayoutChange"
    | "disableCrossSessionLayoutChange"
    | typeof releaseCrossSessionLayout
  >;
  readonly assertLive: () => void;
}

// [LAW:one-source-of-truth] Belongs to one entry in the bridge roster. Each
// peer's nested holds share one reference on the client's relay.
export class PeerLayoutCoverage {
  private count = 0;
  private enabling = false;
  private queue = Promise.resolve();

  constructor(private readonly deps: PeerLayoutCoverageDeps) {}

  get receivesEvents(): boolean {
    // A first coverage report can arrive before enable's reply.
    return this.enabling || this.count > 0;
  }

  enable(): Promise<void> {
    return this.serialize(async () => {
      this.deps.assertLive();
      if (this.count === 0) {
        this.enabling = true;
        try {
          await this.deps.client.enableCrossSessionLayoutChange();
        } finally {
          this.enabling = false;
        }
      }
      this.count += 1;
      this.deps.assertLive();
    });
  }

  disable(): Promise<void> {
    return this.serialize(async () => {
      this.deps.assertLive();
      if (this.count === 0) return;
      if (this.count === 1) {
        await this.deps.client.disableCrossSessionLayoutChange();
      }
      this.count -= 1;
      this.deps.assertLive();
    });
  }

  dispose(): Promise<void> {
    return this.serialize(async () => {
      if (this.count === 0) return;
      this.count = 0;
      await this.deps.client[releaseCrossSessionLayout]();
    });
  }

  private serialize(step: () => Promise<void>): Promise<void> {
    const run = this.queue.then(step);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

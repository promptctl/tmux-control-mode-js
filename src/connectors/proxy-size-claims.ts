import type { ClientSizeClaim } from "../client-size.js";
import { emptyKeysResponse, type CommandResponse } from "../protocol/types.js";
import { BridgeError } from "./errors.js";
import type { SizeClaimOperation } from "./rpc.js";

/** [LAW:single-enforcer] Both proxies use the same peer-scoped claim handles. */
export class ProxySizeClaims {
  private nextId = 0;
  private peer = {};

  constructor(
    private readonly active: () => boolean,
    private readonly send: (
      id: number,
      operation: SizeClaimOperation,
    ) => Promise<CommandResponse>,
  ) {}

  retire(): void {
    this.peer = {};
  }

  claim(): ClientSizeClaim {
    const id = ++this.nextId;
    const peer = this.peer;
    let sent = false;
    let released = false;
    let releasing: Promise<CommandResponse> | undefined;
    const pending = new Set<Promise<CommandResponse>>();
    const change = (
      operation: SizeClaimOperation,
    ): Promise<CommandResponse> => {
      if (released)
        return Promise.reject(new Error("the size claim was released"));
      // An old handle cannot acquire a claim on a replacement connection.
      if (peer !== this.peer || !this.active()) {
        return Promise.reject(
          new BridgeError("BRIDGE_CLOSED", "size claim's peer is gone"),
        );
      }
      sent = true;
      const result = this.send(id, operation);
      pending.add(result);
      const settled = (): void => {
        pending.delete(result);
      };
      void result.then(settled, settled);
      return result;
    };
    const sendRelease = (): Promise<CommandResponse> => {
      if (!sent || peer !== this.peer || !this.active())
        return Promise.resolve(emptyKeysResponse());
      return this.send(id, ["release"]).then((response) => {
        sent = false;
        return response;
      });
    };
    return {
      setSize: (width, height) => change(["setSize", width, height]),
      setWindowSize: (windowId, width, height) =>
        change(["setWindowSize", windowId, width, height]),
      setTerminalSize: (windowId, width, height) =>
        change(["setTerminalSize", windowId, width, height]),
      clearWindowSize: (windowId) => change(["clearWindowSize", windowId]),
      release: () => {
        released = true;
        if (releasing !== undefined) return releasing;
        // [LAW:no-ambient-temporal-coupling] A proxy edit may still occupy
        // the bridge's last admission slot. Wait only for this claim's edits.
        const result =
          pending.size === 0
            ? sendRelease()
            : Promise.allSettled(pending).then(sendRelease);
        releasing = result.finally(() => {
          releasing = undefined;
        });
        return releasing;
      },
    };
  }
}

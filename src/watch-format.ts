import type { SubscriptionSurface, TmuxConnection } from "./client.js";
import type { ConnectionState } from "./connection-state.js";
import type { TmuxEventMap } from "./emitter.js";
import { asError, isAlreadyUnsubscribed } from "./errors.js";
import { latin1ToText } from "./protocol/byte-codec.js";
import { uniqueToken } from "./token.js";

export type FormatState =
  | {
      readonly status: "waiting";
      readonly state: Exclude<ConnectionState, { status: "ready" }>;
    }
  | { readonly status: "ready" }
  | {
      readonly status: "value";
      readonly value: string;
      readonly report: TmuxEventMap["subscription-changed"];
    }
  | { readonly status: "error"; readonly error: Error };

export interface Watch {
  /** Stops local delivery immediately. Rejects if remote cleanup fails. */
  dispose(): Promise<void>;
}

/** Observe a tmux format across ready lifetimes of a borrowed connection. */
export function watchFormat(
  client: TmuxConnection & SubscriptionSurface,
  { what, format }: { readonly what: string; readonly format: string },
  listener: (state: FormatState) => void,
): Watch {
  // [LAW:one-source-of-truth] A wire name identifies one registration,
  // including while its acknowledgement is pending. Never reuse it on reconnect.
  let active: string | undefined;
  let reported = false;
  let disposal: Promise<void> | undefined;
  const report = (event: TmuxEventMap["subscription-changed"]) => {
    if (event.name !== active) return;
    reported = true;
    listener({
      status: "value",
      value: latin1ToText(event.value),
      report: event,
    });
  };
  async function register(name: string) {
    try {
      await client.subscribeRaw(name, what, format);
    } catch (error) {
      if (active === name) listener({ status: "error", error: asError(error) });
      return;
    }
    if (active === name && !reported) listener({ status: "ready" });
  }
  const transition = ({ state }: TmuxEventMap["connection-state"]) => {
    if (disposal) return;
    if (state.status !== "ready") {
      active = undefined;
      listener({ status: "waiting", state });
    } else if (active === undefined) {
      reported = false;
      active = "watch" + uniqueToken();
      void register(active);
    }
  };
  async function release(name: string | undefined) {
    if (name === undefined) return;
    try {
      await client.unsubscribe(name);
    } catch (error) {
      if (!isAlreadyUnsubscribed(error)) throw error;
    }
  }
  client.on("subscription-changed", report);
  client.on("connection-state", transition);
  transition({ type: "connection-state", state: client.connectionState });
  return {
    dispose() {
      if (disposal) return disposal;
      client.off("connection-state", transition);
      client.off("subscription-changed", report);
      const name = active;
      active = undefined;
      disposal = release(name);
      return disposal;
    },
  };
}

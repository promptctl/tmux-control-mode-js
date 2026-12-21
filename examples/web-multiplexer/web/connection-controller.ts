import { makeAutoObservable } from "mobx";
import type { ConnectionState } from "@promptctl/tmux-control-mode-js/protocol";
import type { TmuxBridge } from "./bridge.ts";
export class ConnectionController {
  // [LAW:one-source-of-truth] The library's ConnectionState, as the bridge
  // reports it: the closed reason and a refusal's error reach the UI whole.
  // The bridge replays its state on subscribe; until then nothing has been
  // opened, which the library spells `connecting`.
  private _connectionState: ConnectionState = { status: "connecting" };

  constructor(private readonly client: TmuxBridge) {
    makeAutoObservable<this, "client">(this, { client: false });
  }

  get connectionState(): ConnectionState {
    return this._connectionState;
  }

  // The bridge's connect() is idempotent while a connection is live.
  connect(): void {
    this.client.connect();
  }

  disconnect(): void {
    this.client.disconnect();
  }

  onStateChange(s: ConnectionState): void {
    this._connectionState = s;
  }

  get statusColor(): string {
    const status = this._connectionState.status;
    return status === "ready"
      ? "teal"
      : status === "reconnecting"
        ? "yellow"
        : status === "closed"
          ? "red"
          : "gray";
  }
}

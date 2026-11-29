// src/mobx/seam.ts
// The connection the model's screens draw over: its client, with each pane
// subscription tmux holds and each pane output sink recorded.

import { observable, runInAction } from "mobx";
import type { TmuxClient } from "../client.js";
import type { ConnectionState } from "../connection-state.js";
import type { EmitterMessage, TmuxEventMap } from "../emitter.js";
import type { AttachOptions, BytesSink } from "../pane-output.js";
import type { CommandResponse } from "../protocol/types.js";
import { parseUint } from "../protocol/uint.js";
import type { TerminalConnection } from "../window-terminal/engine/pane-stream.js";

/** One subscription held open on the server, and the ids it reads. */
export interface HeldSubscription {
  readonly name: string;
  readonly ids: readonly number[];
}

// A pane's subscription target, `%N`, as the pane's id.
function paneTarget(what: string): number {
  const id = what.startsWith("%") ? parseUint(what.slice(1)) : undefined;
  if (id === undefined) {
    throw new RangeError(`a screen subscribes to a pane, not ${what}`);
  }
  return id;
}

/**
 * The model's client, as a screen's PaneStream uses it. Every subscription
 * is recorded once tmux answers it, and every pane output sink while it is
 * attached.
 */
// [LAW:single-enforcer] The one record of what the screens hold on the
//   server: what tmux answered for each subscription, and each attachment.
export class Seam implements TerminalConnection {
  private readonly held = observable.map<string, readonly number[]>(undefined, {
    deep: false,
  });
  private readonly attached = observable.set<{ readonly paneId: number }>(
    undefined,
    { deep: false },
  );

  constructor(private readonly client: TmuxClient) {}

  /** The subscriptions tmux holds for the screens. */
  get subscriptions(): readonly HeldSubscription[] {
    return [...this.held].map(([name, ids]) => ({ name, ids }));
  }

  /** The panes whose output a screen receives, ascending. */
  get panes(): readonly number[] {
    const panes = new Set([...this.attached].map(({ paneId }) => paneId));
    return [...panes].sort((a, b) => a - b);
  }

  get connectionState(): ConnectionState {
    return this.client.connectionState;
  }

  execute(command: string): Promise<CommandResponse> {
    return this.client.execute(command);
  }

  on<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  on(event: "*", handler: (ev: EmitterMessage) => void): void;
  on(event: string, handler: (ev: never) => void): void {
    this.client.on(event as "*", handler as (ev: EmitterMessage) => void);
  }

  off<K extends keyof TmuxEventMap>(
    event: K,
    handler: (ev: TmuxEventMap[K]) => void,
  ): void;
  off(event: "*", handler: (ev: EmitterMessage) => void): void;
  off(event: string, handler: (ev: never) => void): void {
    this.client.off(event as "*", handler as (ev: EmitterMessage) => void);
  }

  /** @throws RangeError for a sink of anything but one pane. */
  attachBytesSink(sink: BytesSink, options?: AttachOptions): () => void {
    const scope = options?.scope;
    if (scope?.kind !== "pane") {
      throw new RangeError("a screen's sink receives one pane's output");
    }
    const detach = this.client.attachBytesSink(sink, options);
    const attachment = { paneId: scope.paneId };
    runInAction(() => this.attached.add(attachment));
    // The core's detach runs once, with the attachment's end.
    return () => {
      if (runInAction(() => this.attached.delete(attachment))) detach();
    };
  }

  /** @throws RangeError for a target that is not one pane. */
  subscribeRaw(
    name: string,
    what: string,
    format: string,
  ): Promise<CommandResponse> {
    const paneId = paneTarget(what);
    return this.client.subscribeRaw(name, what, format).then((response) => {
      runInAction(() => this.held.set(name, [paneId]));
      return response;
    });
  }

  unsubscribe(name: string): Promise<CommandResponse> {
    return this.client.unsubscribe(name).then((response) => {
      runInAction(() => this.held.delete(name));
      return response;
    });
  }

  setSize(width: number, height: number): Promise<CommandResponse> {
    return this.client.setSize(width, height);
  }

  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse> {
    return this.client.setWindowSize(windowId, width, height);
  }

  clearWindowSize(windowId: number): Promise<CommandResponse> {
    return this.client.clearWindowSize(windowId);
  }
}

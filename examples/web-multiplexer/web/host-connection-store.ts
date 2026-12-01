// examples/web-multiplexer/web/host-connection-store.ts
// Main's tmux connection, as the Electron page shows it.
//
// [LAW:single-enforcer] The page's one copy of main's connection, followed
//   from main's pushes. Built once per page load (./page-root.ts).

import { makeAutoObservable, observable } from "mobx";
import type { DemoIpc, HostConnection } from "./demo-ipc.ts";
import { describeError } from "../shared/describe-error.ts";

export class HostConnectionStore {
  /** Main's connection as it last told the page; null until it first does. */
  connection: HostConnection | null = null;

  /** `ipc` is main's demo surface, which also lists and switches sockets. */
  constructor(
    readonly ipc: DemoIpc,
    reportError: (message: string) => void,
  ) {
    makeAutoObservable(this, { connection: observable.ref, ipc: false });
    ipc.onHostConnection((connection) => this.heard(connection));
    // [LAW:no-ambient-temporal-coupling] Follow, then read. Main pushes every
    //   move, so its last push is its connection now; the read fills only a
    //   store no push has reached yet. Whichever arrives first, the store
    //   ends on main's connection.
    ipc.hostConnection().then(
      (connection) => this.read(connection),
      // [LAW:no-silent-failure] The badge shows the page's own state until
      //   main pushes, and the error log says why.
      (err: unknown) => reportError(`main's connection: ${describeError(err)}`),
    );
  }

  private heard(connection: HostConnection): void {
    this.connection = connection;
  }

  private read(connection: HostConnection): void {
    this.connection ??= connection;
  }
}

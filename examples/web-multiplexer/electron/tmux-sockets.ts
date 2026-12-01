// examples/web-multiplexer/electron/tmux-sockets.ts
// The demo's tmux sockets: the live ones the picker offers, the session a
// socket is attached on, and the ones the demo created, which it kills on quit.
//
// Policy, in tmux's own terms:
//   - At launch, socket files whose server is dead are removed (`default`, the
//     user's primary, never is), so the picker can trust a directory listing
//     without probing each socket again.
//   - A socket the demo started a server on is the demo's: it kills that server
//     on quit. A server it found running is the user's, and stays.
//
// [LAW:no-shared-mutable-globals] The set of sockets the demo created has one
//   owner, this class; nothing else adds to it or reads it.
// [LAW:effects-at-boundaries] tmux and the socket directory are reached through
//   `SocketHost`, so this policy runs over a fake in tests.

import { describeError } from "../shared/describe-error.js";

/**
 * What one tmux command did: its output, or the exit status and stderr of a
 * tmux that ran and refused. A tmux that could not be run at all throws.
 */
export type TmuxResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      /** Null when a signal ended tmux. */
      readonly status: number | null;
      readonly stderr: string;
    };

/** tmux and its socket directory, as the policy reaches them. */
export interface SocketHost {
  /** Run `tmux -L <socket> ...args` once. */
  tmux(socket: string, args: readonly string[]): TmuxResult;
  /** Whether a tmux server answers on `socket`. */
  isAlive(socket: string): boolean;
  /** The file names in tmux's socket directory. */
  names(): readonly string[];
  /** Remove `socket`'s file from the socket directory; a missing one is no error. */
  removeFile(socket: string): void;
}

/** tmux's exit status for a command it ran and refused, a missing session or
 *  server included. */
const TMUX_REFUSED = 1;

/** The user's primary tmux server: the demo never removes or kills it. */
const DEFAULT_SOCKET = "default";

export class TmuxSockets {
  private readonly created = new Set<string>();

  constructor(private readonly host: SocketHost) {}

  /** Remove the files of sockets whose server is dead, `default` aside. */
  prune(): void {
    for (const socket of this.host.names()) {
      if (socket === DEFAULT_SOCKET || this.host.isAlive(socket)) continue;
      this.removeFile(socket);
    }
  }

  /** The sockets in tmux's socket directory: after `prune`, the live ones. */
  live(): readonly string[] {
    return this.host.names();
  }

  isAlive(socket: string): boolean {
    return this.host.isAlive(socket);
  }

  /**
   * Make `session` on `socket` if it is not there. A server the demo starts
   * here is the demo's to kill on quit.
   */
  ensureSession(socket: string, session: string): void {
    // Read before the session is made: whether the demo started the server
    // is this observation, not an inference after the fact.
    const serverWasAlive = this.host.isAlive(socket);
    const has = this.host.tmux(socket, ["has-session", "-t", session]);
    if (has.ok) return;
    if (has.status !== TMUX_REFUSED)
      throw tmuxFailed("has-session", socket, has);
    const made = this.host.tmux(socket, ["new-session", "-d", "-s", session]);
    if (!made.ok) throw tmuxFailed("new-session", socket, made);
    if (!serverWasAlive && socket !== DEFAULT_SOCKET) this.created.add(socket);
  }

  /**
   * The session to attach on `socket`, a live server: its first session, or,
   * on a server with none, one named after the socket that `ensureSession`
   * makes. A server that does not list its sessions fails the attach.
   */
  sessionToAttach(socket: string): string {
    const listed = this.host.tmux(socket, [
      "list-sessions",
      "-F",
      "#{session_name}",
    ]);
    if (!listed.ok) throw tmuxFailed("list-sessions", socket, listed);
    const [first = ""] = listed.stdout.split("\n");
    return first.trim() === "" ? socket : first.trim();
  }

  /** Kill the server on every socket the demo created, and remove its file. */
  killCreated(): void {
    for (const socket of this.created) {
      const killed = this.host.tmux(socket, ["kill-server"]);
      // [LAW:no-silent-failure] A server still alive after its kill keeps its
      //   socket file: removing it would strand a running server where
      //   nothing can reach it.
      if (this.host.isAlive(socket)) {
        console.error(
          `[electron] tmux on socket "${socket}" is still running after kill-server` +
            (killed.ok ? "" : `: ${killed.stderr.trim()}`),
        );
        continue;
      }
      // tmux removes its socket file on a clean exit; one that died without
      // doing so leaves the file behind.
      this.removeFile(socket);
    }
    this.created.clear();
  }

  private removeFile(socket: string): void {
    try {
      this.host.removeFile(socket);
    } catch (err) {
      // [LAW:no-silent-failure] One file that cannot go is reported, and the
      //   rest of the sweep goes on: a stale file costs a dead picker entry.
      console.warn(
        `[electron] could not remove tmux socket "${socket}": ${describeError(err)}`,
      );
    }
  }
}

function tmuxFailed(
  command: string,
  socket: string,
  result: Extract<TmuxResult, { ok: false }>,
): Error {
  const status =
    result.status === null ? "a signal" : `status ${result.status}`;
  return new Error(
    `tmux ${command} on socket "${socket}" ended with ${status}: ${result.stderr.trim()}`,
  );
}

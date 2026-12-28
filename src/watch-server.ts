// src/watch-server.ts
// Spawn arguments and client options for a connection that watches a whole
// tmux server without disturbing it — tmux-server-events-6sp.s3u, 6sp.6fc.

import { spawnTmux, type SpawnOptions } from "./transport/index.js";
import { spawnEnvironment, spawnTmuxIn } from "./transport/spawn.js";
import {
  bindOrigin,
  type FromWatcher,
  type PreviewTarget,
} from "./pane-origin.js";
import { getServerPid } from "./commands/index.js";
import { requireUnicode } from "./protocol/encoder.js";
import { sessionIdOf } from "./protocol/targets.js";
import { TmuxClient, type TmuxClientOptions } from "./client.js";

//
// [LAW:one-source-of-truth] The watcher's arguments are defined here only.
// Each one answers a way a control client would otherwise change the server
// it connects to (all probed on tmux 3.8):
// - `-N` (tmux's own option): a server that is not running is not started.
//   `attach-session` otherwise starts one, which loads the user's tmux.conf:
//   its hooks and plugins run, and a session it creates is one the watcher
//   caused. With `-N` tmux exits with an error instead.
// - `-E`: tmux's `update-environment` is not applied, so the connecting
//   process's SSH_AUTH_SOCK, DISPLAY, … are not copied into the attached
//   session for every window the user opens there afterwards to inherit.
// - ignore-size: the client's size never takes part in window sizing.
//   `watchServerOptions` tells the TmuxClient so, and its size claims
//   (src/client-size.ts) leave the flag on.
// - no-detach-on-destroy: when the attached session ends, the client moves to
//   another session instead of exiting, so one connection outlives any one
//   session. When the last session ends the server exits and the connection
//   ends with it — a control client never keeps a server alive. Needs tmux
//   NO_DETACH_ON_DESTROY_MIN_VERSION (src/tmux-compat.ts); older tmux ignores it.
// Two flags are deliberately absent. `no-output` also blocks `refresh-client
// -A %N:on`, so no sink could ever receive output; a watcher keeps out pane
// output nobody asked for with `idlePaneSuppression` in
// `watchServerOptions`, which pauses per pane. `read-only` makes tmux
// refuse the consumer's own deliberate commands (`send-keys` → "client is
// read-only"); the watcher's presence is what must not disturb, not its use.
// No argument hides the attach itself: tmux counts the watcher as a client of
// the session and the attach as use of it. README "Watching a whole server"
// lists what follows from that.
//
// Attaching (never `new-session`) is what keeps the watcher from adding a
// session the user can see; it is also why a server with no sessions cannot
// be watched — there is nothing to attach to.
const SESSION_FLAGS = "ignore-size";
const WATCH_CLIENT_FLAGS = SESSION_FLAGS + ",no-detach-on-destroy";

/**
 * The `TmuxClient` options a watcher spawned with {@link watchServerArgs} is
 * constructed with: no pane output unless a sink asks for it, and its sizes
 * kept out of window sizing (the `ignore-size` flag those arguments set).
 */
export const watchServerOptions: TmuxClientOptions = Object.freeze({
  idlePaneSuppression: true,
  ignoreSize: true,
});

/**
 * Arguments for `spawnTmux` that attach a watcher. With `targetSession`, to
 * that session, matched exactly (`=`), never by tmux's prefix or pattern
 * fallback. Without one, to the session a bare `tmux attach-session` from the
 * same process would land in — for a consumer that has no session name yet,
 * e.g. to list the sessions. Either way the watcher is a client of that
 * session; README "Watching a whole server" lists what tmux does for one.
 * tmux ignores client flags it does not know; confirm them on the running
 * server with `(await getOwnClient(client)).flags`.
 */
export function watchServerArgs(
  targetSession?: string | number,
  onSessionEnd?: WatcherOptions["onSessionEnd"],
): string[] {
  return attach(targetSession, [
    "-f",
    onSessionEnd === "server-default" ? SESSION_FLAGS : WATCH_CLIENT_FLAGS,
  ]);
}

// [LAW:domain-language] A name is exact, a number is a session ID.
// Omitting the destination delegates the choice to tmux.
function attach(
  session: string | number | undefined,
  flags: string[] = [],
): string[] {
  const args = ["-N", "attach-session", "-E", ...flags];
  if (session === undefined) return args;
  if (session === "") throw new RangeError("targetSession must not be empty");
  // [LAW:parse-dont-validate] Even after '=', tmux interprets $N as
  // an ID and splits a window or pane selector at ':' or '.'.
  if (typeof session === "string" && /[.:\0]|^\$\d+$/.test(session))
    throw new RangeError(
      "Ambiguous targetSession name. Use the numeric session ID.",
    );
  return [
    ...args,
    "-t",
    typeof session === "string" ? `=${session}` : sessionIdOf(session),
  ];
}
export interface ConnectOptions extends SpawnOptions {
  /** Exact session name or numeric ID. Omit for tmux's normal choice. */
  readonly targetSession?: string | number;
}

export type Watcher = TmuxClient & FromWatcher;

export type WatcherLaunch = WatcherOptions & { readonly cwd?: string };

// [LAW:single-enforcer] The primary, previews and MobX sources share
// one snapshot of the settings that determine which server tmux reaches.
export function spawnWatcher(options: WatcherOptions) {
  const { socketPath, tmuxPath, targetSession, onSessionEnd } = options;
  const launch = {
    socketPath,
    tmuxPath,
    targetSession,
    onSessionEnd,
    env: spawnEnvironment(options),
    cwd: process.cwd(),
  };
  const { client } = spawnWatcherProcess(launch);
  return { watcher: withPreviews(client, launch), launch };
}

export interface NativeConnectOptions extends SpawnOptions {
  /** Native attach-session -t target. Omit to let tmux choose. */
  readonly session?: string;
  /** Cancel a pending attach. Once connected, the caller owns the client. */
  readonly signal?: AbortSignal;
}

// [LAW:domain-language] Pass the native target directly as an argv word.
// Direct observers see tmux’s output without a size claim or idle pauses.
export async function attachNative({
  session,
  signal,
  ...spawn
}: NativeConnectOptions): Promise<Watcher> {
  // [LAW:no-ambient-temporal-coupling] An attach can run hooks. Skip it
  // entirely if canceled, and keep its deadline out of future previews.
  signal?.throwIfAborted();
  return ready(openNative({ session, ...spawn }, "script").watcher, signal);
}

// A session target has the same tmux meaning for a script and for a graph.
// The graph requests output on demand and follows the server across detach.
export function openNative(
  { session, ...spawn }: Omit<NativeConnectOptions, "signal">,
  purpose: "script" | "observe",
) {
  const launch = { ...spawn, cwd: process.cwd(), env: spawnEnvironment(spawn) };
  const flags = purpose === "observe" ? WATCH_CLIENT_FLAGS : SESSION_FLAGS;
  const args = ["-N", "attach-session", "-E", "-f", flags];
  if (session !== undefined) {
    // tmux interprets a final semicolon even in argv as a separator.
    requireUnicode("session", session);
    args.push("-t", session.replace(/;$/, "\\;"));
  }
  const client = new TmuxClient(
    spawnTmuxIn(args, launch, launch.cwd),
    purpose === "observe" ? watchServerOptions : { ignoreSize: true },
  );
  return { watcher: withPreviews(client, launch), launch };
}

function withPreviews(client: TmuxClient, launch: WatcherLaunch): Watcher {
  function requireOrigin() {
    // close() retires a selection even before the process has exited.
    if (client.startupState.status !== "ready")
      throw new Error("The original watcher is no longer connected");
    return client;
  }
  async function open(target: PreviewTarget) {
    requireOrigin();
    const preview = await ready(
      spawnWatcherProcess({ ...launch, ...target }).client,
    );
    try {
      // [LAW:no-ambient-temporal-coupling] A socket can be replaced while
      // the picker is open. Verify both live processes after attachment.
      const [expected, actual] = await Promise.all([
        getServerPid(client),
        getServerPid(preview),
      ]);
      requireOrigin();
      if (expected !== actual)
        throw new Error("Preview reached a different tmux server");
      return preview;
    } catch (cause) {
      preview.close();
      throw cause;
    }
  }
  return bindOrigin(client, { open, requireOrigin });
}

export function spawnWatcherProcess({
  targetSession,
  onSessionEnd,
  cwd,
  ...spawn
}: WatcherLaunch) {
  const args = watchServerArgs(targetSession, onSessionEnd);
  const transport = spawnTmuxIn(args, spawn, cwd);
  return {
    client: new TmuxClient(transport, watchServerOptions),
    transport,
  };
}

async function ready<T extends TmuxClient>(
  client: T,
  signal?: AbortSignal,
): Promise<T> {
  // [LAW:no-ambient-temporal-coupling] Ownership passes only on success.
  try {
    await client.waitForStartup(signal);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

/** Attach an interactive control client to an existing server. Close it when done. */
export async function connect({
  targetSession,
  ...spawn
}: ConnectOptions = {}): Promise<TmuxClient> {
  return ready(new TmuxClient(spawnTmux(attach(targetSession), spawn)));
}

export interface WatcherOptions extends ConnectOptions {
  /** Leave session destruction to tmux's detach-on-destroy policy instead
   * of asking to move to another session. */
  readonly onSessionEnd?: "switch" | "server-default";
}

/** Attach a watcher excluded from sizing, with output on demand. */
export async function connectWatcher(
  options: WatcherOptions = {},
): Promise<Watcher> {
  return ready(spawnWatcher(options).watcher);
}

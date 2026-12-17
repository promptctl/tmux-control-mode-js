import {
  preparePaneWatch,
  type PaneConnection,
  type PaneWatchOptions,
  type PaneWatch,
} from "./prepare-pane-watch.js";
// Public, renderer-independent entry point.
export {
  type PaneWatch,
  type PaneWatchOptions,
  type PaneAvailability,
  type PaneWatchPhase,
  type PaneConnection,
  type PaneSink,
} from "./prepare-pane-watch.js";

/** Follow a pane in the ready client's attached session.
 * Apply each resize, then the ANSI snapshot (including cursor), then its
 * trailing chunks, then subsequent writes. A new seed replaces the picture.
 */
export function watchPane(
  connection: PaneConnection,
  paneId: number,
  options: PaneWatchOptions,
): PaneWatch {
  const { dispose } = preparePaneWatch(
    connection,
    paneId,
    options.history,
  ).attach(options);
  return { dispose };
}

import type { PaneGeometry, WindowLayoutFields } from "./protocol/types.js";
import { paneIdOf } from "./protocol/targets.js";

type PaneId = ReturnType<typeof paneIdOf>;

/** A pane's cell in tmux's layout, in cells from the window's top left. */
export interface PaneRect {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

export interface LayoutPane {
  readonly id: PaneId;
  readonly rect: PaneRect;
}

const rectOf = (g: PaneGeometry): PaneRect => ({
  x: g.x,
  y: g.y,
  cols: g.width,
  rows: g.height,
});

/** Each pane's cell in a window's layout, or why the layout cannot be read. */
export type LaidOut =
  | {
      readonly kind: "laid-out";
      /** Layout order; a zoomed pane's rect is the whole window. */
      readonly panes: readonly LayoutPane[];
      readonly size: { readonly cols: number; readonly rows: number };
      readonly zoomed: PaneId | null;
    }
  | { readonly kind: "malformed"; readonly reason: string };

/**
 * `#{window_layout}` holds every tiled pane at its pre-zoom cell; when the
 * window is zoomed (`Z` in its flags) `#{window_visible_layout}` holds only
 * the zoomed pane, at the whole window's size.
 */
// [LAW:one-source-of-truth] A pane's cell in a zoomed window is decided here
//   only: the window engine's facts and the reactive model's screens both
//   take a pane's cell from here.
export function layoutPanes(layout: WindowLayoutFields): LaidOut {
  if (layout.layout.kind === "malformed") {
    return { kind: "malformed", reason: layout.layout.reason };
  }
  const tiled = layout.layout.panes;
  // A zoomed window shows one of its panes, alone.
  const visible =
    layout.visibleLayout.kind === "parsed" ? layout.visibleLayout.panes : [];
  const zoomedGeometry =
    layout.windowFlags.includes("Z") &&
    visible.length === 1 &&
    tiled.some((g) => g.paneId === visible[0].paneId)
      ? visible[0]
      : null;
  if (layout.windowFlags.includes("Z") && zoomedGeometry === null) {
    return {
      kind: "malformed",
      reason: `zoomed window whose visible layout is not one of its panes: "${layout.windowVisibleLayout}"`,
    };
  }
  const zoomed =
    zoomedGeometry === null ? null : paneIdOf(zoomedGeometry.paneId);
  const panes = tiled.map((g) => {
    const id = paneIdOf(g.paneId);
    return {
      id,
      rect: rectOf(
        id === zoomed && zoomedGeometry !== null ? zoomedGeometry : g,
      ),
    };
  });
  const size = {
    cols: Math.max(0, ...tiled.map((g) => g.x + g.width)),
    rows: Math.max(0, ...tiled.map((g) => g.y + g.height)),
  };
  return { kind: "laid-out", panes, size, zoomed };
}

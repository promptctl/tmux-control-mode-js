// src/mobx/placement.ts
// Where a client's terminal shows a pane: arithmetic over what tmux reports.

import type { PaneGeometry } from "../protocol/types.js";
import type { StatusLines } from "./feeds.js";

/** A cell: its row and column, counted from 0. */
export interface Cell {
  readonly row: number;
  readonly column: number;
}

/** What a client shows of its window: its size, its offset, its status lines. */
export interface ClientView {
  readonly width: number;
  readonly height: number;
  /** Where the view starts in the window, when the window is larger. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly status: StatusLines;
}

/** A pane's place and size in its window. */
export type PaneRect = Omit<PaneGeometry, "paneId">;

// [LAW:one-source-of-truth] The rows of the terminal the window is drawn in,
//   from `top` up to `bottom`: those the status lines leave.
function windowRows(view: ClientView): {
  readonly top: number;
  readonly bottom: number;
} {
  const { lines, top } = view.status;
  return top
    ? { top: lines, bottom: view.height }
    : { top: 0, bottom: view.height - lines };
}

/**
 * The cell of the client's terminal where the pane's top left cell is. It is
 * outside the terminal for a pane scrolled out of the view. A border status
 * line is already inside the pane's place in its window.
 */
export function placement(view: ClientView, pane: PaneRect): Cell {
  return {
    row: pane.y - view.offsetY + windowRows(view).top,
    column: pane.x - view.offsetX,
  };
}

/** Whether any of the pane is on the client's terminal, outside its status lines. */
export function onScreen(view: ClientView, pane: PaneRect): boolean {
  const cell = placement(view, pane);
  const rows = windowRows(view);
  return (
    cell.column < view.width &&
    cell.column + pane.width > 0 &&
    cell.row < rows.bottom &&
    cell.row + pane.height > rows.top
  );
}

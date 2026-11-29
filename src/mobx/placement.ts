// src/mobx/placement.ts
// Where a client's terminal shows a pane: arithmetic over what tmux reports.

import type { PaneGeometry, StatusLines } from "./feeds.js";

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

/**
 * The cell of the client's terminal where the pane's top left cell is. It is
 * outside the terminal for a pane scrolled out of the view. A border status
 * line is already inside the pane's place in its window.
 */
export function placement(view: ClientView, pane: PaneGeometry): Cell {
  const above = view.status.top ? view.status.lines : 0;
  return {
    row: pane.y - view.offsetY + above,
    column: pane.x - view.offsetX,
  };
}

/** Whether any of the pane is on the client's terminal, outside its status lines. */
export function onScreen(view: ClientView, pane: PaneGeometry): boolean {
  const cell = placement(view, pane);
  const top = view.status.top ? view.status.lines : 0;
  const bottom = view.height - (view.status.top ? 0 : view.status.lines);
  return (
    cell.column < view.width &&
    cell.column + pane.width > 0 &&
    cell.row < bottom &&
    cell.row + pane.height > top
  );
}

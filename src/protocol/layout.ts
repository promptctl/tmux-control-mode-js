// src/protocol/layout.ts
// tmux's classic %layout-change string and the JSON v2 layout returned by
// format subscriptions since tmux 3.8. Pure — no Node.js dependencies.
//
// Classic grammar:
//   layout := checksum "," [ cell ]
//   cell   := W "x" H "," X "," Y ( "," paneId | "{" cells "}" | "[" cells "]" )
//   cells  := cell ( "," cell )*
// `{}` is a left-right split, `[]` a top-bottom split; only leaf cells name a
// pane. The cell is absent ("0000,") when a window has no tiled pane, only
// floating ones (tmux 3.8+). The checksum is tmux's 16-bit rotate-and-add
// over the bytes after the first comma, as exactly four hex digits (tmux
// emits lowercase; layout_parse accepts either case).

import type {
  PaneGeometry,
  WindowLayout,
  WindowLayoutFields,
} from "./types.js";
import { parseResourceId, parseSigilId } from "./targets.js";
import { isUint, parseUint } from "./uint.js";

/** Thrown inside the parser only; `parseWindowLayout` turns it into the failure arm. */
class LayoutSyntaxError extends Error {}

/** tmux `layout_checksum`: 16-bit rotate-right-by-one, then add the byte. */
function layoutChecksum(body: string): number {
  let csum = 0;
  for (let i = 0; i < body.length; i++) {
    csum = ((csum >> 1) + ((csum & 1) << 15) + body.charCodeAt(i)) & 0xffff;
  }
  return csum;
}

/** Recursive-descent cursor over the layout body. */
class LayoutReader {
  private pos = 0;
  constructor(private readonly src: string) {}

  atEnd(): boolean {
    return this.pos === this.src.length;
  }

  peek(): string {
    return this.src.charAt(this.pos);
  }

  expect(ch: string): void {
    if (this.src.charAt(this.pos) !== ch) {
      throw new LayoutSyntaxError(
        `expected '${ch}' at offset ${this.pos}, found ${this.describeHere()}`,
      );
    }
    this.pos++;
  }

  uint(parse = parseUint): number {
    const start = this.pos;
    while (this.pos < this.src.length && isDigit(this.src.charAt(this.pos))) {
      this.pos++;
    }
    if (this.pos === start) {
      throw new LayoutSyntaxError(
        `expected a number at offset ${start}, found ${this.describeHere()}`,
      );
    }
    const value = parse(this.src.slice(start, this.pos));
    if (value === undefined) {
      throw new LayoutSyntaxError(`number at offset ${start} is too large`);
    }
    return value;
  }

  private describeHere(): string {
    return this.atEnd() ? "end of input" : `'${this.peek()}'`;
  }
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

const SPLIT_CLOSE: Readonly<Record<string, string>> = { "{": "}", "[": "]" };

// Every split shrinks its children, so a real window nests far shallower than
// this; the cap turns hostile nesting into a syntax error, not a RangeError.
const MAX_SPLIT_DEPTH = 1000;

function checkDepth(depth: number): void {
  if (depth > MAX_SPLIT_DEPTH) {
    throw new LayoutSyntaxError(`splits nested deeper than ${MAX_SPLIT_DEPTH}`);
  }
}

/** Parse one cell, appending every leaf pane it contains to `out` in layout order. */
function readCell(r: LayoutReader, out: PaneGeometry[], depth = 0): void {
  checkDepth(depth);
  const width = r.uint();
  r.expect("x");
  const height = r.uint();
  r.expect(",");
  const x = r.uint();
  r.expect(",");
  const y = r.uint();

  const next = r.peek();
  const close = SPLIT_CLOSE[next];
  if (close === undefined) {
    r.expect(",");
    out.push({ paneId: r.uint(parseResourceId), width, height, x, y });
    return;
  }
  r.expect(next);
  readCell(r, out, depth + 1);
  while (r.peek() === ",") {
    r.expect(",");
    readCell(r, out, depth + 1);
  }
  r.expect(close);
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonUint(value: unknown): number {
  if (!isUint(value))
    throw new LayoutSyntaxError("expected an unsigned integer in layout");
  return value;
}

function readJsonCell(cell: unknown, out: PaneGeometry[], depth = 0): void {
  checkDepth(depth);
  if (!jsonObject(cell)) throw new LayoutSyntaxError("expected a layout cell");
  const width = jsonUint(cell.w);
  const height = jsonUint(cell.h);
  const x = jsonUint(cell.x);
  const y = jsonUint(cell.y);
  if (cell.t === "h" || cell.t === "v") {
    if (!Array.isArray(cell.c) || !cell.c.length)
      throw new LayoutSyntaxError("expected children in layout split");
    for (const child of cell.c) readJsonCell(child, out, depth + 1);
    return;
  }
  if (cell.t !== "p" || "c" in cell)
    throw new LayoutSyntaxError("expected a pane or a split");
  // [LAW:domain-language] I is the pane ID. The index i can change when
  // another pane moves. A z-order marks a floating pane, omitted from the
  // tiled layout that %layout-change reports.
  const paneId =
    typeof cell.I === "string" ? parseSigilId("%", cell.I) : undefined;
  if (paneId === undefined) throw new LayoutSyntaxError("expected a pane ID");
  if ("z" in cell) jsonUint(cell.z);
  else out.push({ paneId, width, height, x, y });
}

function classicLayout(raw: string, panes: PaneGeometry[]): void {
  const comma = raw.indexOf(",");
  const checksum = raw.slice(0, comma);
  const body = raw.slice(comma + 1);
  if (comma === -1 || !/^[0-9a-f]{4}$/i.test(checksum)) {
    throw new LayoutSyntaxError("no layout checksum");
  }
  const expected = layoutChecksum(body);
  if (parseInt(checksum, 16) !== expected) {
    throw new LayoutSyntaxError(
      `checksum ${checksum} does not match body (expected ${expected.toString(16).padStart(4, "0")})`,
    );
  }
  const reader = new LayoutReader(body);
  if (!reader.atEnd()) readCell(reader, panes);
  if (!reader.atEnd()) {
    throw new LayoutSyntaxError(`trailing input after the root cell`);
  }
}

/**
 * Parse a tmux layout into every tiled pane's geometry in layout order.
 * [LAW:parse-dont-validate] A malformed subtree invalidates the whole
 * layout. Callers never get a partial pane list.
 */
export function parseWindowLayout(raw: string): WindowLayout {
  const panes: PaneGeometry[] = [];
  try {
    if (raw.startsWith("{")) {
      const layout: unknown = JSON.parse(raw);
      if (!jsonObject(layout) || layout.V !== 2)
        throw new LayoutSyntaxError("expected layout version 2");
      readJsonCell(layout.L, panes);
    } else classicLayout(raw, panes);
  } catch (err) {
    if (!(err instanceof LayoutSyntaxError || err instanceof SyntaxError))
      throw err;
    return { kind: "malformed", reason: `${err.message} in "${raw}"` };
  }
  return { kind: "parsed", panes };
}

/**
 * The one constructor for a message's layout fields: keeps the raw strings
 * and derives their geometry.
 */
export function windowLayoutFields(
  windowLayout: string,
  windowVisibleLayout: string,
  windowFlags: string,
): WindowLayoutFields {
  return {
    windowLayout,
    windowVisibleLayout,
    windowFlags,
    layout: parseWindowLayout(windowLayout),
    visibleLayout: parseWindowLayout(windowVisibleLayout),
  };
}

import { parseUint } from "../../protocol/uint.js";

const ESC = "\x1b";
const CSI = ESC + "[";
const RESET = CSI + "0m";
const FOREGROUND = 38;
const BACKGROUND = 48;
const UNDERLINE_COLOR = 58;

// [LAW:one-source-of-truth] Each key identifies an independent SGR attribute.
// Removing intensity clears both bold and dim; choosing an underline style
// changes neither the other attributes nor the underline colour.
const DIRECT: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 8, 9, 53]);
const RESET_ATTRIBUTES: Readonly<Record<number, readonly number[]>> = {
  22: [1, 2],
  23: [3],
  24: [4],
  25: [5],
  27: [7],
  28: [8],
  29: [9],
  39: [FOREGROUND],
  49: [BACKGROUND],
  55: [53],
  59: [UNDERLINE_COLOR],
};

type Attributes = Map<number, string>;

export function renditionEscape(
  attributes: ReadonlyMap<number, string>,
): string {
  return attributes.size === 0
    ? RESET
    : CSI + "0;" + Array.from(attributes.values()).join(";") + "m";
}

function colorChannel(code: number): boolean {
  return code === FOREGROUND || code === BACKGROUND || code === UNDERLINE_COLOR;
}

function colorByte(value: string | undefined): boolean {
  const n = value === undefined ? undefined : parseUint(value);
  return n !== undefined && n <= 255;
}

// [LAW:parse-dont-validate] Parse an extended colour as one SGR operation.
// The operands are colour components, not separately executed attributes.
function applyColor(
  attributes: Attributes,
  channel: number,
  mode: number | undefined,
  components: readonly string[],
): number {
  if (mode === 5) {
    const index = components[0];
    if (colorByte(index))
      attributes.set(channel, [channel, mode, index].join(";"));
    // tmux treats an omitted or out-of-range palette entry as default for
    // foreground and background. Underline colour has its own reset (59).
    else if (channel !== UNDERLINE_COLOR) attributes.delete(channel);
    return 1;
  }
  if (mode === 2 && components.length === 3 && components.every(colorByte)) {
    attributes.set(channel, [channel, mode, ...components].join(";"));
    return 3;
  }
  return 0;
}

function applySgr(attributes: Attributes, parameters: string): void {
  const parts = parameters.split(";");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const [parameter, mode, ...values] = part.split(":");
    const code = parameter === "" ? 0 : parseUint(parameter);
    if (code === undefined) continue;

    if (mode !== undefined) {
      const type = parseUint(mode);
      if (colorChannel(code) && values.length > 0) {
        // ISO RGB optionally carries a colour-space field ahead of R, G, B.
        const components =
          type === 2 && values.length > 3 ? values.slice(1, 4) : values;
        applyColor(attributes, code, type, components);
      } else if (
        code === 4 &&
        type !== undefined &&
        type <= 5 &&
        values.length === 0
      ) {
        if (type === 0) attributes.delete(4);
        else attributes.set(4, "4:" + type);
      }
    } else if (colorChannel(code)) {
      const mode = parseUint(parts[++i] ?? "");
      i += applyColor(attributes, code, mode, parts.slice(i + 1, i + 4));
    } else if (code === 0) {
      attributes.clear();
    } else if (code === 21) {
      attributes.set(4, "4:2");
    } else if (code === 6) {
      attributes.set(5, "5");
    } else if (DIRECT.has(code)) {
      attributes.set(code, part);
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      attributes.set(FOREGROUND, part);
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      attributes.set(BACKGROUND, part);
    } else {
      for (const attribute of RESET_ATTRIBUTES[code] ?? [])
        attributes.delete(attribute);
    }
  }
}

// [LAW:types-are-the-program] A checkpoint owns complete rendition escapes and
// the unfinished escape prefix at one point in the input stream.
export interface RenditionCheckpoint {
  readonly active: string;
  readonly screen: RenditionScreen;
  readonly saved: ReadonlyMap<number, string> | undefined;
  readonly wireScreen: WireScreen | undefined;
  readonly pending: string;
}

export type RenditionScreen =
  | { readonly kind: "normal" }
  | {
      readonly kind: "alternate";
      readonly returnAttributes: ReadonlyMap<number, string> | undefined;
    };

const NORMAL: RenditionScreen = { kind: "normal" };
const ALTERNATE_UNKNOWN: RenditionScreen = {
  kind: "alternate",
  returnAttributes: undefined,
};

// [LAW:types-are-the-program] The last buffer selection a renderer sees on
// the wire can differ from tmux's screen. RIS clears both renderer buffers
// while tmux resets only the active grid.
export interface WireScreen {
  readonly screen: RenditionScreen;
  readonly resets: number;
}

type ParseState =
  | "ground"
  | "escape"
  | "intermediate"
  | "csi"
  | "csi-ignore"
  | "osc"
  | "string"
  | "dcs-header"
  | "dcs-intermediate"
  | "dcs"
  | "dcs-escape";

// tmux input.c bounds CSI parameter bytes to a 64-byte buffer including NUL.
const CSI_PARAMETER_LIMIT = 63;

// [LAW:decomposition] This is a projection of the terminal stream onto
// rendition. The pane grid, cursor and screen contents belong to tmux.
export class RenditionTracker {
  private state: ParseState = "ground";
  private parameters = "";
  private attributes: Attributes = new Map();
  private saved: Attributes | undefined;
  private alternateAttributes: Attributes | undefined;
  private alternateCursor = false;
  private currentScreen: RenditionScreen = NORMAL;
  private currentWireScreen: WireScreen | undefined;

  reset(alternate = false): void {
    this.state = "ground";
    this.parameters = "";
    this.attributes.clear();
    this.saved = undefined;
    this.alternateAttributes = undefined;
    this.alternateCursor = false;
    this.currentScreen = alternate ? ALTERNATE_UNKNOWN : NORMAL;
  }

  get screen(): RenditionScreen {
    return this.currentScreen;
  }

  get cursorSave(): ReadonlyMap<number, string> | undefined {
    return this.saved;
  }

  get wireScreen(): WireScreen | undefined {
    return this.currentWireScreen;
  }

  get active(): string {
    return renditionEscape(this.attributes);
  }

  get background(): string {
    const background = this.attributes.get(BACKGROUND);
    return background === undefined ? "" : CSI + background + "m";
  }

  checkpoint(): RenditionCheckpoint {
    return {
      active: this.active,
      screen: this.currentScreen,
      saved: this.saved,
      wireScreen: this.currentWireScreen,
      pending:
        this.state === "csi"
          ? CSI + this.parameters
          : this.state === "escape"
            ? ESC
            : "",
    };
  }

  // [HOT-PATH] Ground skips print runs without decoding or allocating.
  // Captured ANSI rows are already Latin-1 and use the same control grammar.
  feed(data: Uint8Array | string): void {
    const text = typeof data === "string";
    let offset = 0;
    while (offset < data.length) {
      if (this.state === "ground") {
        const start = text
          ? data.indexOf(ESC, offset)
          : data.indexOf(0x1b, offset);
        if (start === -1) return;
        this.state = "escape";
        offset = start + 1;
        continue;
      }
      const byte = text ? data.charCodeAt(offset) : data[offset];
      offset++;
      this.control(byte);
    }
  }

  private control(byte: number): void {
    if (this.state === "dcs-escape") {
      this.state = byte === 0x5c ? "ground" : "dcs";
      return;
    }
    if (this.state === "dcs") {
      if (byte === 0x1b) this.state = "dcs-escape";
      return;
    }
    if (byte === 0x1b) {
      this.state = "escape";
      return;
    }
    if (
      byte === 0x18 ||
      byte === 0x1a ||
      (byte === 0x07 && this.state === "osc")
    ) {
      this.state = "ground";
      return;
    }
    if (
      this.state === "osc" ||
      this.state === "string" ||
      byte < 0x20 ||
      byte > 0x7e
    )
      return;
    // The header can be cancelled. Once in the payload, CAN and SUB are data.
    if (this.state === "dcs-header" || this.state === "dcs-intermediate") {
      if (byte >= 0x40) this.state = "dcs";
      else if (byte < 0x30) this.state = "dcs-intermediate";
      else if (this.state === "dcs-intermediate") this.state = "string";
      return;
    }
    if (this.state === "escape") {
      this.escape(byte);
    } else if (this.state === "intermediate") {
      if (byte >= 0x30) this.state = "ground";
    } else if (byte >= 0x40) {
      const state = this.state;
      this.state = "ground";
      if (state === "csi") this.csi(byte);
    } else if (this.state === "csi") {
      if (byte < 0x30 || this.parameters.length === CSI_PARAMETER_LIMIT) {
        this.state = "csi-ignore";
      } else {
        this.parameters += String.fromCharCode(byte);
      }
    }
  }

  private escape(byte: number): void {
    this.state = "ground";
    switch (byte) {
      case 0x37: // DECSC
        this.saved = new Map(this.attributes);
        break;
      case 0x38: // DECRC
        this.attributes = new Map(this.saved);
        break;
      case 0x50: // DCS
        this.state = "dcs-header";
        break;
      case 0x5b: // CSI
        this.parameters = "";
        this.state = "csi";
        break;
      case 0x5d: // OSC
        this.state = "osc";
        break;
      case 0x58: // SOS
      case 0x5e: // PM
      case 0x5f: // APC
      case 0x6b: // tmux rename string
        this.state = "string";
        break;
      case 0x63: // RIS
        this.attributes.clear();
        this.saved = new Map();
        this.currentWireScreen = {
          screen: NORMAL,
          resets: (this.currentWireScreen?.resets ?? 0) + 1,
        };
        break;
      default:
        if (byte < 0x30) this.state = "intermediate";
    }
  }

  private csi(final: number): void {
    const parameters = this.parameters;
    if (final === 0x6d && /^[0-9:;]*$/.test(parameters)) {
      applySgr(this.attributes, parameters);
    } else if (final === 0x73 && /^0*$/.test(parameters)) {
      // SCOSC
      this.saved = new Map(this.attributes);
    } else if (final === 0x75 && /^0*$/.test(parameters)) {
      // SCORC
      this.attributes = new Map(this.saved);
    } else if (
      (final === 0x68 || final === 0x6c) &&
      parameters.startsWith("?")
    ) {
      for (const parameter of parameters.slice(1).split(";")) {
        const mode = parseUint(parameter);
        if (mode === 47 || mode === 1047 || mode === 1049)
          this.switchBuffer(final === 0x68, mode === 1049);
      }
    }
  }

  // tmux keeps the alternate return rendition apart from the program's
  // ordinary save. Repeated entry leaves the first return state in place.
  private switchBuffer(enter: boolean, cursor: boolean): void {
    const from = this.currentScreen;
    if (enter) {
      if (this.currentScreen.kind === "normal") {
        this.alternateAttributes = new Map(this.attributes);
        this.alternateCursor ||= cursor;
        this.currentScreen = {
          kind: "alternate",
          returnAttributes: this.alternateCursor
            ? this.alternateAttributes
            : undefined,
        };
      }
    } else {
      this.currentScreen = NORMAL;
      if (cursor && this.alternateCursor)
        this.attributes = new Map(this.alternateAttributes);
    }
    this.currentWireScreen = {
      screen:
        enter && (!cursor || from.kind === "alternate")
          ? ALTERNATE_UNKNOWN
          : this.currentScreen,
      resets: this.currentWireScreen?.resets ?? 0,
    };
  }
}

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

// tmux input_split accepts up to 23 parameters, whose scalars fit in an int.
function scalar(value: string): number | undefined {
  const n = parseUint(value);
  return n !== undefined && n <= 0x7fffffff ? n : undefined;
}

function scalarOrMissing(value: string): boolean {
  return value === "" || scalar(value) !== undefined;
}

function csiParameters(value: string): readonly string[] | undefined {
  if (!/^[0-9:;]*$/.test(value)) return;
  const parts = value.split(";");
  return parts.length < 24 &&
    parts.every((part) => part.includes(":") || scalarOrMissing(part))
    ? parts
    : undefined;
}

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
      attributes.set(channel, [channel, mode, Number(index)].join(";"));
    // tmux treats an omitted or out-of-range palette entry as default for
    // foreground and background. Underline colour has its own reset (59).
    else if (channel !== UNDERLINE_COLOR) attributes.delete(channel);
    return 1;
  }
  if (mode === 2 && components.length === 3 && components.every(colorByte)) {
    attributes.set(
      channel,
      [channel, mode, ...components.map(Number)].join(";"),
    );
    return 3;
  }
  return 0;
}

function applySgr(attributes: Attributes, parts: readonly string[]): boolean {
  let reset = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const [parameter, mode, ...values] = part.split(":");
    const code = part === "" ? 0 : scalar(parameter);
    if (code === undefined) continue;

    if (mode !== undefined) {
      if (values.length > 5 || ![mode, ...values].every(scalarOrMissing))
        continue;
      const type = scalar(mode);
      if (colorChannel(code) && values.length > 0) {
        // ISO RGB optionally carries a colour-space field ahead of R, G, B.
        const components =
          type === 2 && values.length !== 3 ? values.slice(1, 4) : values;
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
      const mode = scalar(parts[++i] ?? "");
      i += applyColor(attributes, code, mode, parts.slice(i + 1, i + 4));
    } else if (code === 0) {
      attributes.clear();
      reset = true;
    } else if (code === 21) {
      attributes.set(4, "4:2");
    } else if (code === 6) {
      attributes.set(5, "5");
    } else if (DIRECT.has(code)) {
      attributes.set(code, String(code));
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      attributes.set(FOREGROUND, String(code));
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      attributes.set(BACKGROUND, String(code));
    } else {
      for (const attribute of RESET_ATTRIBUTES[code] ?? [])
        attributes.delete(attribute);
    }
  }
  return reset;
}

// [LAW:types-are-the-program] A checkpoint owns rendition and parser state
// at one point in the input stream, even after more bytes arrive.
export interface RenditionCheckpoint {
  readonly pen: Pen;
  readonly alternateScreen: boolean;
  readonly alternateEnabled: boolean;
  readonly alternateSave: AlternateSave | undefined;
  readonly saved: CursorSave | undefined;
  readonly wireScreen: WireScreen | undefined;
  readonly parseState: ParseState;
  readonly parameters: string;
  readonly expiresAt: number | undefined;
}

// A restored pen depends on the option ruling at that restore. A full reset
// starts a new pen and discards the dependency.
interface Pen {
  readonly attributes: ReadonlyMap<number, string>;
  readonly restore: number;
}

const DEFAULT_PEN: Pen = { attributes: new Map(), restore: 0 };

export interface RenditionChunk {
  readonly data: Uint8Array;
  readonly receivedAt: number;
}

interface CursorSave {
  readonly pen: Pen;
  readonly atHome: boolean;
}

const HOME_SAVE: CursorSave = { pen: DEFAULT_PEN, atHome: true };

// The grid reports whether a cursor was saved. Its rendition can still be
// unknown when the save preceded observation.
interface AlternateSave {
  readonly pen: Pen | undefined;
}

const UNOBSERVED_RETURN: AlternateSave = { pen: undefined };

export interface RenditionContext {
  readonly alternateScreen: boolean;
  readonly alternateEnabled: boolean;
  readonly alternateSaved: boolean;
}

export type RenditionScreen =
  | { readonly kind: "normal" }
  | {
      readonly kind: "alternate";
      readonly returnAttributes: ReadonlyMap<number, string> | undefined;
    };

const NORMAL: RenditionScreen = { kind: "normal" };

export function renditionScreen({
  alternateScreen,
  alternateSave,
}: RenditionCheckpoint): RenditionScreen {
  return alternateScreen
    ? { kind: "alternate", returnAttributes: alternateSave?.pen?.attributes }
    : NORMAL;
}

// [LAW:types-are-the-program] The last buffer selection a renderer sees on
// the wire can differ from tmux's screen. RIS clears both renderer buffers
// while tmux resets only the active grid.
export interface WireScreen {
  readonly screen: RenditionScreen;
  readonly resets: number;
  readonly alternateRestores: number;
}

type ParseState =
  | "ground"
  | "escape"
  | "intermediate"
  | "csi"
  | "csi-ignore"
  | "osc"
  | "string"
  | "dcs-enter"
  | "dcs-header"
  | "dcs-intermediate"
  | "dcs"
  | "dcs-escape";

// Recreate string consumption without replaying skipped payload or its effects.
// The DCS final and OSC number are unhandled by the renderer.
const CONTINUATION: Readonly<Record<Exclude<ParseState, "csi">, string>> = {
  ground: "",
  escape: ESC,
  intermediate: ESC + " ",
  "csi-ignore": CSI + " ?",
  osc: ESC + "]999;",
  string: ESC + "^",
  "dcs-enter": ESC + "P",
  "dcs-header": ESC + "P0",
  "dcs-intermediate": ESC + "P ",
  dcs: ESC + "Pz",
  "dcs-escape": ESC + "Pz" + ESC,
};

export function renditionContinuation({
  parseState,
  parameters,
}: RenditionCheckpoint): string {
  return parseState === "csi" ? CSI + parameters : CONTINUATION[parseState];
}

// tmux input.c bounds CSI parameter bytes to a 64-byte buffer including NUL.
const CSI_PARAMETER_LIMIT = 63;
// tmux input_start_timer gives control strings five seconds to terminate.
const CONTROL_STRING_TIMEOUT_MS = 5000;

// [LAW:decomposition] This is a projection of the terminal stream onto
// rendition. The pane grid, cursor and screen contents belong to tmux.
export class RenditionTracker {
  private state: ParseState = "ground";
  private parameters = "";
  private attributes: Attributes = new Map();
  private penRestore = 0;
  private saved: CursorSave | undefined;
  private alternateSave: AlternateSave | undefined;
  private alternateEnabled = true;
  private alternateScreen = false;
  private currentWireScreen: WireScreen | undefined;
  private restoresAtCapture = 0;
  private expiresAt: number | undefined;

  reset(context?: RenditionContext): void {
    this.state = "ground";
    this.parameters = "";
    this.expiresAt = undefined;
    this.attributes.clear();
    this.penRestore = 0;
    this.saved = undefined;
    this.alternateSave = context?.alternateSaved
      ? UNOBSERVED_RETURN
      : undefined;
    this.alternateEnabled = context?.alternateEnabled ?? true;
    this.alternateScreen = context?.alternateScreen ?? false;
  }

  // [LAW:one-source-of-truth] The capture confirms tmux's active buffer,
  // saved-cursor existence and option at the cutoff. A changed option can
  // invalidate pens that depended on a restore since the last capture.
  reconcileCapture(
    context: RenditionContext,
    cutoff: RenditionCheckpoint,
    sameProcess: boolean,
    trailing: readonly RenditionChunk[],
  ): RenditionCheckpoint {
    const sameBuffer = cutoff.alternateScreen === context.alternateScreen;
    const confirmedThrough =
      cutoff.alternateEnabled === context.alternateEnabled
        ? Infinity
        : this.restoresAtCapture;
    this.restoresAtCapture = cutoff.wireScreen?.alternateRestores ?? 0;
    this.reset(context);
    this.currentWireScreen = cutoff.wireScreen;
    if (sameProcess && sameBuffer) {
      this.state = cutoff.parseState;
      this.parameters = cutoff.parameters;
      this.expiresAt = cutoff.expiresAt;
      if (cutoff.pen.restore <= confirmedThrough) this.usePen(cutoff.pen);
      if (cutoff.saved && cutoff.saved.pen.restore <= confirmedThrough)
        this.saved = cutoff.saved;
      if (
        context.alternateSaved &&
        cutoff.alternateSave?.pen &&
        cutoff.alternateSave.pen.restore <= confirmedThrough
      )
        this.alternateSave = cutoff.alternateSave;
    }
    const checkpoint = this.snapshot();
    for (const { data, receivedAt } of trailing) this.feed(data, receivedAt);
    return checkpoint;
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

  checkpoint(now: number): RenditionCheckpoint {
    const snapshot = this.snapshot();
    return this.stringExpired(now)
      ? {
          ...snapshot,
          pen: DEFAULT_PEN,
          saved: HOME_SAVE,
          parseState: "ground",
          parameters: "",
          expiresAt: undefined,
        }
      : snapshot;
  }

  private snapshot(): RenditionCheckpoint {
    return {
      pen: this.snapshotPen(),
      alternateScreen: this.alternateScreen,
      alternateEnabled: this.alternateEnabled,
      alternateSave: this.alternateSave,
      saved: this.saved,
      wireScreen: this.currentWireScreen,
      parseState: this.state,
      parameters: this.parameters,
      expiresAt: this.expiresAt,
    };
  }

  private snapshotPen(): Pen {
    return { attributes: new Map(this.attributes), restore: this.penRestore };
  }

  private usePen(pen: Pen = DEFAULT_PEN): void {
    this.attributes = new Map(pen.attributes);
    this.penRestore = pen.restore;
  }

  // [HOT-PATH] Ground skips print runs without decoding or allocating.
  // Captured ANSI rows are already Latin-1 and use the same control grammar.
  feed(data: Uint8Array | string, now: number): boolean {
    const expired = this.stringExpired(now);
    if (expired) {
      this.expiresAt = undefined;
      this.state = "ground";
      this.resetPen();
    }
    const text = typeof data === "string";
    let offset = 0;
    while (offset < data.length) {
      if (this.state === "ground") {
        const start = text
          ? data.indexOf(ESC, offset)
          : data.indexOf(0x1b, offset);
        if (start === -1) break;
        this.state = "escape";
        offset = start + 1;
        continue;
      }
      const byte = text ? data.charCodeAt(offset) : data[offset];
      offset++;
      this.control(byte, now);
    }
    return expired;
  }

  private stringExpired(now: number): boolean {
    return this.expiresAt !== undefined && now >= this.expiresAt;
  }

  private control(byte: number, now: number): void {
    if (this.state === "dcs-escape") {
      this.state = byte === 0x5c ? "ground" : "dcs";
      if (this.state === "ground") this.expiresAt = undefined;
      return;
    }
    if (this.state === "dcs") {
      if (byte === 0x1b) this.state = "dcs-escape";
      return;
    }
    if (byte === 0x1b) {
      this.state = "escape";
      this.expiresAt = undefined;
      return;
    }
    if (
      byte === 0x18 ||
      byte === 0x1a ||
      (byte === 0x07 && this.state === "osc")
    ) {
      this.state = "ground";
      this.expiresAt = undefined;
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
    if (
      this.state === "dcs-enter" ||
      this.state === "dcs-header" ||
      this.state === "dcs-intermediate"
    ) {
      if (byte >= 0x40) this.state = "dcs";
      else if (byte < 0x30) this.state = "dcs-intermediate";
      else if (
        this.state === "dcs-intermediate" ||
        byte === 0x3a ||
        (byte >= 0x3c && this.state !== "dcs-enter")
      )
        this.state = "string";
      else this.state = "dcs-header";
      return;
    }
    if (this.state === "escape") {
      this.escape(byte, now);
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

  private startString(
    state: "dcs-enter" | "osc" | "string",
    now: number,
  ): void {
    this.state = state;
    this.expiresAt = now + CONTROL_STRING_TIMEOUT_MS;
  }

  private resetPen(): void {
    this.attributes.clear();
    this.penRestore = 0;
    this.saved = HOME_SAVE;
  }

  private escape(byte: number, now: number): void {
    this.state = "ground";
    switch (byte) {
      case 0x37: // DECSC
        this.save();
        break;
      case 0x38: // DECRC
        this.usePen(this.saved?.pen);
        break;
      case 0x50: // DCS
        this.startString("dcs-enter", now);
        break;
      case 0x5b: // CSI
        this.parameters = "";
        this.state = "csi";
        break;
      case 0x5d: // OSC
        this.startString("osc", now);
        break;
      case 0x58: // SOS
      case 0x5e: // PM
      case 0x5f: // APC
      case 0x6b: // tmux rename string
        this.startString("string", now);
        break;
      case 0x63: // RIS
        this.resetPen();
        this.currentWireScreen = {
          screen: NORMAL,
          resets: (this.currentWireScreen?.resets ?? 0) + 1,
          alternateRestores: this.currentWireScreen?.alternateRestores ?? 0,
        };
        break;
      default:
        if (byte < 0x30) this.state = "intermediate";
    }
  }

  private csi(final: number): void {
    const parameters = this.parameters;
    const privateMode = parameters.startsWith("?");
    if (
      privateMode
        ? final !== 0x68 && final !== 0x6c
        : final !== 0x6d && final !== 0x73 && final !== 0x75
    )
      return;
    const parts = csiParameters(privateMode ? parameters.slice(1) : parameters);
    if (parts === undefined) return;
    if (privateMode) {
      for (const parameter of parts) {
        const mode = scalar(parameter);
        if (mode === 47 || mode === 1047 || mode === 1049)
          this.switchBuffer(final === 0x68, mode === 1049);
      }
    } else if (final === 0x6d) {
      if (applySgr(this.attributes, parts)) this.penRestore = 0;
    } else if (final === 0x73) {
      this.save(); // SCOSC
    } else {
      this.usePen(this.saved?.pen); // SCORC
    }
  }

  private save(): void {
    this.saved = { pen: this.snapshotPen(), atHome: false };
  }

  // tmux keeps the alternate return rendition apart from the program's
  // ordinary save. Repeated entry leaves the first return state in place.
  private switchBuffer(enter: boolean, cursor: boolean): void {
    const enteringFromMain = enter && !this.alternateScreen;
    const restores = this.currentWireScreen?.alternateRestores ?? 0;
    const restoring = !enter && cursor;
    if (this.alternateEnabled) {
      this.alternateScreen = enter;
      if (enteringFromMain && (cursor || this.alternateSave))
        this.alternateSave = { pen: this.snapshotPen() };
      else if (restoring && this.alternateSave)
        this.usePen(this.alternateSave.pen);
    }
    if (restoring) this.penRestore = restores + 1;
    this.currentWireScreen = {
      screen: enter
        ? {
            kind: "alternate",
            returnAttributes:
              cursor && enteringFromMain && this.alternateEnabled
                ? this.alternateSave?.pen?.attributes
                : undefined,
          }
        : NORMAL,
      resets: this.currentWireScreen?.resets ?? 0,
      alternateRestores: restoring ? restores + 1 : restores,
    };
  }
}

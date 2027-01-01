// src/connectors/websocket/protocol.ts
// Wire protocol for the tmux-control-mode-js WebSocket bridge.
//
// One WebSocket carries two channels:
//   - Control plane: JSON text frames (versioned, discriminated).
//   - Data plane:    Binary frames for pane output (no base64 bloat).
//
// Pane output dominates bandwidth on any live tmux session, so the data plane
// is kept cheap: a tiny fixed-size header + the raw pane bytes. Every other
// message is low-rate and rides JSON.
//
// [LAW:one-source-of-truth] Every frame shape, RPC method name, and error
// code lives here. Both sides of the bridge import from this file.
// [LAW:one-type-per-behavior] ClientFrame and ServerFrame are discriminated
// unions — a single `k` field dispatches every receiver.

import type { DeliveredRoute } from "../bridge-connection.js";
import type {
  CommandResponse,
  PaneOutputMessage,
  PaneProcessState,
  PaneRecord,
  ProtocolErrorMessage,
  SessionRecord,
  TmuxMessage,
  WindowLayoutFields,
  WindowRecord,
} from "../../protocol/types.js";
import { isGuardFlags, type GuardFlags } from "../../protocol/types.js";
import { windowLayoutFields } from "../../protocol/layout.js";
import { isResourceId, resourceId } from "../../protocol/targets.js";
import { isUint } from "../../protocol/uint.js";
import type { ChunkPayload } from "../../pane-output.js";
import type { OutputFlowSnapshot } from "../../topology-router.js";

// ---------------------------------------------------------------------------
// Error taxonomy
//
// [LAW:one-source-of-truth] BridgeErrorCode + BridgeErrorPayload + BridgeError
// + BridgeProtocolError live in `../errors.ts` and are shared with the
// Electron connector. This module re-exports them so wire-protocol consumers
// keep one import site and `instanceof BridgeError` works irrespective of
// which transport produced the error. No parallel declarations exist here.
// ---------------------------------------------------------------------------

export {
  BridgeError,
  BridgeProtocolError,
  toBridgeProtocolError,
  type BridgeErrorCode,
  type BridgeErrorPayload,
} from "../errors.js";
import {
  BridgeProtocolError,
  isBridgeErrorCode,
  type BridgeErrorCode,
  type BridgeErrorPayload,
} from "../errors.js";

// [LAW:one-source-of-truth] Every `WelcomeLimits` field is stamped by
// limits.ts; the types and their parsers are re-exported here because this is
// the public home of the frame they appear on. [LAW:composability] A consumer
// building a welcome (a custom server, a test's fake) needs the parser to
// produce the branded value; without it the only out is a cast.
import {
  durationMsParser,
  heartbeatIntervalParser,
  positiveIntParser,
  parseDurationMs,
  parseHeartbeatInterval,
  parsePositiveInt,
  type DurationMs,
  type HeartbeatInterval,
  type PositiveInt,
} from "./limits.js";
export {
  parseDurationMs,
  parseHeartbeatInterval,
  parsePositiveInt,
  type DurationMs,
  type HeartbeatInterval,
  type PositiveInt,
};

// [LAW:single-enforcer] The wire border runs the same parsers as the consumer
// border; only the error differs. A server that advertises a limit no timer or
// limiter honors is a non-conforming peer, reported as one — not a silently
// disabled heartbeat, a ping storm from the timer clamp, or a call deadline
// that fires before any reply.
const protocolError = (message: string): Error =>
  new BridgeProtocolError(message);
const wireDurationMs = durationMsParser(protocolError);
const wireHeartbeatInterval = heartbeatIntervalParser(protocolError);
const wirePositiveInt = positiveIntParser(protocolError);

// ---------------------------------------------------------------------------
// RPC methods
// ---------------------------------------------------------------------------

/**
 * Every TmuxClient method the bridge can proxy.
 *
 * [LAW:one-source-of-truth] Re-exported from `../rpc.ts` (the connector-
 * agnostic RPC layer). Adding a method = one variant on `RpcRequest` in
 * `rpc.ts` + one dispatcher arm in `rpc-dispatch.ts`. Both connectors pick
 * up the change automatically.
 */
export type { RpcMethod } from "../rpc.js";
import {
  allowsNullResponse,
  type RpcMethod,
  type RpcResponseMap,
} from "../rpc.js";

// ---------------------------------------------------------------------------
// Event messages (control plane)
//
// Pane output (`%output`, `%extended-output`) never rides a JSON event frame;
// it goes out as a binary frame. If a SerializedEventMessage with one of
// those types ever materializes, the sender has a bug.
// ---------------------------------------------------------------------------

export type SerializedEventMessage = Exclude<
  TmuxMessage,
  { type: "output" } | { type: "extended-output" }
>;

// ---------------------------------------------------------------------------
// Client → Server frames (JSON)
// ---------------------------------------------------------------------------

export interface HelloFrame {
  readonly k: "hello";
  /** Accepts pane frames carrying tmux's output age. */
  readonly extendedOutput?: true;
}

export interface CallFrame {
  readonly k: "call";
  readonly id: string;
  readonly method: RpcMethod;
  readonly args: readonly unknown[];
}

export interface PingFrame {
  readonly k: "ping";
  readonly id: string;
}

export interface ByeFrame {
  readonly k: "bye";
}

export type ClientFrame = HelloFrame | CallFrame | PingFrame | ByeFrame;

// [LAW:parse-dont-validate] An addressable bad argument list is a call
// failure. Keep its identity so the server can answer it or reject a
// duplicate; only the sending type promises valid argument framing.
export type ReceivedCallFrame =
  | CallFrame
  | (Omit<CallFrame, "args"> & { readonly args: undefined });
export type ReceivedClientFrame =
  | Exclude<ClientFrame, CallFrame>
  | ReceivedCallFrame;

// [LAW:one-source-of-truth] A frame union keyed by its `k`: each kind names
//   its own variant. Both connectors' handler tables map over it, so a
//   handler looked up by kind is called with that kind's frame, no cast.
export type FrameByKind<F extends { readonly k: string }> = {
  readonly [G in F as G["k"]]: G;
};

// ---------------------------------------------------------------------------
// Server → Client frames (JSON)
// ---------------------------------------------------------------------------

export interface WelcomeLimits {
  /** Max ms from a call's admission through authorization and response. */
  readonly requestTimeoutMs: DurationMs;
  /** Interval at which the server will ping; `0` when its heartbeat is off. */
  readonly heartbeatIntervalMs: HeartbeatInterval;
  /** Max in-flight calls permitted per connection. */
  readonly maxInflight: PositiveInt;
}

export interface WelcomeFrame {
  readonly k: "welcome";
  readonly limits: WelcomeLimits;
  /** Current upstream coverage, when some output is suppressed. */
  readonly outputFlow?: OutputFlowSnapshot;
}

export interface EventFrame {
  readonly k: "event";
  // [LAW:one-source-of-truth] Exactly what the bridge delivers to a WS peer:
  // tmux's messages, the reply-stream reports, and cross-session layout.
  readonly msg: DeliveredRoute<false>["msg"];
}

/** The synthetic events an event frame carries beside tmux's own messages. */
export type WireSyntheticMessage = Exclude<
  EventFrame["msg"],
  SerializedEventMessage
>;

export interface ResultOkFrame {
  readonly k: "result";
  readonly id: string;
  readonly ok: true;
  // RpcResponseMap[RpcMethod]: a CommandResponse for most methods, but the
  // structured records for listWindows/listPanes/listSessions (see rpc.ts).
  readonly response: RpcResponseMap[RpcMethod];
}

export interface ResultErrFrame {
  readonly k: "result";
  readonly id: string;
  readonly ok: false;
  readonly error: BridgeErrorPayload;
}

// A tmux `%error` reply: the call reached tmux and tmux refused it. Distinct
// from ResultErrFrame (the bridge itself failed) so the client can rethrow it
// as a TmuxCommandError, as the Electron renderer and a direct TmuxClient do.
export interface ResultTmuxErrorFrame {
  readonly k: "result";
  readonly id: string;
  readonly ok: false;
  readonly tmuxError: CommandResponse;
}

export type ResultFrame = ResultOkFrame | ResultErrFrame | ResultTmuxErrorFrame;

export interface PongFrame {
  readonly k: "pong";
  readonly id: string;
}

export interface DrainingFrame {
  readonly k: "draining";
  /** Absolute ms-since-epoch deadline for existing calls to finish. */
  readonly deadlineMs: number;
}

export interface FatalErrorFrame {
  readonly k: "error";
  readonly fatal: true;
  readonly error: BridgeErrorPayload;
}

export type ServerFrame =
  | WelcomeFrame
  | EventFrame
  | ResultFrame
  | PongFrame
  | DrainingFrame
  | FatalErrorFrame;

/**
 * A result as `parseServerFrame` reads it: the id of the call it answers, the
 * rest unread. Which method it answers is not on the frame, so the holder of
 * the call parses `raw` with `parseResultFrame`, and a malformed result still
 * settles the call it answers.
 */
export interface ReceivedResultFrame {
  readonly k: "result";
  readonly id: string;
  readonly raw: unknown;
}

export type ReceivedServerFrame =
  | Exclude<ServerFrame, ResultFrame>
  | ReceivedResultFrame;

// ---------------------------------------------------------------------------
// Binary frame: pane output
//
// Layout (network / big-endian byte order):
//
//   byte 0:        magic (0x7F)
//   byte 1:        flags (bit 0 marks an extended output age)
//   bytes 2-5:     paneId  (uint32 BE)
//   bytes 6-13:    age if bit 0 is set (uint64 BE, in tmux's safe range)
//   remaining:     pane bytes verbatim (no encoding, no framing)
//
// [LAW:one-source-of-truth] encodePaneOutput and decodePaneOutput are the
// only functions that know this layout, and they accept the same frame set:
// what one writes is exactly what the other reads. Anything that ever peeks
// at the first byte of a binary frame goes through `isPaneOutputFrame`.
// ---------------------------------------------------------------------------

/** Magic byte identifying a pane-output binary frame. */
export const PANE_OUTPUT_MAGIC = 0x7f;

const HEADER = 6;
const EXTENDED_AGE = 0x01;
const EXTENDED_HEADER = HEADER + 8;

export function isPaneOutputFrame(buf: Uint8Array): boolean {
  return buf.length > 0 && buf[0] === PANE_OUTPUT_MAGIC;
}

export function encodePaneOutput({
  paneId,
  data,
  age,
}: ChunkPayload): Uint8Array {
  const header = age === undefined ? HEADER : EXTENDED_HEADER;
  const out = new Uint8Array(header + data.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = PANE_OUTPUT_MAGIC;
  out[1] = age === undefined ? 0 : EXTENDED_AGE;
  view.setUint32(2, resourceId("pane", paneId), false);
  if (age !== undefined) {
    if (!isUint(age)) throw new RangeError("Invalid pane-output age");
    view.setBigUint64(HEADER, BigInt(age), false);
  }
  out.set(data, header);
  return out;
}

export function decodePaneOutput(buf: Uint8Array): PaneOutputMessage {
  if (buf.length < HEADER) {
    throw new BridgeProtocolError(
      `pane-output frame truncated: got ${buf.length} bytes, need >=${HEADER}`,
    );
  }
  if (buf[0] !== PANE_OUTPUT_MAGIC) {
    throw new BridgeProtocolError(
      `pane-output frame has wrong magic byte 0x${buf[0]
        .toString(16)
        .padStart(2, "0")}`,
    );
  }
  const flags = buf[1];
  if (flags !== 0 && flags !== EXTENDED_AGE) {
    throw new BridgeProtocolError(
      `pane-output frame has reserved flag bits set: 0x${buf[1]
        .toString(16)
        .padStart(2, "0")}`,
    );
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const paneId = view.getUint32(2, false);
  if (flags === 0) return { type: "output", paneId, data: buf.slice(HEADER) };
  if (buf.length < EXTENDED_HEADER) {
    throw new BridgeProtocolError(
      `extended pane-output frame truncated: got ${buf.length} bytes, need >=${EXTENDED_HEADER}`,
    );
  }
  // [LAW:single-enforcer] Both the native and wire readers accept the same
  // unsigned safe-integer range. Values beyond it cannot become rounded ages.
  const age = Number(view.getBigUint64(HEADER, false));
  if (!isUint(age)) throw new BridgeProtocolError("Invalid pane-output age");
  return {
    type: "extended-output",
    paneId,
    age,
    data: buf.slice(EXTENDED_HEADER),
  };
}

// ---------------------------------------------------------------------------
// Parsing helpers
//
// Wire → typed. These functions do ALL validation for the bridge. Downstream
// code operates on parsed types and never re-checks wire shape.
//
// [LAW:dataflow-not-control-flow] The parsers are an indexed lookup over the
// frame discriminator — same shape as VALIDATORS in ../rpc.ts. The mapped
// type forces one entry per union variant, so drift between the union and
// the parser table is a compile-time error.
// [LAW:single-enforcer] parseReceivedClientFrame / parseServerFrame are the only
// validation sites for inbound frames, and `wireObject` is the one way any of
// them reads a field. Downstream operates on typed unions.
// ---------------------------------------------------------------------------

// Extract, not FrameByKind: over a generic F only the conditional type is
// assignable back to F, which parseFrame returns.
type FrameParserTable<F extends { readonly k: string }> = {
  readonly [K in F["k"]]: (raw: unknown) => Extract<F, { k: K }>;
};

const CLIENT_FRAME_PARSERS: FrameParserTable<ReceivedClientFrame> = {
  hello: parseHello,
  call: parseCall,
  ping: parsePing,
  bye: () => ({ k: "bye" }),
};

const SERVER_FRAME_PARSERS: FrameParserTable<ReceivedServerFrame> = {
  welcome: parseWelcome,
  event: parseEvent,
  result: parseReceivedResult,
  pong: parsePong,
  draining: parseDraining,
  error: parseFatal,
};

export function parseClientFrame(raw: string): ClientFrame {
  const frame = parseReceivedClientFrame(raw);
  if (frame.k === "call" && frame.args === undefined) {
    throw new BridgeProtocolError("call.args must be an array");
  }
  return frame;
}

export function parseReceivedClientFrame(raw: string): ReceivedClientFrame {
  return parseFrame(raw, CLIENT_FRAME_PARSERS, "client");
}

export function parseServerFrame(raw: string): ReceivedServerFrame {
  return parseFrame(raw, SERVER_FRAME_PARSERS, "server");
}

function parseFrame<F extends { readonly k: string }>(
  raw: string,
  parsers: FrameParserTable<F>,
  side: "client" | "server",
): F {
  const frame = safeJsonParse(raw);
  const k = wireObject<F>(frame, "frame").value("k");
  if (!isKeyOf(parsers, k)) {
    throw new BridgeProtocolError(`unknown ${side} frame kind: ${String(k)}`);
  }
  return parsers[k](frame);
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new BridgeProtocolError(
      `invalid JSON frame: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// An own key only, so a peer's `k: "constructor"` names no parser.
function isKeyOf<T extends object>(table: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.hasOwn(table, key);
}

function wireValue<T>(
  value: unknown,
  is: (v: unknown) => v is T,
  path: string,
  shape: string,
): T {
  if (!is(value)) throw new BridgeProtocolError(`${path} must be ${shape}`);
  return value;
}

const isNumber = (v: unknown): v is number => typeof v === "number";
const isString = (v: unknown): v is string => typeof v === "string";
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A runtime check and the words its failure names the shape with. */
interface WireKind<T> {
  readonly is: (v: unknown) => v is T;
  readonly shape: string;
}

const GUARD_FLAGS: WireKind<GuardFlags> = { is: isGuardFlags, shape: "0 or 1" };
const NUMBER: WireKind<number> = { is: isNumber, shape: "a number" };
const UINT: WireKind<number> = { is: isUint, shape: "an unsigned integer" };
const RESOURCE_ID: WireKind<number> = {
  is: (v): v is number => isNumber(v) && isResourceId(v),
  shape: "an unsigned 32-bit resource ID",
};
const RESOURCE_ID_OR_NULL: WireKind<number | null> = {
  is: (v): v is number | null => v === null || RESOURCE_ID.is(v),
  shape: `${RESOURCE_ID.shape} or null`,
};
const INDEX_OR_NULL: WireKind<number | null> = {
  is: (v): v is number | null => v === null || isUint(v),
  shape: `${UINT.shape} or null`,
};
const STRING: WireKind<string> = { is: isString, shape: "a string" };
const STRING_OR_NULL: WireKind<string | null> = {
  is: (v): v is string | null => v === null || isString(v),
  shape: "a string or null",
};
const NON_EMPTY_STRING: WireKind<string> = {
  is: (v): v is string => isString(v) && v.length > 0,
  shape: "a non-empty string",
};
const BOOLEAN: WireKind<boolean> = {
  is: (v): v is boolean => typeof v === "boolean",
  shape: "a boolean",
};
const TRUE: WireKind<true> = {
  is: (v): v is true => v === true,
  shape: "true",
};
const RESOURCE_IDS: WireKind<readonly number[]> = {
  is: (v): v is readonly number[] =>
    Array.isArray(v) && v.every(RESOURCE_ID.is),
  shape: "an array of unsigned 32-bit resource IDs",
};
const STRINGS: WireKind<readonly string[]> = {
  is: (v): v is readonly string[] => Array.isArray(v) && v.every(isString),
  shape: "a string[]",
};
const ARRAY: WireKind<readonly unknown[]> = {
  is: (v): v is readonly unknown[] => Array.isArray(v),
  shape: "an array",
};
const NULL: WireKind<null> = {
  is: (v): v is null => v === null,
  shape: "null",
};
const BRIDGE_ERROR_CODE: WireKind<BridgeErrorCode> = {
  is: isBridgeErrorCode,
  shape: "a BridgeErrorCode",
};

/**
 * A wire object that is known to be an object, read field by field as the
 * type `M` it is parsed into. `read` is keyed by `M`, so a builder names only
 * fields `M` has and checks each against the kind `M` declares for it; a
 * failure names the field's path.
 */
interface WireObject<M> {
  read<F extends keyof M & string>(field: F, kind: WireKind<M[F]>): M[F];
  optional<F extends keyof M & string>(
    field: F,
    kind: WireKind<Exclude<M[F], undefined>>,
  ): M[F] | undefined;
  object<F extends keyof M & string>(field: F): WireObject<M[F]>;
  /** The field unread, for a parser that reads it as another shape. */
  value(field: keyof M & string): unknown;
  /**
   * The object read as the member of the union `M` that its field `field`
   * names, by that member's builder; any other value of `field` fails.
   */
  union<F extends keyof M & string>(field: F, builders: WireUnion<M, F>): M;
}

// The member of the union `M` whose field `F` is `K`: an intersection whose
// `F` cannot be `K` reduces to never.
type Member<M, F extends keyof M, K> = M extends unknown
  ? M & Readonly<Record<F, K>>
  : never;

// [LAW:types-are-the-program] One builder per value of the discriminant `F`,
// each reading the fields its own member has.
type WireUnion<M, F extends keyof M> = {
  readonly [K in M[F] & string]: (
    m: WireObject<Member<M, F, K>>,
  ) => Member<M, F, K>;
};

function wireObject<M>(x: unknown, path: string): WireObject<M> {
  return wireFields(wireValue(x, isObject, path, "an object"), path);
}

function wireFields<M>(
  o: Record<string, unknown>,
  path: string,
): WireObject<M> {
  const at = (field: string): string => `${path}.${field}`;
  return {
    read: (field, kind) => wireValue(o[field], kind.is, at(field), kind.shape),
    optional: (field, kind) =>
      o[field] === undefined
        ? undefined
        : wireValue(o[field], kind.is, at(field), kind.shape),
    object: (field) => wireObject(o[field], at(field)),
    value: (field) => o[field],
    union: (field, builders) => {
      const value = o[field];
      if (!isKeyOf(builders, value)) {
        throw new BridgeProtocolError(
          `${at(field)} is not a ${field} this peer knows: ${JSON.stringify(value)}`,
        );
      }
      // The builder `value` keys reads the member `value` names. Members
      // share field names, so the path names the member.
      const build = builders[value] as (m: WireObject<M>) => M;
      return build(wireFields(o, `${path}(${value})`));
    },
  };
}

// [LAW:types-are-the-program] A builder's return is checked against this, so
// an optional field it leaves out is a compile error, not a field dropped at
// the wire.
type Complete<T> = { [K in keyof Required<T>]: T[K] };

function wireArray<T>(
  x: unknown,
  path: string,
  item: (x: unknown, path: string) => T,
): readonly T[] {
  return wireValue(x, ARRAY.is, path, ARRAY.shape).map((v, i) =>
    item(v, `${path}[${i}]`),
  );
}

// A call as the wire carries it: `method` is any string until
// parseRpcRequest checks it against the allowlist.
type WireCall = Omit<ReceivedCallFrame, "method"> & { readonly method: string };

function parseCall(x: unknown): ReceivedCallFrame {
  const m = wireObject<WireCall>(x, "call");
  const method = m.read("method", STRING);
  const identity = {
    k: "call",
    id: m.read("id", NON_EMPTY_STRING),
    // [LAW:types-are-the-program] exception: parseRpcRequest in server.ts owns
    // the method allowlist and answers an unknown method per call
    // (BRIDGE_UNKNOWN_METHOD, connection stays open); refusing it here would
    // close the connection on client/server version skew.
    method: method as RpcMethod,
  } as const;
  const args = m.value("args");
  return ARRAY.is(args)
    ? { ...identity, args }
    : { ...identity, args: undefined };
}

function parsePing(x: unknown): PingFrame {
  return {
    k: "ping",
    id: wireObject<PingFrame>(x, "ping").read("id", NON_EMPTY_STRING),
  };
}

function parseHello(x: unknown): HelloFrame {
  const extendedOutput = wireObject<HelloFrame>(x, "hello").optional(
    "extendedOutput",
    TRUE,
  );
  return extendedOutput ? { k: "hello", extendedOutput } : { k: "hello" };
}

function parseWelcome(x: unknown): WelcomeFrame {
  const welcome = wireObject<WelcomeFrame>(x, "welcome");
  const l = welcome.object("limits");
  const rawFlow = welcome.value("outputFlow");
  const outputFlow =
    rawFlow === undefined ? undefined : parseOutputFlow(rawFlow);
  // [LAW:parse-dont-validate] The wire border stamps the limits the client
  // will run its own timers at; a value outside a field's shape (including a
  // non-number) names the field, the value, and the shape.
  return {
    k: "welcome",
    limits: {
      requestTimeoutMs: wireDurationMs(
        "welcome.limits.requestTimeoutMs",
        l.value("requestTimeoutMs"),
      ),
      heartbeatIntervalMs: wireHeartbeatInterval(
        "welcome.limits.heartbeatIntervalMs",
        l.value("heartbeatIntervalMs"),
      ),
      maxInflight: wirePositiveInt(
        "welcome.limits.maxInflight",
        l.value("maxInflight"),
      ),
    },
    ...(outputFlow && { outputFlow }),
  };
}

function parseOutputFlow(x: unknown): OutputFlowSnapshot {
  const flow = wireObject<OutputFlowSnapshot>(x, "welcome.outputFlow");
  return {
    paused: flow.read("paused", RESOURCE_IDS),
    off: flow.read("off", RESOURCE_IDS),
    noOutput: flow.read("noOutput", BOOLEAN),
  };
}

function parseCommandResponse(m: WireObject<CommandResponse>): CommandResponse {
  return {
    commandNumber: m.read("commandNumber", UINT),
    timestamp: m.read("timestamp", UINT),
    output: m.read("output", STRINGS),
    success: m.read("success", BOOLEAN),
  };
}

// [LAW:one-source-of-truth] Geometry is never taken off the wire: the raw
// layout strings are read and `windowLayoutFields` re-derives `layout` and
// `visibleLayout`, so a bridge on another version cannot hand the browser
// geometry that disagrees with its own strings.
function parseLayoutFields(
  m: WireObject<WindowLayoutFields>,
): WindowLayoutFields {
  return windowLayoutFields(
    m.read("windowLayout", STRING),
    m.read("windowVisibleLayout", STRING),
    m.read("windowFlags", STRING),
  );
}

type EventMessage = EventFrame["msg"];
type EventOf<K extends EventMessage["type"]> = Extract<
  EventMessage,
  { type: K }
>;

// [LAW:one-source-of-truth] Keyed by `ProtocolErrorMessage["kind"]`: a kind
// added to it is a compile error until its builder is here.
const PROTOCOL_ERROR_BUILDERS: WireUnion<ProtocolErrorMessage, "kind"> = {
  terminator: (m) => ({
    type: "protocol-error",
    kind: "terminator",
    commandNumber: m.read("commandNumber", UINT),
    line: m.read("line", STRING),
  }),
  begin: (m) => ({
    type: "protocol-error",
    kind: "begin",
    line: m.read("line", STRING),
  }),
  line: (m) => ({
    type: "protocol-error",
    kind: "line",
    line: m.read("line", STRING),
  }),
};

// [LAW:one-source-of-truth] Keyed by exactly the messages an event frame
// carries, so this table is also what `parseEvent` admits. Each builder
// returns a literal the compiler checks against its message type: a parsed
// message holds every declared field and nothing else.
const EVENT_MESSAGE_PARSERS: WireUnion<EventMessage, "type"> = {
  begin: (m) => ({
    type: "begin",
    timestamp: m.read("timestamp", UINT),
    commandNumber: m.read("commandNumber", UINT),
    flags: m.read("flags", GUARD_FLAGS),
  }),
  end: (m) => ({
    type: "end",
    timestamp: m.read("timestamp", UINT),
    commandNumber: m.read("commandNumber", UINT),
    flags: m.read("flags", GUARD_FLAGS),
  }),
  error: (m) => ({
    type: "error",
    timestamp: m.read("timestamp", UINT),
    commandNumber: m.read("commandNumber", UINT),
    flags: m.read("flags", GUARD_FLAGS),
  }),
  "output-disabled": (m) => ({
    type: "output-disabled",
    paneId: m.optional("paneId", RESOURCE_ID),
  }),
  "output-enabled": (m) => ({
    type: "output-enabled",
    paneId: m.optional("paneId", RESOURCE_ID),
  }),
  pause: (m) => ({ type: "pause", paneId: m.read("paneId", RESOURCE_ID) }),
  continue: (m) => ({
    type: "continue",
    paneId: m.read("paneId", RESOURCE_ID),
  }),
  "pane-mode-changed": (m) => ({
    type: "pane-mode-changed",
    paneId: m.read("paneId", RESOURCE_ID),
  }),
  "window-add": (m) => ({
    type: "window-add",
    windowId: m.read("windowId", RESOURCE_ID),
  }),
  "window-close": (m) => ({
    type: "window-close",
    windowId: m.read("windowId", RESOURCE_ID),
  }),
  "window-renamed": (m) => ({
    type: "window-renamed",
    windowId: m.read("windowId", RESOURCE_ID),
    name: m.read("name", STRING),
  }),
  "window-pane-changed": (m) => ({
    type: "window-pane-changed",
    windowId: m.read("windowId", RESOURCE_ID),
    paneId: m.read("paneId", RESOURCE_ID),
  }),
  "unlinked-window-add": (m) => ({
    type: "unlinked-window-add",
    windowId: m.read("windowId", RESOURCE_ID),
  }),
  "unlinked-window-close": (m) => ({
    type: "unlinked-window-close",
    windowId: m.read("windowId", RESOURCE_ID),
  }),
  "unlinked-window-renamed": (m) => ({
    type: "unlinked-window-renamed",
    windowId: m.read("windowId", RESOURCE_ID),
    name: m.read("name", STRING),
  }),
  "layout-change": (m) => ({
    type: "layout-change",
    windowId: m.read("windowId", RESOURCE_ID),
    ...parseLayoutFields(m),
  }),
  "session-changed": (m) => ({
    type: "session-changed",
    sessionId: m.read("sessionId", RESOURCE_ID),
    name: m.read("name", STRING),
  }),
  "session-renamed": (m) => ({
    type: "session-renamed",
    sessionId: m.read("sessionId", RESOURCE_ID),
    name: m.read("name", STRING),
  }),
  "sessions-changed": () => ({ type: "sessions-changed" }),
  "session-window-changed": (m) => ({
    type: "session-window-changed",
    sessionId: m.read("sessionId", RESOURCE_ID),
    windowId: m.read("windowId", RESOURCE_ID),
  }),
  "client-session-changed": (m) => ({
    type: "client-session-changed",
    clientName: m.read("clientName", STRING),
    sessionId: m.read("sessionId", RESOURCE_ID),
    name: m.read("name", STRING),
  }),
  "client-detached": (m) => ({
    type: "client-detached",
    clientName: m.read("clientName", STRING),
  }),
  "paste-buffer-changed": (m) => ({
    type: "paste-buffer-changed",
    name: m.read("name", STRING),
  }),
  "paste-buffer-deleted": (m) => ({
    type: "paste-buffer-deleted",
    name: m.read("name", STRING),
  }),
  "subscription-changed": (m) => ({
    type: "subscription-changed",
    name: m.read("name", STRING),
    sessionId: m.read("sessionId", RESOURCE_ID_OR_NULL),
    windowId: m.read("windowId", RESOURCE_ID_OR_NULL),
    windowIndex: m.read("windowIndex", INDEX_OR_NULL),
    paneId: m.read("paneId", RESOURCE_ID_OR_NULL),
    value: m.read("value", STRING),
  }),
  message: (m) => ({ type: "message", message: m.read("message", STRING) }),
  "config-error": (m) => ({
    type: "config-error",
    error: m.read("error", STRING),
  }),
  exit: (m) => ({ type: "exit", reason: m.optional("reason", STRING) }),
  "protocol-error": (m) => m.union("kind", PROTOCOL_ERROR_BUILDERS),
  "unsolicited-response": (m) => ({
    type: "unsolicited-response",
    response: parseCommandResponse(m.object("response")),
  }),
  "unguarded-line": (m) => ({
    type: "unguarded-line",
    line: m.read("line", STRING),
  }),
  "cross-session-layout-change": (m) => ({
    type: "cross-session-layout-change",
    sessionId: m.read("sessionId", RESOURCE_ID),
    windowId: m.read("windowId", RESOURCE_ID),
    ...parseLayoutFields(m),
  }),
  "cross-session-layout-decode-error": (m) => ({
    type: "cross-session-layout-decode-error",
    skippedBytes: m.read("skippedBytes", NUMBER),
  }),
  "cross-session-layout-overrun": (m) => ({
    type: "cross-session-layout-overrun",
    lostEntries: m.read("lostEntries", NUMBER),
  }),
  "cross-session-layout-fetch-failed": (m) => ({
    type: "cross-session-layout-fetch-failed",
    windowId: m.read("windowId", RESOURCE_ID),
    reason: m.read("reason", STRING),
  }),
  "cross-session-layout-hook-restored": () => ({
    type: "cross-session-layout-hook-restored",
  }),
  "cross-session-layout-repair-failed": (m) => ({
    type: "cross-session-layout-repair-failed",
    reason: m.read("reason", STRING),
  }),
  "cross-session-layout-uncovered": (m) => ({
    type: "cross-session-layout-uncovered",
    windowIds: m.read("windowIds", RESOURCE_IDS),
  }),
} satisfies {
  readonly [K in EventMessage["type"]]: (
    m: WireObject<EventOf<K>>,
  ) => Complete<EventOf<K>>;
};

function parseEvent(x: unknown): EventFrame {
  return {
    k: "event",
    msg: wireObject<EventFrame>(x, "event")
      .object("msg")
      .union("type", EVENT_MESSAGE_PARSERS),
  };
}

const PANE_PROCESS_STATE_PARSERS: WireUnion<PaneProcessState, "state"> = {
  running: (m) => ({
    state: "running",
    pid: m.read("pid", NUMBER),
    cwd: m.read("cwd", STRING_OR_NULL),
    currentCommand: m.read("currentCommand", STRING),
  }),
  dead: () => ({ state: "dead" }),
  empty: () => ({ state: "empty" }),
};

const records =
  <T>(parse: (m: WireObject<T>) => Complete<T>) =>
  (x: unknown, path: string): readonly T[] =>
    wireArray(x, path, (item, at) => parse(wireObject<T>(item, at)));

const commandResponse = (x: unknown, path: string): CommandResponse =>
  parseCommandResponse(wireObject(x, path));
const nullResponse = (x: unknown, path: string): null =>
  wireValue(x, NULL.is, path, NULL.shape);

// [LAW:one-source-of-truth] Keyed by RpcMethod, each entry the shape RpcSpec
// declares for that method's response, null included.
const RESPONSE_PARSERS: {
  readonly [M in RpcMethod]: (x: unknown, path: string) => RpcResponseMap[M];
} = {
  execute: commandResponse,
  listWindows: records<WindowRecord>((m) => ({
    sessionId: m.read("sessionId", RESOURCE_ID),
    sessionName: m.read("sessionName", STRING),
    windowId: m.read("windowId", RESOURCE_ID),
    windowName: m.read("windowName", STRING),
    width: m.read("width", NUMBER),
    height: m.read("height", NUMBER),
  })),
  listPanes: records<PaneRecord>((m) => ({
    sessionId: m.read("sessionId", RESOURCE_ID),
    sessionName: m.read("sessionName", STRING),
    windowId: m.read("windowId", RESOURCE_ID),
    windowName: m.read("windowName", STRING),
    paneId: m.read("paneId", RESOURCE_ID),
    process: m.object("process").union("state", PANE_PROCESS_STATE_PARSERS),
    startCommand: m.read("startCommand", STRING),
    width: m.read("width", NUMBER),
    height: m.read("height", NUMBER),
    title: m.read("title", STRING),
  })),
  listSessions: records<SessionRecord>((m) => ({
    sessionId: m.read("sessionId", RESOURCE_ID),
    sessionName: m.read("sessionName", STRING),
    windowCount: m.read("windowCount", NUMBER),
    attached: m.read("attached", BOOLEAN),
  })),
  sendKeys: commandResponse,
  splitWindow: commandResponse,
  setSize: commandResponse,
  setWindowSize: commandResponse,
  clearWindowSize: commandResponse,
  sizeClaim: commandResponse,
  setPaneAction: commandResponse,
  subscribeRaw: commandResponse,
  unsubscribe: commandResponse,
  setFlags: commandResponse,
  clearFlags: commandResponse,
  requestReport: commandResponse,
  queryClipboard: commandResponse,
  enableCrossSessionLayoutChange: nullResponse,
  disableCrossSessionLayoutChange: nullResponse,
};

function parseReceivedResult(x: unknown): ReceivedResultFrame {
  return {
    k: "result",
    id: wireObject<ResultFrame>(x, "result").read("id", NON_EMPTY_STRING),
    raw: x,
  };
}

/**
 * Parse a received result as the answer to a call of `method`: an ok
 * `response` as the shape `method` answers with, or the failure the bridge or
 * tmux reported. Throws `BridgeProtocolError` naming the field.
 */
export function parseResultFrame(method: RpcMethod, x: unknown): ResultFrame {
  const path = `result(${method})`;
  const m = wireObject<WireResult>(x, path);
  const id = m.read("id", NON_EMPTY_STRING);
  if (m.read("ok", BOOLEAN)) {
    const response = m.value("response");
    return {
      k: "result",
      id,
      ok: true,
      response:
        response === null && allowsNullResponse(method)
          ? null
          : RESPONSE_PARSERS[method](response, `${path}.response`),
    };
  }
  return m.value("tmuxError") === undefined
    ? {
        k: "result",
        id,
        ok: false,
        error: parseErrorPayload(m.object("error")),
      }
    : {
        k: "result",
        id,
        ok: false,
        tmuxError: parseCommandResponse(m.object("tmuxError")),
      };
}

// Every field a ResultFrame variant carries, so one view reads them all;
// `response` stays unread until the call's method says what it holds.
type WireResult = Pick<ResultFrame, "id"> & {
  readonly ok: boolean;
  readonly response: unknown;
} & Pick<ResultTmuxErrorFrame, "tmuxError"> &
  Pick<ResultErrFrame, "error">;

function parsePong(x: unknown): PongFrame {
  return {
    k: "pong",
    id: wireObject<PongFrame>(x, "pong").read("id", NON_EMPTY_STRING),
  };
}

function parseDraining(x: unknown): DrainingFrame {
  return {
    k: "draining",
    deadlineMs: wireObject<DrainingFrame>(x, "draining").read(
      "deadlineMs",
      NUMBER,
    ),
  };
}

function parseFatal(x: unknown): FatalErrorFrame {
  const m = wireObject<FatalErrorFrame>(x, "error");
  return {
    k: "error",
    fatal: m.read("fatal", TRUE),
    error: parseErrorPayload(m.object("error")),
  };
}

function parseErrorPayload(
  m: WireObject<BridgeErrorPayload>,
): BridgeErrorPayload {
  return {
    code: m.read("code", BRIDGE_ERROR_CODE),
    message: m.read("message", STRING),
  };
}

// ---------------------------------------------------------------------------
// Encoding helpers (typed → wire)
// ---------------------------------------------------------------------------

export function encodeServerFrame(frame: ServerFrame): string {
  return JSON.stringify(frame);
}

export function encodeClientFrame(frame: ClientFrame): string {
  return JSON.stringify(frame);
}

// [LAW:one-source-of-truth] The one home of the close-reason limit, for both
// halves of the bridge and for any socket a host closes beside it. A close frame is a control frame (RFC 6455 §5.5:
// payload ≤ 125 bytes) whose first two bytes are the status code, leaving 123
// bytes of UTF-8 reason; a browser's close() throws SyntaxError past that and
// ws throws RangeError. encodeInto writes only whole code points, so `read`
// is the longest prefix that fits without splitting a character.
const CLOSE_REASON_MAX_BYTES = 123;
const utf8 = new TextEncoder();

/** `reason` cut to the longest prefix a WebSocket close frame can carry. */
export function truncateCloseReason(reason: string): string {
  const { read } = utf8.encodeInto(
    reason,
    new Uint8Array(CLOSE_REASON_MAX_BYTES),
  );
  return reason.slice(0, read);
}

// src/connectors/rpc.ts
// Shared RPC types + validation for every TmuxClient bridge connector.
//
// This module is renderer-safe: it has zero Node-only imports and no
// reference to `TmuxClient` (even as a type), so the electron renderer can
// transitively reach `RpcRequest` for type-checking without dragging the
// Node-side TmuxClient into its bundle. The dispatcher that actually invokes
// TmuxClient methods lives in `./rpc-dispatch.ts`.
//
// Adding a TmuxClient method to the bridge requires a coordinated edit in
// THIS file (one variant on RpcRequest + one validator entry) AND in
// `./rpc-dispatch.ts` (one dispatcher entry). Both are mapped-type-keyed by
// `RpcMethod`, so missing entries fail at compile time.
//
// `RpcProxyApi` (below) closes the loop on the renderer side: any consumer
// that exposes the bridged surface must structurally implement it. Forgetting
// to add a proxy method when adding a new RpcRequest variant becomes a
// compile error rather than a silently-missing method at runtime.
//
// [LAW:one-source-of-truth] Method names, arg shapes, and validators all
// live here. The dispatcher uses the same RpcMethod tag set, and the
// proxy API contract derives from the same union.
// [LAW:single-enforcer] parseRpcRequest is the only validation site for
// renderer/peer-supplied method calls. Downstream operates on RpcRequest.
// [LAW:dataflow-not-control-flow] One indexed lookup for parsing; control
// flow is a straight pipe per request, the variance rides in the union.

import {
  type FormatSubscription,
  type SubscriptionName,
  TmuxInvalidCommandError,
  parseClientSize,
  parseFormatSubscription,
  parseSizeWindowId,
  parseSubscriptionName,
} from "../protocol/command-input.js";
import type { SplitOptions } from "../protocol/encoder.js";
import {
  PaneAction,
  type CommandResponse,
  type CommandResult,
  type PaneRecord,
  type SessionRecord,
  type WindowRecord,
} from "../protocol/types.js";
import { CROSS_SESSION_LAYOUT_SUBSCRIPTION_NAME } from "../cross-session-layout-messages.js";
import { isResourceId, paneTarget } from "../protocol/targets.js";
import type { BridgeErrorCode } from "./errors.js";

// ---------------------------------------------------------------------------
// RpcSpec — one declaration site per bridged TmuxClient method, carrying
// both its args tuple and its response shape together. RpcRequest and
// RpcResponseMap are both *derived* from this table rather than hand-written
// separately, so a method's args and response can't drift apart the way a
// hand-maintained `RpcResponseMap` conditional chain could: forgetting to
// add a non-CommandResponse method there was not a compile error, it was a
// silent wrong default. Here, `response` is a mandatory field per method, so
// a missing one fails to compile instead.
//
// `detach` is intentionally NOT bridged: it tears down the tmux client for
// every renderer that shares the main-process bridge. It is an admin-only
// operation owned by the host application; renderers must not be able to
// invoke it. Removing it from the dispatch table makes a renderer attempt
// fail with `UNKNOWN_METHOD` at the trust boundary.
//
// [LAW:types-are-the-program] A method's response type states what is
// actually true for it rather than the uniform shape that was only true by
// coincidence.
// [LAW:one-source-of-truth] Args and response live once, at the method's own
// declaration, instead of args in one union and response in a separate
// conditional chain that must be kept in sync by hand.
// ---------------------------------------------------------------------------

// [LAW:one-way-deps] Older bridge hosts accept string targets only.
type WireSplit = SplitOptions & { readonly target?: string };
export function wireSplit(options: SplitOptions): WireSplit {
  // Preserve all other inputs for parseRpcRequest, including malformed JS calls.
  return typeof options?.target === "number"
    ? { ...options, target: paneTarget(options.target) }
    : (options as WireSplit);
}
export type SizeClaimOperation =
  | readonly [op: "setSize", width: number, height: number]
  | readonly [
      op: "setWindowSize" | "setTerminalSize",
      windowId: number,
      width: number,
      height: number,
    ]
  | readonly [op: "clearWindowSize", windowId: number]
  | readonly [op: "release"];

interface RpcSpec {
  readonly execute: {
    readonly args: readonly [command: string];
    readonly response: CommandResponse;
  };
  readonly listWindows: {
    readonly args: readonly [];
    readonly response: readonly WindowRecord[];
  };
  readonly listPanes: {
    readonly args: readonly [];
    readonly response: readonly PaneRecord[];
  };
  readonly listSessions: {
    readonly args: readonly [];
    readonly response: readonly SessionRecord[];
  };
  readonly sendKeys: {
    readonly args: readonly [target: string, keys: string];
    readonly response: CommandResult;
  };
  readonly splitWindow: {
    readonly args: readonly [options?: WireSplit];
    readonly response: CommandResponse;
  };
  readonly setSize: {
    readonly args: readonly [width: number, height: number];
    readonly response: CommandResult;
  };
  readonly setWindowSize: {
    readonly args: readonly [windowId: number, width: number, height: number];
    readonly response: CommandResult;
  };
  readonly clearWindowSize: {
    readonly args: readonly [windowId: number];
    readonly response: CommandResult;
  };
  readonly sizeClaim: {
    readonly args: readonly [id: number, ...operation: SizeClaimOperation];
    readonly response: CommandResult;
  };
  readonly setPaneAction: {
    readonly args: readonly [paneId: number, action: PaneAction];
    readonly response: CommandResponse;
  };
  readonly subscribeRaw: {
    readonly args: readonly [name: string, what: string, format: string];
    readonly response: CommandResult;
  };
  readonly unsubscribe: {
    readonly args: readonly [name: string];
    readonly response: CommandResult;
  };
  readonly setFlags: {
    readonly args: readonly [flags: readonly string[]];
    readonly response: CommandResponse;
  };
  readonly clearFlags: {
    readonly args: readonly [flags: readonly string[]];
    readonly response: CommandResponse;
  };
  readonly requestReport: {
    readonly args: readonly [paneId: number, report: string];
    readonly response: CommandResponse;
  };
  readonly queryClipboard: {
    readonly args: readonly [];
    readonly response: CommandResponse;
  };
  // Bridge-stateful: answered by the bridge's per-peer ledger, not by one tmux
  // command, so there is no CommandResponse to return — `null` says so.
  readonly enableCrossSessionLayoutChange: {
    readonly args: readonly [];
    readonly response: null;
  };
  readonly disableCrossSessionLayoutChange: {
    readonly args: readonly [];
    readonly response: null;
  };
}

export type RpcMethod = keyof RpcSpec;

// RpcRequest stays a discriminated union — every downstream consumer narrows
// on `method` the same way it always did. Deriving it from RpcSpec is what
// keeps a method's args tied to its own response at one declaration site.
export type RpcRequest = {
  readonly [M in RpcMethod]: {
    readonly method: M;
    readonly args: RpcSpec[M]["args"];
  };
}[RpcMethod];

// [LAW:parse-dont-validate] Keep the wire tuple while carrying the proof
// that the bridge can admit the subscription before the ledger compares it.
interface ParsedSubscriptionArgs {
  readonly subscribeRaw: FormatSubscription;
  readonly unsubscribe: readonly [SubscriptionName];
}

type ParsedArgs<M extends RpcMethod> = M extends keyof ParsedSubscriptionArgs
  ? ParsedSubscriptionArgs[M]
  : RpcSpec[M]["args"];

export type ParsedRpcRequest = {
  readonly [M in RpcMethod]: {
    readonly method: M;
    readonly args: ParsedArgs<M>;
  };
}[RpcMethod];

export type RpcResponseMap = {
  readonly [M in RpcMethod]: RpcSpec[M]["response"];
};

/** A null success only belongs to methods that can complete without a tmux reply. */
const NULL_RESPONSES: {
  readonly [M in RpcMethod as null extends RpcResponseMap[M] ? M : never]: true;
} = {
  sendKeys: true,
  setSize: true,
  setWindowSize: true,
  clearWindowSize: true,
  sizeClaim: true,
  subscribeRaw: true,
  unsubscribe: true,
  enableCrossSessionLayoutChange: true,
  disableCrossSessionLayoutChange: true,
};

export function allowsNullResponse(method: RpcMethod): boolean {
  return Object.hasOwn(NULL_RESPONSES, method);
}

export function wireKeys(
  target: string | number,
  keys: string,
): RpcSpec["sendKeys"]["args"] | null {
  const at = paneTarget(target);
  return keys === "" ? null : [at, keys];
}

// ---------------------------------------------------------------------------
// RpcProxyApi — the bridged surface a renderer-side proxy must implement.
//
// Derived directly from RpcRequest so adding a new variant flows into a new
// required method on every proxy implementation. The internal sizeClaim
// message backs claimSize() handles through the shared adapter.
//
// [LAW:one-type-per-behavior] One type defines what every bridge proxy looks
// like; concrete proxies are instances, not separate types.
// ---------------------------------------------------------------------------

export type RpcProxyApi = {
  readonly [M in Exclude<RpcMethod, "sizeClaim">]: (
    ...args: [...RpcSpec[M]["args"]]
    // Methods with an always-null wire answer surface as `void`.
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the proxy's return type, spelled through a conditional
  ) => Promise<RpcResponseMap[M] extends null ? void : RpcResponseMap[M]>;
};

// ---------------------------------------------------------------------------
// RpcError — single error class for every parse failure.
// ---------------------------------------------------------------------------

export type RpcErrorCode =
  /** Envelope was missing/non-object/lacking method or args. */
  | "INVALID_REQUEST"
  /** Method name not present in the dispatch table allowlist. */
  | "UNKNOWN_METHOD"
  /** Args array did not match the expected shape for the method. */
  | "INVALID_ARG";

export class RpcError extends Error {
  readonly code: RpcErrorCode;
  /**
   * The unprefixed message, before the `[CODE] ` prefix that `.message`
   * carries. [LAW:one-source-of-truth] The bare text has one authoritative home
   * here so consumers that re-wrap the error (e.g. the Electron bridge mapping
   * RpcError → BridgeError) read it structurally instead of regex-stripping the
   * prefix off `.message` and coupling to this constructor's format.
   */
  readonly original: string;
  constructor(code: RpcErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "RpcError";
    this.code = code;
    this.original = message;
  }
}

// ---------------------------------------------------------------------------
// RpcErrorCode → BridgeErrorCode taxonomy translation.
//
// RpcError is connector-internal (a validator-time parse failure); the code a
// renderer/peer sees on the wire is a BridgeErrorCode. Each parse failure has
// exactly one wire code. This translation lives here — beside the RpcErrorCode
// it consumes — so every connector maps the SAME way. The `satisfies` clause
// forces one entry per RpcErrorCode at compile time; a single home is what
// forces both transports to agree on the VALUE (a per-file table only caught
// a missing KEY, never a diverged value).
//
// [LAW:single-enforcer] One taxonomy translation for every connector; the WS
// server and the Electron main both call mapRpcCode rather than restating it.
// [LAW:one-source-of-truth] The values live once; the per-connector copies are
// gone.
// [LAW:one-way-deps] rpc.ts (specific: RPC internals) depends on errors.ts
// (general: the wire taxonomy every transport reaches); errors.ts stays
// ignorant of RPC. BridgeErrorCode is a type-only import, erased at runtime,
// so rpc.ts keeps its renderer-safe / zero-runtime-dep contract.
// ---------------------------------------------------------------------------

const RPC_ERROR_TO_BRIDGE: Readonly<Record<RpcErrorCode, BridgeErrorCode>> = {
  UNKNOWN_METHOD: "BRIDGE_UNKNOWN_METHOD",
  INVALID_REQUEST: "BRIDGE_INVALID_REQUEST",
  INVALID_ARG: "BRIDGE_INVALID_ARG",
};

export function mapRpcCode(code: RpcErrorCode): BridgeErrorCode {
  return RPC_ERROR_TO_BRIDGE[code];
}

// ---------------------------------------------------------------------------
// Per-method arg validators.
//
// Each validator takes `unknown[]` and returns the typed args tuple for its
// variant or throws RpcError. The Validators mapped type forces an entry per
// variant; the `satisfies` clause is what makes that exhaustiveness load-
// bearing at compile time.
//
// VALIDATORS is backed by Object.create(null) so a compromised peer sending
// `method: "constructor"` resolves to `undefined`, not a built-in. The
// allowlist check above is the primary gate; this is defense in depth.
// ---------------------------------------------------------------------------

type ArgValidator<M extends RpcMethod> = (
  args: readonly unknown[],
) => ParsedArgs<M>;

type Validators = {
  readonly [M in RpcMethod]: ArgValidator<M>;
};

// Module-scoped allowlist for splitWindow options. Hoisted from the
// per-call validator body so the Set is allocated once at module load.
const KNOWN_SPLIT_OPTIONS: ReadonlySet<string> = new Set([
  "vertical",
  "target",
]);

const VALIDATORS: Validators = Object.assign(
  Object.create(null) as Validators,
  {
    execute: (args) => [requireString(args, 0, "command")] as const,
    listWindows: (args) => requireNoArgs(args),
    listPanes: (args) => requireNoArgs(args),
    listSessions: (args) => requireNoArgs(args),
    sendKeys: (args) =>
      [
        requireString(args, 0, "target"),
        requireString(args, 1, "keys"),
      ] as const,
    splitWindow: (args) => {
      requireArityAtMost(args, 1);
      const opts = args[0];
      if (opts === undefined) return [undefined] as const;
      if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
        throw new RpcError(
          "INVALID_ARG",
          "splitWindow: options must be an object",
        );
      }
      const obj = opts as Record<string, unknown>;
      const split: { vertical?: boolean; target?: string } = {};
      // [LAW:parse-dont-validate] Read each supplied field once. The
      // encoder receives the same values that passed validation.
      if ("vertical" in obj) {
        const vertical = obj.vertical;
        if (typeof vertical !== "boolean") {
          throw new RpcError(
            "INVALID_ARG",
            "splitWindow: options.vertical must be a boolean",
          );
        }
        split.vertical = vertical;
      }
      if ("target" in obj) {
        const target = obj.target;
        if (typeof target !== "string") {
          throw new RpcError(
            "INVALID_ARG",
            "splitWindow: options.target must be a string",
          );
        }
        split.target = target;
      }
      for (const key of Object.keys(obj)) {
        if (!KNOWN_SPLIT_OPTIONS.has(key)) {
          throw new RpcError(
            "INVALID_ARG",
            `splitWindow: unknown option "${key}"`,
          );
        }
      }
      return [split] as const;
    },
    setSize: parseSizeArgs,
    setWindowSize: parseWindowSizeArgs,
    clearWindowSize: parseWindowArgs,
    sizeClaim: ([rawId, op, ...args]) => {
      if (
        typeof rawId !== "number" ||
        !Number.isSafeInteger(rawId) ||
        rawId < 1
      ) {
        throw new RpcError("INVALID_ARG", "sizeClaim: invalid claim id");
      }
      switch (op) {
        case "setSize":
          requireArityAtMost(args, 2);
          return [rawId, op, ...parseSizeArgs(args)];
        case "setWindowSize":
        case "setTerminalSize":
          requireArityAtMost(args, 3);
          return [rawId, op, ...parseWindowSizeArgs(args)];
        case "clearWindowSize":
          requireArityAtMost(args, 1);
          return [rawId, op, ...parseWindowArgs(args)];
        case "release":
          requireNoArgs(args);
          return [rawId, op];
        default:
          throw new RpcError("INVALID_ARG", "sizeClaim: invalid operation");
      }
    },
    setPaneAction: (args) =>
      [requirePaneId(args[0]), requirePaneAction(args, 1)] as const,
    subscribeRaw: ([name, what, format]) => {
      // [LAW:effects-at-boundaries] The ledger should only compare requests
      // tmux can receive. A malformed tuple is an invalid argument even if
      // the peer already holds a valid subscription with the same name.
      const subscription = requireCommandInput(
        parseFormatSubscription(name, what, format),
      );
      requirePeerSubscriptionName(subscription[0]);
      return subscription;
    },
    unsubscribe: ([rawName]) => {
      const name = requireCommandInput(parseSubscriptionName(rawName));
      requirePeerSubscriptionName(name);
      return [name] as const;
    },
    setFlags: (args) => [requireStringArray(args, 0, "flags")] as const,
    clearFlags: (args) => [requireStringArray(args, 0, "flags")] as const,
    requestReport: (args) =>
      [requirePaneId(args[0]), requireString(args, 1, "report")] as const,
    queryClipboard: (args) => requireNoArgs(args),
    enableCrossSessionLayoutChange: (args) => requireNoArgs(args),
    disableCrossSessionLayoutChange: (args) => requireNoArgs(args),
  } satisfies Validators,
);

// ---------------------------------------------------------------------------
// Method allowlist — projected from VALIDATORS so the validator map is the
// single runtime source of truth for the bridged method set. `satisfies
// Validators` already forces one entry per RpcRequest variant at compile time,
// so a new method flows into the allowlist with no extra edit site.
//
// [LAW:one-source-of-truth] VALIDATORS enumerates the methods; the allowlist
// derives from it rather than restating the list.
// ---------------------------------------------------------------------------

export const RPC_METHOD_NAMES: ReadonlySet<RpcMethod> = new Set(
  Object.keys(VALIDATORS) as readonly RpcMethod[],
);

/**
 * Parse an untrusted payload into a typed RpcRequest. Throws RpcError on any
 * malformed input. This is the only validation site — downstream operates on
 * RpcRequest values and never re-checks shape.
 */
export function parseRpcRequest(raw: unknown): ParsedRpcRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RpcError("INVALID_REQUEST", "request must be a non-array object");
  }
  const obj = raw as { method?: unknown; args?: unknown };
  if (typeof obj.method !== "string") {
    throw new RpcError("INVALID_REQUEST", "request.method must be a string");
  }
  if (!RPC_METHOD_NAMES.has(obj.method as RpcMethod)) {
    throw new RpcError(
      "UNKNOWN_METHOD",
      `unknown method: ${JSON.stringify(obj.method)}`,
    );
  }
  if (!Array.isArray(obj.args)) {
    throw new RpcError("INVALID_REQUEST", "request.args must be an array");
  }
  const method = obj.method as RpcMethod;
  // This cast has the same shape as the one `dispatchRpcRequest` used to
  // need (indexing a mapped type by a widened key loses TS's per-method
  // correlation) and is NOT converted to a switch for the same reason that
  // fix doesn't apply here: RPC_METHOD_NAMES above derives its allowlist
  // from `Object.keys(VALIDATORS)`, so VALIDATORS has to stay an
  // introspectable runtime value. `dispatchRpcRequest` had nothing else
  // deriving from its table, so trading dataflow for a sound switch cost
  // nothing; doing the same here would cost one-source-of-truth on the
  // allowlist instead.
  const validator = VALIDATORS[method] as (
    args: readonly unknown[],
  ) => ParsedRpcRequest["args"];
  const args = validator(obj.args);
  return { method, args } as ParsedRpcRequest;
}

// ---------------------------------------------------------------------------
// Validator helpers
// ---------------------------------------------------------------------------

// [LAW:single-enforcer] Scoped and unscoped sizes share the same checks.
function parseSizeArgs(
  args: readonly unknown[],
  offset = 0,
): readonly [number, number] {
  const { width, height } = requireCommandInput(
    parseClientSize(args[offset], args[offset + 1]),
  );
  return [width, height];
}

function parseWindowArgs(args: readonly unknown[]): readonly [number] {
  return [requireCommandInput(parseSizeWindowId(args[0]))];
}

function parseWindowSizeArgs(
  args: readonly unknown[],
): readonly [number, number, number] {
  return [...parseWindowArgs(args), ...parseSizeArgs(args, 1)];
}

function requireNoArgs(args: readonly unknown[]): readonly [] {
  if (args.length !== 0) {
    throw new RpcError("INVALID_ARG", `expected 0 arg(s), got ${args.length}`);
  }
  return [] as const;
}

function requireArityAtMost(args: readonly unknown[], max: number): void {
  if (args.length > max) {
    throw new RpcError(
      "INVALID_ARG",
      `expected at most ${max} arg(s), got ${args.length}`,
    );
  }
}

function requireString(
  args: readonly unknown[],
  index: number,
  name: string,
): string {
  const v = args[index];
  if (typeof v !== "string") {
    throw new RpcError(
      "INVALID_ARG",
      `arg ${index} (${name}) must be a string`,
    );
  }
  return v;
}

function requirePaneId(value: unknown): number {
  if (typeof value !== "number" || !isResourceId(value)) {
    throw new RpcError(
      "INVALID_ARG",
      "pane id must be an unsigned 32-bit integer",
    );
  }
  return value;
}

function requireCommandInput<T>(parsed: T | TmuxInvalidCommandError): T {
  if (parsed instanceof TmuxInvalidCommandError)
    throw new RpcError("INVALID_ARG", parsed.message);
  return parsed;
}

// The cross-session layout relay's subscription shares the bridge's one tmux
// client; a peer binding the same name would replace the relay's binding and
// silence coverage for every peer, so the name is not a peer's to take.
function requirePeerSubscriptionName(name: SubscriptionName): void {
  if (name === CROSS_SESSION_LAYOUT_SUBSCRIPTION_NAME) {
    throw new RpcError(
      "INVALID_ARG",
      `arg 0 (name) "${name}" is reserved for cross-session layout coverage`,
    );
  }
}

function requireStringArray(
  args: readonly unknown[],
  index: number,
  name: string,
): readonly string[] {
  const v = args[index];
  if (!Array.isArray(v)) {
    throw new RpcError(
      "INVALID_ARG",
      `arg ${index} (${name}) must be an array`,
    );
  }
  const values: string[] = [];
  const length = v.length;
  for (let i = 0; i < length; i++) {
    const value: unknown = v[i];
    if (typeof value !== "string") {
      throw new RpcError(
        "INVALID_ARG",
        `arg ${index} (${name})[${i}] must be a string`,
      );
    }
    values.push(value);
  }
  return values;
}

const PANE_ACTIONS: ReadonlySet<string> = new Set<string>(
  Object.values(PaneAction),
);

function requirePaneAction(
  args: readonly unknown[],
  index: number,
): PaneAction {
  const v = args[index];
  if (typeof v !== "string" || !PANE_ACTIONS.has(v)) {
    throw new RpcError(
      "INVALID_ARG",
      `arg ${index} (action) must be one of ${[...PANE_ACTIONS].join(", ")}`,
    );
  }
  return v as PaneAction;
}

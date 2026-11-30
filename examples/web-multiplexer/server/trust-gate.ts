// examples/web-multiplexer/server/trust-gate.ts
// The bridge's trust boundary: which requests may reach tmux at all.
//
// Threat model: one person using the machine. The attacker is any web page in
// their browser, or another host on the network. Browsers apply no CORS to a
// WebSocket upgrade, so without this gate any page could open the bridge and
// run `run-shell`. Two facts stop both attackers:
//   - the bridge listens on loopback only (BRIDGE_HOST), so no other host can
//     connect;
//   - the request's `Origin` must be the demo's own page (WEB_ORIGINS). A
//     page cannot forge `Origin`, and a DNS-rebinding page still sends its own.
// `Host` is not checked: the Vite proxy rewrites it to the bridge's address on
// every request (`changeOrigin`), so it carries no information here.
//
// Out of scope: other local users on a shared machine can reach loopback and
// forge `Origin` from outside a browser.
//
// [LAW:single-enforcer] Every upgrade and every HTTP route passes through
// `admitUpgrade` / `admitHttp`, which share one origin rule.
// [LAW:parse-dont-validate] An admission carries the route it admitted, so a
// route handler is only reachable from an `admitted` value.

import type { IncomingHttpHeaders } from "node:http";
import {
  FIREHOSE_WS_PATH,
  TMUX_WS_PATH,
  WEB_ORIGINS,
} from "../shared/config.js";
import { MIRROR_WS_PATH } from "../shared/mirror-frame.js";
import { COLLAB_WS_PATH } from "../shared/collab-frame.js";
import { COPILOT_PATH } from "../shared/copilot-frame.js";

/** A WebSocket route. */
export type Route = "tmux" | "firehose" | "mirror" | "collab";

/** A plain HTTP route. */
export type HttpRoute = "copilot";

// [LAW:one-source-of-truth] The one table from route to URL path, for each
// kind of request the bridge serves. [LAW:types-are-the-program] Keyed by
// route, so a route without a path does not compile.
const UPGRADE_PATHS: Record<Route, string> = {
  tmux: TMUX_WS_PATH,
  firehose: FIREHOSE_WS_PATH,
  mirror: MIRROR_WS_PATH,
  collab: COLLAB_WS_PATH,
};

interface HttpEndpoint {
  readonly path: string;
  readonly method: string;
}

const HTTP_ENDPOINTS: Record<HttpRoute, HttpEndpoint> = {
  copilot: { path: COPILOT_PATH, method: "POST" },
};

/** `table` read the other way: the route each path names. */
function byPath<R extends string, V>(
  table: Record<R, V>,
  pathOfEntry: (value: V) => string,
): ReadonlyMap<string, R> {
  // `Object.keys` loses the key type; every key of a `Record<R, V>` is an R.
  const routes = Object.keys(table) as R[];
  return new Map(routes.map((route) => [pathOfEntry(table[route]), route]));
}

const UPGRADE_ROUTES = byPath(UPGRADE_PATHS, (path) => path);
const HTTP_ROUTES = byPath(HTTP_ENDPOINTS, (endpoint) => endpoint.path);

export interface GateRequest {
  readonly method?: string;
  readonly url?: string;
  readonly headers: IncomingHttpHeaders;
}

interface Forbidden {
  readonly kind: "refused";
  readonly status: 403;
  readonly reason: string;
}

interface NotFound {
  readonly kind: "refused";
  readonly status: 404;
  readonly reason: string;
}

interface WrongMethod {
  readonly kind: "refused";
  readonly status: 405;
  readonly reason: string;
  /** The method the path takes, for the `Allow` header. */
  readonly allow: string;
}

/** Why an upgrade was refused: an upgrade has no method to get wrong. */
export type UpgradeRefusal = Forbidden | NotFound;

/** Why an HTTP request was refused. */
export type HttpRefusal = Forbidden | NotFound | WrongMethod;

export type Admission<R, F> =
  | { readonly kind: "admitted"; readonly route: R }
  | F;

export function admitUpgrade(
  req: GateRequest,
): Admission<Route, UpgradeRefusal> {
  const foreign = foreignOrigin(req);
  if (foreign !== undefined) return foreign;
  const path = pathOf(req);
  const route = UPGRADE_ROUTES.get(path);
  return route === undefined
    ? { kind: "refused", status: 404, reason: `no WebSocket route ${path}` }
    : { kind: "admitted", route };
}

export function admitHttp(req: GateRequest): Admission<HttpRoute, HttpRefusal> {
  const foreign = foreignOrigin(req);
  if (foreign !== undefined) return foreign;
  const path = pathOf(req);
  const route = HTTP_ROUTES.get(path);
  if (route === undefined) {
    return { kind: "refused", status: 404, reason: `no HTTP route ${path}` };
  }
  const { method } = HTTP_ENDPOINTS[route];
  // [LAW:types-are-the-program] A 405 carries the method its path takes, so
  //   the reply's `Allow` header cannot be left out.
  if (req.method !== method) {
    return {
      kind: "refused",
      status: 405,
      reason: `${path} takes ${method}, not ${req.method ?? "(none)"}`,
      allow: method,
    };
  }
  return { kind: "admitted", route };
}

// [LAW:single-enforcer] The one origin rule, for upgrades and HTTP alike.
// A missing Origin is refused too: everything that legitimately reaches the
// bridge is the demo page, and a browser always sends Origin on an upgrade and
// on a cross-origin POST.
function foreignOrigin(req: GateRequest): Forbidden | undefined {
  const origin = req.headers.origin;
  return origin !== undefined && WEB_ORIGINS.includes(origin)
    ? undefined
    : {
        kind: "refused",
        status: 403,
        reason: `origin ${origin ?? "(none)"} is not the demo page`,
      };
}

function pathOf(req: GateRequest): string {
  return (req.url ?? "").split("?")[0] ?? "";
}

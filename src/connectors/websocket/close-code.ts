// src/connectors/websocket/close-code.ts
// The close codes the bridge's socket may send, and the bridge's own.
//
// [LAW:parse-dont-validate] A `ServerCloseCode` can only come from this
// module, so `close()` — which throws on a code it may not send — is handed
// nothing unchecked. The bridge's own codes are stamped here; a consumer's
// (an auth hook's denial code) is parsed where it enters the bridge
// (Handshake).

import { parser, type ParserMaker } from "./limits.js";

declare const serverCloseCode: unique symbol;

/** A status code a WebSocket server may send in a close frame: RFC 6455
 *  §7.4's registered codes less the reserved ones (1004, and 1005/1006/1015,
 *  which describe a close no frame carried) and 1010, which only a client
 *  sends, plus the 3000–4999 range for libraries and applications. */
export type ServerCloseCode = number & { readonly [serverCloseCode]: true };

function isServerCloseCode(value: unknown): value is ServerCloseCode {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    ((value >= 1000 && value <= 1003) ||
      (value >= 1007 && value <= 1009) ||
      (value >= 1011 && value <= 1014) ||
      (value >= 3000 && value <= 4999))
  );
}

export const serverCloseCodeParser: ParserMaker<ServerCloseCode> = parser(
  isServerCloseCode,
  "an integer in 1000–1003, 1007–1009, 1011–1014 or 3000–4999",
);

/** The connection ended as intended: the bridge's goodbye. */
export const NORMAL_CLOSURE = 1000 as ServerCloseCode;
/** The bridge is shutting down. */
export const GOING_AWAY = 1001 as ServerCloseCode;
/** A peer sent a frame that violates the bridge protocol. */
export const PROTOCOL_ERROR = 1002 as ServerCloseCode;
/** A text frame is malformed UTF-8. */
export const INVALID_PAYLOAD = 1007 as ServerCloseCode;
/** The bridge hit a condition that kept it from serving the connection. */
export const INTERNAL_ERROR = 1011 as ServerCloseCode;
/** Authentication denied the connection: the code an auth hook's denial
 *  closes with when it names none, or names one the socket may not send. */
export const AUTH_DENIED = 4401 as ServerCloseCode;
/** `createClient` refused the connection for good (`BRIDGE_REFUSED`). */
export const REFUSED = 4403 as ServerCloseCode;

/** Whether a close refuses the connection for good: a code in 4400–4499,
 *  the range this bridge reserves for refusals — the same connection would
 *  be refused again, so a client does not retry it. A temporary denial
 *  closes outside the range, for example with 1013 (Try Again Later).
 *  [LAW:one-source-of-truth] The bridge decides finality by the code it
 *  closes with; this range is the one place both sides read it. */
export function isRefusal(code: number | undefined): boolean {
  return code !== undefined && code >= 4400 && code <= 4499;
}

/** A reconnect cannot repair a protocol violation or invalid payload. */
export function isProtocolClose(code: number | undefined): boolean {
  return code === PROTOCOL_ERROR || code === INVALID_PAYLOAD;
}

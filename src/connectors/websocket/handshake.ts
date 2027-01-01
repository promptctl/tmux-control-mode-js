// src/connectors/websocket/handshake.ts
// [LAW:decomposition] Hello-phase timeout + authenticate() hook wrapper
// extracted from Connection. Owns `helloDeadline`; Connection holds no
// handshake timer state.
import type { BridgeErrorCode } from "../../bridge-error.js";
import { thrownMessage } from "../errors.js";
import {
  AUTH_DENIED,
  INTERNAL_ERROR,
  serverCloseCodeParser,
  type ServerCloseCode,
} from "./close-code.js";
import type { DurationMs } from "./limits.js";
import type { Authenticate, AuthResult, UpgradeRequest } from "./types.js";

/** An auth hook's result, parsed: a peer the bridge turns away carries the
 *  error its fatal frame reports — a denial, or a hook that failed to
 *  decide — and the code its close may send. */
export type AuthVerdict<Identity> =
  | Extract<AuthResult<Identity>, { ok: true }>
  | {
      readonly ok: false;
      readonly errorCode: Extract<
        BridgeErrorCode,
        "BRIDGE_AUTH_DENIED" | "BRIDGE_INTERNAL"
      >;
      readonly closeCode: ServerCloseCode;
      readonly reason: string;
    };

// [LAW:parse-dont-validate] A hook's code is the consumer's, so it is parsed
// here, where the hook's result enters the bridge. A code the socket may not
// send is the hook's defect, raised like a throw from the hook.
const parseCloseCode = serverCloseCodeParser((message) => new Error(message));

interface HelloDeadline {
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onTimeout: () => void;
}

export class Handshake<Identity> {
  private deadline: HelloDeadline | undefined;

  constructor(
    private readonly timeoutMs: DurationMs,
    private readonly request: UpgradeRequest | undefined,
    private readonly authHook: Authenticate<Identity>,
  ) {}

  // Bound the full handshake, including the host hooks and the welcome.
  arm(onTimeout: () => void): void {
    this.clear();
    const expiresAt = performance.now() + this.timeoutMs;
    const timer = setTimeout(() => this.expire(deadline), this.timeoutMs);
    const deadline = { expiresAt, timer, onTimeout };
    this.deadline = deadline;
    timer.unref?.();
  }

  // Promise continuations and synchronous hooks can run past the nominal
  // deadline before the event loop gives the alarm its turn.
  expireIfDue(): boolean {
    const deadline = this.deadline;
    if (deadline === undefined || performance.now() < deadline.expiresAt) {
      return false;
    }
    this.expire(deadline);
    return true;
  }

  clear(): void {
    clearTimeout(this.deadline?.timer);
    this.deadline = undefined;
  }

  private expire(deadline: HelloDeadline): void {
    if (this.deadline !== deadline) return;
    this.clear();
    deadline.onTimeout();
  }

  async authenticate(): Promise<AuthVerdict<Identity>> {
    try {
      const result = await this.authHook(this.request);
      if (typeof result !== "object" || result === null) {
        throw new Error("expected an authentication decision");
      }
      const ok = result.ok;
      if (ok === true && "identity" in result) {
        return { ok: true, identity: result.identity };
      }
      if (ok === false) {
        const { reason, code } = result;
        if (typeof reason !== "string")
          throw new Error("expected a denial reason");
        try {
          const closeCode = parseCloseCode(
            `close code for denial "${reason}"`,
            code === undefined ? AUTH_DENIED : code,
          );
          return {
            ok: false,
            errorCode: "BRIDGE_AUTH_DENIED",
            closeCode,
            reason,
          };
        } catch (err) {
          return {
            ok: false,
            errorCode: "BRIDGE_AUTH_DENIED",
            closeCode: AUTH_DENIED,
            reason: thrownMessage(err),
          };
        }
      }
      throw new Error("expected an authentication decision");
    } catch (err) {
      return {
        ok: false,
        errorCode: "BRIDGE_INTERNAL",
        closeCode: INTERNAL_ERROR,
        reason: `authenticate failed: ${thrownMessage(err)}`,
      };
    }
  }
}

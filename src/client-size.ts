// src/client-size.ts
// The size of one tmux control client, as the claims of whoever shares it.
//
// tmux keeps one overall size and one size per window for a client
// (`refresh-client -C WxH`, `-C @W:WxH`). Many consumers can share one client
// — the terminals of a page, the pages behind a bridge — and each declares
// what it wants. [LAW:one-source-of-truth] The claims are the truth: tmux
// holds, for the overall size and for each window, the latest live claim's,
// and the client counts toward window sizes exactly while some claim
// declares a size. A claim released — by a terminal that clears, or a page
// that left without clearing — leaves the sizes the other claims declared.
// tmux has no command that withdraws an overall size, so a released overall
// size stays until another claim sets one or no claim declares any size.
//
// Measured on tmux 3.8: clearing `-C @W:` gives a window back to the other
// clients under `window-size latest`, but under `smallest` the client's
// overall size stays a ceiling (a control client that declared any size
// counts for its lifetime), and only the `ignore-size` flag takes it out.
//
import { isResourceId } from "./protocol/targets.js";
import { successfulReply, TmuxInvalidCommandError } from "./errors.js";
import {
  refreshClientClearFlags,
  refreshClientClearWindowSize,
  refreshClientSetFlags,
  refreshClientSize,
  refreshClientWindowSize,
} from "./protocol/encoder.js";
import { emptyKeysResponse, type CommandResponse } from "./protocol/types.js";

/**
 * This client's size (`refresh-client -C`) as methods of the connection, so a
 * connection that shares one tmux client between many consumers can withdraw
 * a consumer's sizes when it goes away. `TmuxClient`, `WebSocketTmuxClient`
 * and the Electron renderer client all implement it.
 *
 * [LAW:single-enforcer] The client's claims are the one owner of its size; a
 * `refresh-client -C` sent with `execute()` bypasses them and outlives
 * whoever sent it.
 */
export interface ClientSizeSurface {
  /**
   * Declare the overall size. tmux holds the latest claim's, and every window
   * no claim sized reads it.
   */
  setSize(width: number, height: number): Promise<CommandResponse>;
  /** Declare the size of window `@windowId`. */
  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse>;
  /** Withdraw this claim's size for window `@windowId`. */
  clearWindowSize(windowId: number): Promise<CommandResponse>;
}

/** One consumer's share of a client's size. */
export interface ClientSizeClaim extends ClientSizeSurface {
  /** Declare a window's grid and use the same grid as the overall size. */
  setTerminalSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResponse>;
  /** Withdraw every size. A refused cleanup can be retried with release(). */
  release(): Promise<CommandResponse>;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * What the claims ask tmux to hold: `client` null when no claim set an
 * overall size; `counts` whether the client takes part in window sizing.
 */
interface SizeState {
  readonly counts: boolean;
  readonly client: Size | null;
  readonly windows: ReadonlyMap<number, Size | null>;
}

const IGNORE_SIZE = ["ignore-size"] as const;

// tmux's WINDOW_MINIMUM and WINDOW_MAXIMUM.
const SIDE_MIN = 1;
const SIDE_MAX = 10000;

const same = (a: Size, b: Size | null | undefined): boolean =>
  a.width === b?.width && a.height === b.height;

type Target = "client" | number;
interface Owner {
  released: boolean;
  readonly cleanup: Set<Target>;
}
type Slot = ReadonlyMap<Owner, Size>;
type Slots = Map<Target, Slot>;
interface Recompute {
  readonly kind: "size" | "overall";
  readonly owner: Owner;
}

interface SizeEffect {
  readonly command: string;
  readonly accept: () => void;
}

function latest(slot?: Slot): Size | null {
  let result: Size | null = null;
  for (const [owner, size] of slot ?? []) {
    if (!owner.released) result = size;
  }
  return result;
}

export function isSizeSide(side: unknown): side is number {
  return (
    typeof side === "number" &&
    Number.isInteger(side) &&
    side >= SIDE_MIN &&
    side <= SIDE_MAX
  );
}

function parseSize(command: string, width: number, height: number): Size {
  if (!isSizeSide(width) || !isSizeSide(height)) {
    throw new TmuxInvalidCommandError(
      command,
      `size ${String(width)}x${String(height)}: each side must be an integer in ${String(SIDE_MIN)}..${String(SIDE_MAX)}`,
    );
  }
  return { width, height };
}

function parseWindow(command: string, windowId: number): number {
  if (!isResourceId(windowId)) {
    throw new TmuxInvalidCommandError(
      command,
      `window id ${String(windowId)}: must be a non-negative integer`,
    );
  }
  return windowId;
}

// Reinsert an owner's size to give it precedence for this slot.
function editSlot(
  slots: Slots,
  target: Target,
  owner: Owner,
  size?: Size,
): void {
  const slot = new Map(slots.get(target));
  slot.delete(owner);
  if (size !== undefined) slot.set(owner, size);
  if (slot.size === 0) slots.delete(target);
  else slots.set(target, slot);
}

export class ClientSizeClaims {
  private slots: Slots = new Map();
  private tail: Promise<void> = Promise.resolve();

  // [LAW:one-source-of-truth] Prospective slots describe owner intent.
  // Confirmed command effects can differ from it after a partial refusal.
  private counts = false;
  private client: Size | null = null;
  private readonly windows = new Map<number, Size>();
  private recompute: Recompute | null = null;

  /**
   * @param ignoreSize the client was spawned with the `ignore-size` flag, so
   *   it never counts toward window sizing and the claims never clear it.
   */
  constructor(
    private readonly run: (command: string) => Promise<CommandResponse>,
    private readonly ignoreSize: boolean,
  ) {}

  claim(): ClientSizeClaim {
    const owner: Owner = { released: false, cleanup: new Set() };
    const change = (
      edit: (slots: Slots) => readonly Target[],
    ): Promise<CommandResponse> =>
      this.enqueue(async () => {
        if (owner.released) throw new Error("the size claim was released");
        const proposed = new Map(this.slots);
        const targets = edit(proposed);
        try {
          const response = await this.reconcile(
            proposed,
            targets,
            owner,
            "edit",
          );
          if (owner.released) {
            for (const target of targets) owner.cleanup.add(target);
          } else {
            this.slots = proposed;
          }
          return response;
        } catch (error) {
          // [LAW:no-ambient-temporal-coupling] The queued release owns the
          // departure. A live caller restores only its own attempted effects.
          if (owner.released) {
            for (const target of targets) owner.cleanup.add(target);
          } else {
            try {
              await this.reconcile(this.slots, targets, owner, "cleanup");
            } catch (restoreError) {
              for (const target of targets) owner.cleanup.add(target);
              throw new AggregateError(
                [error, restoreError],
                `size change failed: ${String(error)}; restoration failed: ${String(restoreError)}`,
                { cause: restoreError },
              );
            }
          }
          throw error;
        }
      });
    const setWindow = (
      windowId: number,
      width: number,
      height: number,
      overall: boolean,
    ): Promise<CommandResponse> =>
      change((slots) => {
        const command = refreshClientWindowSize(windowId, width, height);
        const window = parseWindow(command, windowId);
        const size = parseSize(command, width, height);
        if (overall) editSlot(slots, "client", owner, size);
        editSlot(slots, window, owner, size);
        return overall ? ["client", window] : [window];
      });
    return {
      setSize: (width, height) =>
        change((slots) => {
          const command = refreshClientSize(width, height);
          editSlot(slots, "client", owner, parseSize(command, width, height));
          return ["client"];
        }),
      setWindowSize: (windowId, width, height) =>
        setWindow(windowId, width, height, false),
      setTerminalSize: (windowId, width, height) =>
        setWindow(windowId, width, height, true),
      clearWindowSize: (windowId) =>
        change((slots) => {
          const command = refreshClientClearWindowSize(windowId);
          const window = parseWindow(command, windowId);
          editSlot(slots, window, owner);
          return [window];
        }),
      release: () => {
        // The handle ends now, while removal and its effects keep their place
        // in the command order. An unrelated edit cannot take on this cleanup.
        owner.released = true;
        return this.enqueue(async () => {
          for (const [target, slot] of this.slots) {
            if (!slot.has(owner)) continue;
            editSlot(this.slots, target, owner);
            owner.cleanup.add(target);
          }
          const response = await this.reconcile(
            this.slots,
            owner.cleanup,
            owner,
            "cleanup",
          );
          owner.cleanup.clear();
          return response;
        });
      },
    };
  }

  private enqueue(
    operation: () => Promise<CommandResponse>,
  ): Promise<CommandResponse> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async reconcile(
    slots: Slots,
    targets: Iterable<Target>,
    owner: Owner,
    operation: "edit" | "cleanup",
  ): Promise<CommandResponse> {
    let response = emptyKeysResponse();
    let wanted = this.state(slots, targets);
    for (;;) {
      const step = this.next(wanted, owner);
      if (step === undefined) return response;
      if (operation === "edit" && owner.released) {
        throw new Error("the size claim was released");
      }
      response = successfulReply(await this.run(step.command));
      step.accept();
      if (operation === "cleanup") wanted = this.state(slots, targets);
    }
  }

  private next(wanted: SizeState, owner: Owner): SizeEffect | undefined {
    // tmux recalculates window sizes on the next size command after a flag
    // change. Record that obligation separately from the accepted flag.
    if (this.counts !== wanted.counts) {
      return {
        command: wanted.counts
          ? refreshClientClearFlags(IGNORE_SIZE)
          : refreshClientSetFlags(IGNORE_SIZE),
        accept: () => {
          this.counts = wanted.counts;
          this.recompute = {
            kind: !wanted.counts && this.client !== null ? "overall" : "size",
            owner,
          };
        },
      };
    }
    if (wanted.client !== null && !same(wanted.client, this.client)) {
      return this.setOverall(wanted.client);
    }
    for (const [window, size] of wanted.windows) {
      if (size !== null && !same(size, this.windows.get(window))) {
        return this.setWindow(window, size);
      }
    }
    for (const [window, size] of wanted.windows) {
      if (size === null && this.windows.has(window)) {
        return {
          command: refreshClientClearWindowSize(window),
          accept: () => {
            this.windows.delete(window);
            if (this.recompute?.kind === "size") this.recompute = null;
          },
        };
      }
    }
    if (this.recompute?.owner === owner) {
      if (this.client !== null) return this.setOverall(this.client);
      for (const [window, size] of wanted.windows) {
        if (size !== null) return this.setWindow(window, size);
      }
    }
  }

  private setOverall(size: Size): SizeEffect {
    return {
      command: refreshClientSize(size.width, size.height),
      accept: () => {
        this.client = size;
        this.recompute = null;
      },
    };
  }

  private setWindow(window: number, size: Size): SizeEffect {
    return {
      command: refreshClientWindowSize(window, size.width, size.height),
      accept: () => {
        this.windows.set(window, size);
        if (this.recompute?.kind === "size") this.recompute = null;
      },
    };
  }

  private state(slots: Slots, targets: Iterable<Target>): SizeState {
    const windows = new Map<number, Size | null>();
    let client: Size | null = null;
    for (const target of targets) {
      const slot = slots.get(target);
      const size = latest(slot);
      if (target === "client") client = size;
      // The last queued withdrawal owns clearing this slot. An earlier
      // one may leave the current size in place until that clear can run.
      else if (size !== null || slot === undefined) windows.set(target, size);
    }
    const counts =
      !this.ignoreSize &&
      [...slots.values()].some((slot) => latest(slot) !== null);
    return { counts, client, windows };
  }
}

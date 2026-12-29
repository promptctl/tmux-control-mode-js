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
import { successfulReply } from "./errors.js";
import {
  type ClientSize as Size,
  type SizeWindowId,
  TmuxInvalidCommandError,
  parseClientSize,
  parseSizeWindowId,
} from "./protocol/command-input.js";
import {
  encodeClientSize,
  encodeClientWindowSize,
  refreshClientClearFlags,
  refreshClientSetFlags,
} from "./protocol/encoder.js";
import type { CommandResponse, CommandResult } from "./protocol/types.js";

/**
 * This client's size (`refresh-client -C`) as methods of the connection, so a
 * connection that shares one tmux client between many consumers can withdraw
 * a consumer's sizes when it goes away. `TmuxClient`, `WebSocketTmuxClient`
 * and the Electron renderer client all implement it. Methods return the
 * last tmux reply, or null when the requested state requires no command.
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
  setSize(width: number, height: number): Promise<CommandResult>;
  /** Declare the size of window `@windowId`. */
  setWindowSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResult>;
  /** Withdraw this claim's size for window `@windowId`. */
  clearWindowSize(windowId: number): Promise<CommandResult>;
}

/** One consumer's share of a client's size. */
export interface ClientSizeClaim extends ClientSizeSurface {
  /** Declare a window's grid and use the same grid as the overall size. */
  setTerminalSize(
    windowId: number,
    width: number,
    height: number,
  ): Promise<CommandResult>;
  /** Withdraw every size. A refused cleanup can be retried with release(). */
  release(): Promise<CommandResult>;
}

/**
 * What the claims ask tmux to hold: `client` null when no claim set an
 * overall size; `counts` whether the client takes part in window sizing.
 */
interface SizeState {
  readonly counts: boolean;
  readonly client: Size | null;
  readonly windows: ReadonlyMap<SizeWindowId, Size | null>;
}

const IGNORE_SIZE = ["ignore-size"] as const;

const same = (a: Size, b: Size | null | undefined): boolean =>
  a.width === b?.width && a.height === b.height;

type Target = "client" | SizeWindowId;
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
  private readonly windows = new Map<SizeWindowId, Size>();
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
    ): Promise<CommandResult> =>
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
    ): Promise<CommandResult> =>
      change((slots) => {
        const window = parseSizeWindowId(windowId);
        if (window instanceof TmuxInvalidCommandError) throw window;
        const size = parseClientSize(width, height);
        if (size instanceof TmuxInvalidCommandError) throw size;
        if (overall) editSlot(slots, "client", owner, size);
        editSlot(slots, window, owner, size);
        return overall ? ["client", window] : [window];
      });
    return {
      setSize: (width, height) =>
        change((slots) => {
          const size = parseClientSize(width, height);
          if (size instanceof TmuxInvalidCommandError) throw size;
          editSlot(slots, "client", owner, size);
          return ["client"];
        }),
      setWindowSize: (windowId, width, height) =>
        setWindow(windowId, width, height, false),
      setTerminalSize: (windowId, width, height) =>
        setWindow(windowId, width, height, true),
      clearWindowSize: (windowId) =>
        change((slots) => {
          const window = parseSizeWindowId(windowId);
          if (window instanceof TmuxInvalidCommandError) throw window;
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
    operation: () => Promise<CommandResult>,
  ): Promise<CommandResult> {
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
  ): Promise<CommandResult> {
    let response: CommandResult = null;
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
          command: encodeClientWindowSize(window),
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
      command: encodeClientSize(size),
      accept: () => {
        this.client = size;
        this.recompute = null;
      },
    };
  }

  private setWindow(window: SizeWindowId, size: Size): SizeEffect {
    return {
      command: encodeClientWindowSize(window, size),
      accept: () => {
        this.windows.set(window, size);
        if (this.recompute?.kind === "size") this.recompute = null;
      },
    };
  }

  private state(slots: Slots, targets: Iterable<Target>): SizeState {
    const windows = new Map<SizeWindowId, Size | null>();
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

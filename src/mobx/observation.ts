import { reaction } from "mobx";

/** Health of one observation, available independently of the ordinary value. */
export type Observation = Membership | { readonly status: "absent" };

export type Membership =
  | { readonly status: "waiting" }
  | { readonly status: "live" }
  | { readonly status: "gone" }
  | { readonly status: "interrupted"; readonly error: Error };

export const waiting = { status: "waiting" } as const;
export const live = { status: "live" } as const;
const absent = { status: "absent" } as const;
export const gone = { status: "gone" } as const;

// [LAW:single-enforcer] Only the decoder needs two forms of missing data.
// The public property always has one. Read health independently when needed.
export function observation(value: unknown, error?: Error): Observation {
  if (error) return { status: "interrupted", error };
  if (value === undefined) return waiting;
  return value === null ? absent : live;
}

/**
 * Receive the first available value and each change. Losing a value and
 * later recovering it delivers it again. Dispose to release the observation.
 */
export function watchValue<T>(
  read: () => T | undefined,
  receive: (value: NonNullable<T>) => void,
  unavailable?: () => void,
): () => void {
  return reaction(
    read,
    (value) => {
      if (value == null) unavailable?.();
      else receive(value);
    },
    { fireImmediately: true },
  );
}

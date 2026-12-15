// examples/web-multiplexer/web/test-utils.ts
//
// [LAW:one-source-of-truth] Shared async-test primitives. `deferred` and `tick`
// are the concurrency-control tools every store test uses to drive a promise's
// settlement by hand and flush microtasks; they live here once so a change to
// their assumptions can't drift between test files.

export { deferred, type Deferred } from "../../../tests/helpers/deferred.ts";

/** Yield to the microtask/timer queue so settled promises' `.then`s run. */
export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A listPanes reply for a pane in a running shell. */
export function paneRow(id: string): string {
  return [
    "$0",
    "work",
    "@0",
    "shell",
    id,
    "0",
    "/tmp",
    "123",
    "sh",
    "sh",
    "80",
    "24",
    "title",
    "",
  ].join("\t");
}

// examples/web-multiplexer/shared/describe-error.ts
// [LAW:one-source-of-truth] How the demo words a failure it reports: a thrown
// Error by its message, anything else by its string form. Every log line,
// close reason and reply that names a failure goes through here, so the same
// rejection reads the same on every path.

/** `err` as the text a log line, close reason or reply shows. */
export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

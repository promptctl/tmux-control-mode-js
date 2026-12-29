/** Release every resource even when a release fails. */
export function cleanup(...tasks: (() => void)[]): void {
  const errors = release(tasks);
  if (errors.length !== 0) throw failure(errors);
}

/** Unwind partial setup and keep its failure ahead of any release failures. */
export function rollback(error: unknown, ...tasks: (() => void)[]): never {
  throw failure([error, ...release(tasks)]);
}

function release(tasks: (() => void)[]): unknown[] {
  const errors: unknown[] = [];
  for (const task of tasks) {
    try {
      task();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

function failure(errors: readonly unknown[]): unknown {
  return errors.length === 1
    ? errors[0]
    : new AggregateError(errors, "Terminal cleanup failed");
}

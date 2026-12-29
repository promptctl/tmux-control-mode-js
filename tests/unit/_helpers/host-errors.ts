import { vi } from "vitest";

/** Collect the host's error jobs without sending an uncaught error to Vitest. */
export function captureHostErrors(run: () => void): unknown[] {
  const jobs: (() => void)[] = [];
  const queue = vi
    .spyOn(globalThis, "queueMicrotask")
    .mockImplementation((job) => {
      jobs.push(job);
    });
  try {
    run();
  } finally {
    queue.mockRestore();
  }

  const errors: unknown[] = [];
  for (const job of jobs) {
    try {
      job();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

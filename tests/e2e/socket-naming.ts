// Names identify individual fixtures inside the run's private tmux directory.
export const E2E_SOCKET_PREFIX = "web-multiplexer-e2e-";

/**
 * Build a unique e2e socket NAME (suitable for `tmux -L NAME`).
 * The PID + base36 timestamp give per-run uniqueness even when the
 * runtime clock has low resolution.
 */
export function e2eSocketName(pid: number, now: number): string {
  return `${E2E_SOCKET_PREFIX}${pid}-${now.toString(36)}`;
}

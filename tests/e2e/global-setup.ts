import { setup, teardown } from "../helpers/global-socket-reaper.js";

// Playwright workers and their Electron children inherit this run's
// TMUX_TMPDIR. Only a test-owned namespace is evidence of ownership.
export default function globalSetup() {
  setup();
  return teardown;
}

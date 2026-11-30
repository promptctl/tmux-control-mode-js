// examples/web-multiplexer/server/main.ts
// Process entry for the demo bridge: start the server and own the signal
// handlers. All wiring lives in ./bridge.ts; this file is the boundary where
// the listen + lifecycle effects happen. [LAW:effects-at-boundaries]

import { startBridge } from "./bridge.js";

const bridge = startBridge();

let shuttingDown = false;

// Exit once every page's tmux client is disposed, so none outlives the bridge.
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  bridge.close().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error("[bridge] shutdown failed:", err);
      process.exit(1);
    },
  );
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

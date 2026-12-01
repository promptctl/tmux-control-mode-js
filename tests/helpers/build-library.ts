// vitest globalSetup: build the library before any test runs.
//
// A test that imports the package by name, as the demo's do, resolves it
// through its exports map to dist/, so it tests whatever dist/ holds. Building
// here makes that the library in src/ now. Registered via `test.globalSetup`
// in vitest.config.ts.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export function setup(): void {
  // [LAW:no-ambient-temporal-coupling] The run builds what it tests, rather
  //   than trusting whoever ran it to have built since their last edit.
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const project = fileURLToPath(
    new URL("../../tsconfig.json", import.meta.url),
  );
  execFileSync(process.execPath, [tsc, "--build", project], {
    stdio: "inherit",
  });
}

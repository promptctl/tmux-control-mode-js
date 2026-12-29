// tests/unit/watch-server.test.ts
// watchServerArgs argv — tmux-server-events-6sp.s3u.

import { describe, it, expect } from "vitest";
import { watchServerArgs } from "../../src/watch-server.js";

describe("watchServerArgs", () => {
  const nonDisturbing = [
    "-N",
    "attach-session",
    "-E",
    "-f",
    "ignore-size,no-detach-on-destroy",
  ];

  it("attaches to the named session, matched exactly", () => {
    expect(watchServerArgs("main")).toEqual([...nonDisturbing, "-t", "=main"]);
  });

  it("names no session when given none, leaving the pick to tmux", () => {
    expect(watchServerArgs()).toEqual(nonDisturbing);
  });
});

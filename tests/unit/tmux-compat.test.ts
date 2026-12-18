// tests/unit/tmux-compat.test.ts
// Unit tests for the canonical tmux version constants module.
//
// [LAW:verifiable-goals] `src/tmux-compat.ts` is the single source of truth
// for the library's tmux version requirements. These tests are the machine
// check that the helpers behave correctly across the inputs we expect from
// `tmux -V` (suffix letters, multi-digit majors, missing versions) and
// across the comparison cases the integration gate relies on.

import { describe, it, expect } from "vitest";
import {
  MIN_TMUX_VERSION,
  REQUEST_REPORT_MIN_VERSION,
  parseTmuxVersion,
  meetsTmuxVersion,
  missingCwdFallback,
  supportsCapturePaneFraming,
} from "../../src/tmux-compat.js";

describe("missingCwdFallback", () => {
  it.each([
    [{ major: 3, minor: 2 }, "home"],
    [{ major: 3, minor: 3 }, "server-cwd"], // spawn.c's `||` bug, 3.3 only
    [{ major: 3, minor: 4 }, "home"],
    [{ major: 3, minor: 8 }, "home"],
    [{ major: 4, minor: 3 }, "home"], // exact 3.3, not any minor 3
  ] as const)("%o falls back to %s", (v, expected) => {
    expect(missingCwdFallback(v)).toBe(expected);
  });
});

describe("MIN_TMUX_VERSION", () => {
  it("is 3.2 (the load-bearing floor documented in README Compatibility)", () => {
    expect(MIN_TMUX_VERSION).toEqual({ major: 3, minor: 2 });
  });
});

describe("REQUEST_REPORT_MIN_VERSION", () => {
  it("is 3.5 (refresh-client -r is rejected by tmux <3.5)", () => {
    expect(REQUEST_REPORT_MIN_VERSION).toEqual({ major: 3, minor: 5 });
  });
});

describe("parseTmuxVersion", () => {
  it.each([
    ["tmux 3.5", { major: 3, minor: 5 }],
    ["tmux 3.2", { major: 3, minor: 2 }],
    ["tmux 3.5a", { major: 3, minor: 5 }], // suffix letter ignored
    ["tmux next-3.5", { major: 3, minor: 5 }], // prerelease tag ignored
    ["3.5", { major: 3, minor: 5 }], // bare version, no prefix
    ["tmux 10.0", { major: 10, minor: 0 }], // multi-digit major
    ["tmux 3.10", { major: 3, minor: 10 }], // multi-digit minor
    ["tmux 3.4-rc", { major: 3, minor: 4 }], // release candidate
    ["next-3.6", { major: 3, minor: 6 }], // bare #{version} prerelease
    ["tmux 3.2a\n", { major: 3, minor: 2 }], // trailing newline from -V
  ])("parses %j → %j", (input, expected) => {
    expect(parseTmuxVersion(input)).toEqual(expected);
  });

  it.each([
    [""],
    ["tmux"],
    ["no version in this string"],
    ["tmux openbsd-7.4"], // vendor tag, not a tmux version
    ["openbsd-7.4"],
    ["tmux 3.5 built 1.2"], // version must be the whole token
    ["Python 3.12.1"],
  ])("returns null for %j", (input) => {
    expect(parseTmuxVersion(input)).toBeNull();
  });
});

describe("supportsCapturePaneFraming", () => {
  it.each([
    "tmux 3.7",
    "3.7b",
    "tmux 3.8a",
    "tmux 3.10",
    "4.0",
    "tmux next-3.9",
    "3.8-rc2",
  ])("selects framing for %s", (version) => {
    expect(supportsCapturePaneFraming(version)).toBe(true);
  });

  it.each(["3.2", "3.6", "next-3.7", "3.7-rc", "openbsd-7.4"])(
    "selects native unframed capture for %s",
    (version) => {
      expect(supportsCapturePaneFraming(version)).toBe(false);
    },
  );
});

describe("meetsTmuxVersion", () => {
  // Boundary: equal versions
  it("equal versions meet", () => {
    expect(
      meetsTmuxVersion({ major: 3, minor: 5 }, { major: 3, minor: 5 }),
    ).toBe(true);
  });

  // Minor over / under
  it("higher minor meets", () => {
    expect(
      meetsTmuxVersion({ major: 3, minor: 6 }, { major: 3, minor: 5 }),
    ).toBe(true);
  });
  it("lower minor does not meet", () => {
    expect(
      meetsTmuxVersion({ major: 3, minor: 4 }, { major: 3, minor: 5 }),
    ).toBe(false);
  });

  // Major over / under (minor irrelevant)
  it("higher major meets even with lower minor", () => {
    expect(
      meetsTmuxVersion({ major: 4, minor: 0 }, { major: 3, minor: 5 }),
    ).toBe(true);
  });
  it("lower major does not meet even with higher minor", () => {
    expect(
      meetsTmuxVersion({ major: 2, minor: 99 }, { major: 3, minor: 5 }),
    ).toBe(false);
  });

  // Real-world integration-gate cases
  it("tmux 3.5 meets REQUEST_REPORT_MIN_VERSION", () => {
    expect(
      meetsTmuxVersion({ major: 3, minor: 5 }, REQUEST_REPORT_MIN_VERSION),
    ).toBe(true);
  });
  it("tmux 3.4 does not meet REQUEST_REPORT_MIN_VERSION (rejects -r)", () => {
    expect(
      meetsTmuxVersion({ major: 3, minor: 4 }, REQUEST_REPORT_MIN_VERSION),
    ).toBe(false);
  });
  it("tmux 3.2 meets MIN_TMUX_VERSION (the documented floor)", () => {
    expect(meetsTmuxVersion({ major: 3, minor: 2 }, MIN_TMUX_VERSION)).toBe(
      true,
    );
  });
});

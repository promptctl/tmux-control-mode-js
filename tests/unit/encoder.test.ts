// tests/unit/encoder.test.ts
// Unit tests for command string builders

import {
  tmuxEscape,
  refreshClientSize,
  refreshClientWindowSize,
  refreshClientClearWindowSize,
  refreshClientPaneAction,
  refreshClientSubscribe,
  refreshClientUnsubscribe,
  listPaneTopology,
  sendKeys,
  sendKeyBytes,
  splitWindow,
  refreshClientSetFlags,
  refreshClientClearFlags,
  refreshClientReport,
  refreshClientQueryClipboard,
  detachClient,
} from "../../src/protocol/encoder.js";
import { PaneAction } from "../../src/protocol/types.js";
import { TmuxInvalidCommandError } from "../../src/errors.js";

describe("tmuxEscape", () => {
  it("simple string wraps in single quotes", () => {
    expect(tmuxEscape("hello")).toBe("'hello'");
  });

  it("empty string → ''", () => {
    expect(tmuxEscape("")).toBe("''");
  });

  it("single quote in value uses shell escape pattern", () => {
    // it's → 'it'\''s'
    expect(tmuxEscape("it's")).toBe("'it'\\''s'");
  });

  it("multiple single quotes", () => {
    // a'b'c → 'a'\''b'\''c'
    expect(tmuxEscape("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it("backslash passes through unchanged inside single quotes", () => {
    expect(tmuxEscape("a\\b")).toBe("'a\\b'");
  });

  // tmux joins adjacent quoted pieces into one argument and reads `\n` in
  // double quotes as the byte, so the line itself never holds a newline.
  it("carries a newline as a double-quoted escape between quoted pieces", () => {
    expect(tmuxEscape("a\nb")).toBe(`'a'"\\n"'b'`);
  });

  it("carries a quote beside a newline", () => {
    expect(tmuxEscape("'\n")).toBe(`''\\'''"\\n"''`);
  });

  it("special shell chars are inert inside single quotes", () => {
    expect(tmuxEscape("$(cmd)")).toBe("'$(cmd)'");
  });

  it("hash/format specifiers pass through", () => {
    expect(tmuxEscape("#{pane_title}")).toBe("'#{pane_title}'");
  });
});

describe("refreshClientSize", () => {
  it("220x50", () => {
    expect(refreshClientSize(220, 50)).toBe("refresh-client -C 220x50");
  });

  it("80x24", () => {
    expect(refreshClientSize(80, 24)).toBe("refresh-client -C 80x24");
  });

  it("1x1", () => {
    expect(refreshClientSize(1, 1)).toBe("refresh-client -C 1x1");
  });
});

describe("refreshClientWindowSize", () => {
  it("sets one window's size", () => {
    expect(refreshClientWindowSize(3, 100, 30)).toBe(
      "refresh-client -C @3:100x30",
    );
  });
});

describe("refreshClientClearWindowSize", () => {
  it("clears one window's size", () => {
    expect(refreshClientClearWindowSize(3)).toBe("refresh-client -C @3:");
  });
});

it("encodes numeric window zero and both supported size boundaries", () => {
  expect(refreshClientWindowSize(0, 1, 10000)).toBe(
    "refresh-client -C @0:1x10000",
  );
  expect(refreshClientClearWindowSize(0xffffffff)).toBe(
    "refresh-client -C @4294967295:",
  );
});

it.each([0, 10001, 1.5, NaN, Infinity, "80"])(
  "rejects invalid dimensions %j from both raw size encoders",
  (side) => {
    for (const [width, height] of [
      [side, 24],
      [80, side],
    ]) {
      expect(() =>
        refreshClientSize(width as number, height as number),
      ).toThrow(TmuxInvalidCommandError);
      expect(() =>
        refreshClientWindowSize(0, width as number, height as number),
      ).toThrow(TmuxInvalidCommandError);
    }
  },
);

it.each([-1, 0x100000000, NaN, "@0"])(
  "rejects invalid numeric window IDs %j from raw sizing encoders",
  (windowId) => {
    expect(() => refreshClientWindowSize(windowId as number, 80, 24)).toThrow(
      TmuxInvalidCommandError,
    );
    expect(() => refreshClientClearWindowSize(windowId as number)).toThrow(
      TmuxInvalidCommandError,
    );
  },
);

describe("refreshClientPaneAction", () => {
  // tmux's command parser splits unquoted arguments on ':', so the
  // pane:action token must be quoted as a single argument.
  it("pane 1, PaneAction.On — quoted pane:action token", () => {
    expect(refreshClientPaneAction(1, PaneAction.On)).toBe(
      "refresh-client -A '%1:on'",
    );
  });

  it("pane 5, PaneAction.Pause", () => {
    expect(refreshClientPaneAction(5, PaneAction.Pause)).toBe(
      "refresh-client -A '%5:pause'",
    );
  });

  it("pane 3, PaneAction.Off", () => {
    expect(refreshClientPaneAction(3, PaneAction.Off)).toBe(
      "refresh-client -A '%3:off'",
    );
  });

  it("pane 2, PaneAction.Continue", () => {
    expect(refreshClientPaneAction(2, PaneAction.Continue)).toBe(
      "refresh-client -A '%2:continue'",
    );
  });
});

it("renders the target kind of pane actions and filtered topology reads", () => {
  expect(refreshClientPaneAction(0, PaneAction.On)).toBe(
    "refresh-client -A '%0:on'",
  );
  expect(listPaneTopology({ paneId: 0 })).toContain("#{==:#{pane_id},%0}");
  expect(listPaneTopology({ windowId: 0 })).toContain("#{==:#{window_id},@0}");
  expect(() => refreshClientPaneAction(NaN, PaneAction.On)).toThrow(
    "Invalid pane id",
  );
  expect(() => listPaneTopology({ paneId: 0x100000000 })).toThrow(
    "Invalid pane id",
  );
  expect(() => listPaneTopology({ windowId: NaN })).toThrow(
    "Invalid window id",
  );
});

describe("refreshClientSubscribe", () => {
  it("simple name, what, format are individually single-quoted", () => {
    const result = refreshClientSubscribe("my-sub", "%0", "#{pane_title}");
    expect(result).toBe("refresh-client -B 'my-sub':'%0':'#{pane_title}'");
  });

  it("name with single quote is properly escaped", () => {
    const result = refreshClientSubscribe("sub's", "%*", "#{pane_id}");
    expect(result).toContain("'sub'\\''s'");
  });

  it("format with special chars is properly quoted", () => {
    const result = refreshClientSubscribe("s", "@*", "$(echo)");
    expect(result).toContain("'$(echo)'");
  });

  it("does not include a trailing newline", () => {
    const result = refreshClientSubscribe("a", "", "c");
    expect(result.endsWith("\n")).toBe(false);
  });

  // tmux unquotes the argument, then splits it at the first two colons: the
  // quoting cannot keep a colon inside the name.
  it.each(["wt:size", "a b", "tab\there", ""])(
    "refuses the name %j, which tmux would read as another subscription",
    (name) => {
      expect(() => refreshClientSubscribe(name, "%1", "#{pane_width}")).toThrow(
        TmuxInvalidCommandError,
      );
      expect(() => refreshClientUnsubscribe(name)).toThrow(
        TmuxInvalidCommandError,
      );
    },
  );
});

describe("refreshClientUnsubscribe", () => {
  it("simple name is single-quoted", () => {
    expect(refreshClientUnsubscribe("my-sub")).toBe(
      "refresh-client -B 'my-sub'",
    );
  });

  it("name with special chars is properly escaped", () => {
    const result = refreshClientUnsubscribe("sub's");
    expect(result).toBe("refresh-client -B 'sub'\\''s'");
  });

  it("does not include a trailing newline", () => {
    const result = refreshClientUnsubscribe("x");
    expect(result.endsWith("\n")).toBe(false);
  });
});

describe("sendKeys", () => {
  // Keys are sent as raw UTF-8 bytes in hex via `send -H` (mirrors the
  // canonical client). No key byte ever appears literally in the command
  // line, so control bytes and shell metacharacters are inert by construction.
  it("simple target and keys → hex-byte wire string", () => {
    expect(sendKeys("%1", "hello")).toBe("send-keys -H -t '%1' 68 65 6c 6c 6f");
  });

  it("target with single quote is properly escaped", () => {
    expect(sendKeys("it's", "x")).toBe("send-keys -H -t 'it'\\''s' 78");
  });

  it("empty keys returns null (no valid wire form — caller no-ops)", () => {
    // `send-keys -H` with zero hex args errors ("no key specified"), so the
    // encoder enforces the precondition: empty input has no command.
    expect(sendKeys("%1", "")).toBeNull();
  });

  it("keys containing $(cmd) become inert hex bytes", () => {
    expect(sendKeys("%2", "$(rm -rf /)")).toBe(
      "send-keys -H -t '%2' 24 28 72 6d 20 2d 72 66 20 2f 29",
    );
  });

  it("control bytes (Enter, Ctrl-C) and a literal LF encode as hex, not raw", () => {
    // CR (0x0d), Ctrl-C (0x03), then a multi-line paste with an embedded LF
    // (0x0a) — none may appear raw in the command line.
    expect(sendKeys("%0", "\r")).toBe("send-keys -H -t '%0' 0d");
    expect(sendKeys("%0", "\x03")).toBe("send-keys -H -t '%0' 03");
    expect(sendKeys("%0", "a\nb")).toBe("send-keys -H -t '%0' 61 0a 62");
  });

  it("multibyte UTF-8 keys send their exact byte sequence", () => {
    // 'é' is 0xC3 0xA9; '😀' (U+1F600) is 0xF0 0x9F 0x98 0x80.
    expect(sendKeys("%0", "é")).toBe("send-keys -H -t '%0' c3 a9");
    expect(sendKeys("%0", "\u{1F600}")).toBe(
      "send-keys -H -t '%0' f0 9f 98 80",
    );
  });

  it("does not include a trailing newline", () => {
    const result = sendKeys("%1", "x");
    if (result === null)
      throw new Error("non-empty keys must produce a command");
    expect(result.endsWith("\n")).toBe(false);
  });
});

describe("sendKeyBytes", () => {
  it("each byte becomes one hex key, including bytes ≥ 0x80 that are not UTF-8", () => {
    // A DEFAULT-encoded mouse press at column 129: ESC [ M, button, 0xa1, row.
    expect(
      sendKeyBytes("%3", new Uint8Array([0x1b, 0x5b, 0x4d, 0x20, 0xa1, 0x21])),
    ).toBe("send-keys -H -t '%3' 1b 5b 4d 20 a1 21");
  });

  it("no bytes returns null", () => {
    expect(sendKeyBytes("%3", new Uint8Array())).toBeNull();
  });
});

describe("splitWindow", () => {
  it("default options → horizontal split", () => {
    expect(splitWindow()).toBe("split-window -h");
  });

  it("explicit empty options → horizontal split", () => {
    expect(splitWindow({})).toBe("split-window -h");
  });

  it("vertical: true → -v", () => {
    expect(splitWindow({ vertical: true })).toBe("split-window -v");
  });

  it("vertical: false → -h (explicit)", () => {
    expect(splitWindow({ vertical: false })).toBe("split-window -h");
  });

  it("target only", () => {
    expect(splitWindow({ target: "%2" })).toBe("split-window -h -t '%2'");
  });

  it("vertical and target", () => {
    expect(splitWindow({ vertical: true, target: "main" })).toBe(
      "split-window -v -t 'main'",
    );
  });

  it("target with single quote is properly escaped", () => {
    expect(splitWindow({ target: "it's" })).toBe(
      "split-window -h -t 'it'\\''s'",
    );
  });

  it("does not include a trailing newline", () => {
    const result = splitWindow({ vertical: true, target: "x" });
    expect(result.endsWith("\n")).toBe(false);
  });
});

describe("refreshClientSetFlags", () => {
  it("single flag", () => {
    expect(refreshClientSetFlags(["pause-after"])).toBe(
      "refresh-client -f 'pause-after'",
    );
  });

  it("flag with value", () => {
    expect(refreshClientSetFlags(["pause-after=2"])).toBe(
      "refresh-client -f 'pause-after=2'",
    );
  });

  it("multiple flags comma-separated", () => {
    expect(refreshClientSetFlags(["pause-after=2", "no-output"])).toBe(
      "refresh-client -f 'pause-after=2,no-output'",
    );
  });

  it("disable form (! prefix passes through)", () => {
    expect(refreshClientSetFlags(["!pause-after"])).toBe(
      "refresh-client -f '!pause-after'",
    );
  });

  it("a flag holding a space or a quote stays one argument", () => {
    expect(refreshClientSetFlags(["pause-after=1 extra", "it's"])).toBe(
      `refresh-client -f 'pause-after=1 extra,it'\\''s'`,
    );
  });

  it("does not include a trailing newline", () => {
    const r = refreshClientSetFlags(["a"]);
    expect(r.endsWith("\n")).toBe(false);
  });
});

describe("refreshClientClearFlags", () => {
  it("single flag → !flag", () => {
    expect(refreshClientClearFlags(["pause-after"])).toBe(
      "refresh-client -f '!pause-after'",
    );
  });

  it("multiple flags → !a,!b,!c", () => {
    expect(
      refreshClientClearFlags(["pause-after", "no-output", "read-only"]),
    ).toBe("refresh-client -f '!pause-after,!no-output,!read-only'");
  });
});

describe("refreshClientReport", () => {
  // The whole `pane-id:report` token is quoted as a single argument so tmux
  // doesn't split on the colon (same fix as -A).
  it("simple OSC 10 color report", () => {
    const osc = "]10;rgb:1818/1818/1818\\";
    expect(refreshClientReport(0, osc)).toBe(`refresh-client -r '%0:${osc}'`);
  });

  it("pane id is rendered with % prefix", () => {
    expect(refreshClientReport(5, "x")).toBe("refresh-client -r '%5:x'");
  });

  it("report containing single quote is properly escaped", () => {
    expect(refreshClientReport(1, "it's")).toBe(
      "refresh-client -r '%1:it'\\''s'",
    );
  });

  it("does not include a trailing newline", () => {
    const r = refreshClientReport(0, "a");
    expect(r.endsWith("\n")).toBe(false);
  });
});

describe("refreshClientQueryClipboard", () => {
  it("produces exact wire string", () => {
    expect(refreshClientQueryClipboard()).toBe("refresh-client -l");
  });
});

describe("detachClient", () => {
  it("returns a single LF", () => {
    expect(detachClient()).toBe("\n");
  });

  it("is exactly one byte", () => {
    expect(detachClient().length).toBe(1);
  });
});

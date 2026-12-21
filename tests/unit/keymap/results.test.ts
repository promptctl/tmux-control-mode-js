import { it, expect, vi } from "vitest";
import {
  bindKeymap,
  type KeymapBinding,
  defaultTmuxKeymap,
  dispatchAction,
  parseChord,
} from "@promptctl/tmux-control-mode-js/keymap";
import { TmuxCommandError } from "@promptctl/tmux-control-mode-js/protocol";
import { deferred } from "../../helpers/deferred.js";

it("accepts an unparameterized binding with a transport detach receipt", () => {
  const binding: KeymapBinding = bindKeymap(
    {
      execute: () => Promise.resolve(response),
      detach: () => ({ sent: true }),
    },
    defaultTmuxKeymap(),
  );
  expect(binding.state).toBeDefined();
});

const response = {
  success: true,
  output: ["ok"],
  timestamp: 0,
  commandNumber: 1,
};
const action = { type: "new-window" } as const;
const refusal = new TmuxCommandError({
  ...response,
  success: false,
  output: ["refused"],
});

it.each([undefined, refusal, new Error("disconnected")])(
  "reports the original result while key handling stays synchronous (%s)",
  async (error) => {
    const gate = deferred<typeof response>();
    const sent: string[] = [];
    const client = {
      execute(command: string) {
        sent.push(command);
        return gate.promise;
      },
      detach() {},
    };
    const binding = bindKeymap(client, defaultTmuxKeymap());
    const delivered = deferred<unknown>();
    const seen: unknown[] = [];
    const off = binding.onResult((value) => {
      seen.push(value);
      delivered.resolve(value);
    });
    expect(binding.handleKey(parseChord("a"))).toBe(false);
    expect(binding.handleKey(parseChord("C-b"))).toBe(true);
    expect(binding.handleKey(parseChord("c"))).toBe(true);
    expect(sent).toEqual(["new-window"]);
    expect(seen).toEqual([]);
    if (error) gate.reject(error);
    else gate.resolve(response);
    const expected = error
      ? { kind: "error", action, error }
      : { kind: "command", action, response };
    expect(await delivered.promise).toEqual(expected);
    off();
    binding.handleKey(parseChord("C-b"));
    binding.handleKey(parseChord("c"));
    const direct = await dispatchAction(client, action);
    expect(direct).toEqual(expected);
    expect(
      direct.kind === "command"
        ? direct.response
        : direct.kind === "error"
          ? direct.error
          : direct.result,
    ).toBe(error ?? response);
    expect(seen).toEqual([expected]);
  },
);

it("keeps detach receipts distinct from command replies and catches synchronous throws", async () => {
  const receipt = { ok: false, reason: "closed", closing: true };
  const client = {
    detach: () => receipt,
    execute() {
      throw refusal;
    },
  };
  expect(await dispatchAction(client, { type: "detach" })).toMatchObject({
    kind: "detach",
    result: receipt,
  });
  expect(await dispatchAction(client, action)).toMatchObject({
    kind: "error",
    error: refusal,
  });
});

it("isolates a throwing result observer and still delivers the command", async () => {
  const errors: (() => void)[] = [];
  vi.stubGlobal("queueMicrotask", (cb: () => void) => errors.push(cb));
  try {
    const seen = deferred<unknown>();
    const binding = bindKeymap(
      { execute: () => response, detach() {} },
      defaultTmuxKeymap(),
    );
    binding.onResult(() => {
      throw new Error("host");
    });
    binding.onResult(seen.resolve);
    binding.handleKey(parseChord("C-b"));
    binding.handleKey(parseChord("c"));
    expect(await seen.promise).toEqual({ kind: "command", action, response });
    expect(errors[0]).toThrow("host");
  } finally {
    vi.unstubAllGlobals();
  }
});

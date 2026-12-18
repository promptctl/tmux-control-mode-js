// tests/unit/commands-new-window.test.ts
// Unit coverage for the commands that start a pane's process (newWindow,
// respawnPane): the command each sends, what each refuses before sending, and
// how newWindow reads the reply, against a fake TmuxConnection that answers as
// tmux 3.8. What tmux does with those commands is verified against real tmux in
// tests/integration/client.test.ts's CMD-05; newEmptyWindow, and respawnPane
// below its tmux floor, are in command-version-gates.test.ts with the other
// version-gated commands.

import { describe, it, expect } from "vitest";
import { FakeTmuxClient } from "../helpers/fake-tmux-client.js";
import { deferred } from "../helpers/deferred.js";
import { startCommand } from "../../src/command-run.js";
import type { TmuxConnection } from "../../src/client.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  newWindow,
  splitPane,
  respawnPane,
  WindowSetupError,
  closeWindow,
} from "../../src/commands/index.js";
import type { PaneProcess } from "../../src/commands/index.js";
import { TmuxReplyFormatError } from "../../src/errors.js";
import { displayMessageVersion } from "../../src/protocol/encoder.js";

const VERSION_PROBE = displayMessageVersion();

it("rejects a stale run even during the disconnect event and after an identical launch", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  const { client: wire, sent } = fakeConnection(["@3\t%7\t"]);
  const capture = deferred<CommandResponse>();
  client.execute = (command) => {
    if (!command.includes("capture-pane")) return wire.execute(command);
    sent.push(command);
    return capture.promise;
  };
  const options = { sessionId: 0, command: "exit 0" };
  let cleanup: Promise<void> | undefined;
  // [LAW:no-ambient-temporal-coupling] Listeners registered before launch
  // run before the library hears about the disconnect.
  client.on("connection-state", ({ state }) => {
    if (state.status === "reconnecting") {
      client.setConnectionState({ status: "ready" });
    } else if (state.status === "ready") cleanup = run.closeWindow();
  });
  const run = await startCommand(client, options);
  const held = client.held().listeners;
  const other = await startCommand(client, options);
  expect(client.held().listeners).toEqual(held);
  const pending = run.readText();
  const prior = sent.length;
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  capture.resolve({
    success: true,
    timestamp: 0,
    commandNumber: 7,
    output: ["late", "0\t"],
  });
  await expect(pending).rejects.toThrow(/connection ended/);
  await expect(cleanup).rejects.toThrow(/connection ended/);
  expect(sent).toHaveLength(prior);
  const fresh = await startCommand(client, options);
  const before = sent.length;
  await expect(run.wait()).rejects.toThrow(/connection ended/);
  await expect(run.readText()).rejects.toThrow(/connection ended/);
  await expect(run.linkWindow(1)).rejects.toThrow(/connection ended/);
  await expect(other.closeWindow()).rejects.toThrow(/connection ended/);
  expect(sent).toHaveLength(before);
  await fresh.closeWindow();
  expect(sent.at(-1)).toContain("kill-window");
});

it("reports an acknowledged link if the connection ends before delivery", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  client.execute = fakeConnection(["@3\t%7\t"]).client.execute;
  const job = await startCommand(client, { sessionId: 0, command: "true" });
  const reply = deferred<CommandResponse>();
  client.execute = () => reply.promise;
  const pending = job.linkWindow(1);
  reply.resolve({ success: true, timestamp: 0, commandNumber: 8, output: [] });
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  await expect(pending).rejects.toMatchObject({
    name: "WindowLinkSetupError",
    linked: { sessionId: 1, windowId: 3, paneId: 7 },
  });
});

it("rejects ambiguous and unusable required directories before sending", async () => {
  const { client, sent } = fakeConnection([]);
  const options = { sessionId: 0, command: "true", requireCwd: "/project" };
  await expect(startCommand(client, { ...options, cwd: "/" })).rejects.toThrow(
    /requireCwd/,
  );
  for (const requireCwd of ["", "relative", "/a\0b", "/\ud800"]) {
    await expect(
      startCommand(client, { ...options, requireCwd }),
    ).rejects.toThrow(RangeError);
  }
  for (const program of ["", "A=B", "-"]) {
    await expect(
      startCommand(client, { ...options, command: [program, "true"] }),
    ).rejects.toThrow(RangeError);
  }
  expect(sent).toEqual([]);
});

it("distinguishes missing command, allocated launch failure and refused cleanup", async () => {
  const { client, sent } = fakeConnection(["@3\t%7\t"]);
  // @ts-expect-error JS callers must supply a command too.
  await expect(startCommand(client, { sessionId: 0 })).rejects.toThrow(
    /command/,
  );
  expect(sent).toHaveLength(0);
  const options = { sessionId: 0, command: "true" };
  const run = await startCommand(client, options);
  const execute = client.execute;
  client.execute = async (command) => ({
    ...(await execute(command)),
    success:
      !command.startsWith("kill-window") && !command.startsWith("set-option"),
  });
  await expect(run.closeWindow()).rejects.toMatchObject({
    name: "TmuxCommandError",
  });
  await expect(startCommand(client, options)).rejects.toMatchObject({
    name: "WindowSetupError",
    created: { windowId: 3, paneId: 7 },
  });
});

// Records every command sent, so "nothing was sent" is the empty list. The
// version probe is answered as tmux 3.8, every other command with `output`.
function fakeConnection(
  output: readonly string[],
  version = "3.8",
): {
  client: TmuxConnection;
  sent: string[];
} {
  const sent: string[] = [];
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "ready" });
  Object.assign(client, {
    execute: (command: string): Promise<CommandResponse> => {
      sent.push(command);
      return Promise.resolve({
        commandNumber: sent.length,
        timestamp: Date.now(),
        output: command === VERSION_PROBE ? [version] : output,
        success: true,
      });
    },
  });
  return { client, sent };
}

it("never splits the active pane when the required numeric ID is absent or raw", async () => {
  const { client, sent } = fakeConnection([]);
  for (const paneId of [undefined, "0"]) {
    await expect(
      // @ts-expect-error exercise JavaScript callers
      splitPane(client, { paneId, orientation: "horizontal" }),
    ).rejects.toThrow(RangeError);
  }
  expect(sent).toEqual([]);
});

const NEW_WINDOW = "new-window -d -t '$4:' -P -F '#{window_id}\t#{pane_id}\t'";

// A process tmux would honor somewhere other than asked, and the field the
// refusal names.
const REFUSED: readonly (readonly [PaneProcess, string])[] = [
  [{ cwd: "" }, "PaneProcess.cwd"],
  [{ cwd: "proj" }, "PaneProcess.cwd"],
  [{ cwd: "~/proj" }, "PaneProcess.cwd"],
  [{ cwd: "/tmp/a\0b" }, "PaneProcess.cwd"],
  [{ command: "" }, "PaneProcess.command"],
  [{ command: "a\0b" }, "PaneProcess.command"],
  [{ command: [""] }, "PaneProcess.command"],
  [{ command: ["run", "a\0b"] }, "PaneProcess.command"],
  [{ command: ["run", "\ud800"] }, "PaneProcess.command"],
  [{ environment: { "": "v" } }, "PaneProcess.environment name"],
  [{ environment: { "A=B": "v" } }, "PaneProcess.environment name"],
  [{ environment: { "A\0B": "v" } }, "PaneProcess.environment name"],
  [{ environment: { A: "a\0b" } }, "PaneProcess.environment value of A"],
];

describe("newWindow", () => {
  it("rejects missing program words and env assignments before retained allocation", async () => {
    const { client, sent } = fakeConnection([]);
    const sparse = ["tool"];
    sparse.length = 2;
    for (const command of [[], sparse, ["a=b"], ["-"], ["run", 2], null]) {
      await expect(
        // @ts-expect-error JavaScript callers can supply malformed vectors.
        newWindow(client, { sessionId: 0, keepOnExit: "always", command }),
      ).rejects.toThrow(RangeError);
    }
    expect(sent).toEqual([]);
  });
  it("opens a background window in the session with that id, with cwd and command", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, {
      sessionId: 4,
      cwd: "/home/me/it's here",
      command: "vim notes.md",
    });

    expect(sent).toEqual([
      `${NEW_WINDOW} -c '/home/me/it'\\''s here' -- 'vim notes.md'`,
    ]);
  });

  it("doubles '#' in cwd so tmux's format expansion leaves it literal, but not in command", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, {
      sessionId: 4,
      cwd: "/tmp/a#Sb",
      command: "echo #S",
    });

    expect(sent).toEqual([`${NEW_WINDOW} -c '/tmp/a##Sb' -- 'echo #S'`]);
  });

  it("passes each environment entry as its own -e, quoted and otherwise as written", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, {
      sessionId: 4,
      environment: { QUOTE: "it's", FORMAT: "#{session_name}", EQ: "a=b" },
    });

    expect(sent).toEqual([
      `${NEW_WINDOW} -e 'QUOTE=it'\\''s' -e 'FORMAT=#{session_name}' -e 'EQ=a=b'`,
    ]);
  });

  it("carries a newline in cwd, environment and command on one command line", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, {
      sessionId: 4,
      cwd: "/tmp/a\nb",
      environment: { NOTE: "x\ny" },
      command: "echo 1\necho 2",
    });

    expect(sent).toEqual([
      `${NEW_WINDOW} -c '/tmp/a'"\\n"'b' -e 'NOTE=x'"\\n"'y' -- 'echo 1'"\\n"'echo 2'`,
    ]);
  });

  it("drops -d for select: true, so the window becomes the session's current one", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, { sessionId: 4, select: true });

    expect(sent).toEqual([
      "new-window -t '$4:' -P -F '#{window_id}\t#{pane_id}\t'",
    ]);
  });

  it("omits -c and the command when neither is given, leaving both to tmux", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, { sessionId: 4 });

    expect(sent).toEqual([NEW_WINDOW]);
  });

  it("puts a command starting with '-' after '--', so tmux does not read it as flags", async () => {
    const { client, sent } = fakeConnection(["@3\t%7\t"]);
    await newWindow(client, { sessionId: 4, command: "-t=other:" });

    expect(sent).toEqual([`${NEW_WINDOW} -- '-t=other:'`]);
  });

  it.each(REFUSED)(
    "rejects a process tmux would honor somewhere else, without sending: %j names %s",
    async (paneProcess, field) => {
      const { client, sent } = fakeConnection(["@3\t%7\t"]);
      const attempt = newWindow(client, { sessionId: 4, ...paneProcess });
      await expect(attempt).rejects.toBeInstanceOf(RangeError);
      await expect(attempt).rejects.toThrow(field);
      expect(sent).toEqual([]);
    },
  );

  // An environment value is often a credential, and errors are logged.
  it.each<readonly [string, Record<string, string>, readonly string[]]>([
    ["a refused value", { API_KEY: "s3cret\0" }, ["@3\t%7\t"]],
    [
      "a refused name written NAME=value",
      { "API_KEY=s3cret": "" },
      ["@3\t%7\t"],
    ],
    ["a reply that is not the ids", { API_KEY: "s3cret" }, ["nonsense"]],
  ])(
    "rejects without quoting an environment value: %s",
    async (_case, environment, output) => {
      const { client } = fakeConnection(output);
      const error: unknown = await newWindow(client, {
        sessionId: 4,
        environment,
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify(error)).not.toContain("s3cret");
      expect((error as Error).message).not.toContain("s3cret");
    },
  );

  it.each([[["@12\t%40\t"]], [["@12\t%40\t\r"]]])(
    "parses the reply %j into numeric window and pane ids",
    async (output) => {
      const { client } = fakeConnection(output);
      await expect(newWindow(client, { sessionId: 4 })).resolves.toEqual({
        windowId: 12,
        paneId: 40,
      });
    },
  );

  it.each([
    [[]],
    [["%40\t"]],
    [["@12\t%40"]],
    [["@12\t%40\t", "@13\t%41\t"]],
    [["@x\t%40\t"]],
  ])(
    "rejects with TmuxReplyFormatError carrying the raw reply for %j",
    async (output) => {
      const { client } = fakeConnection(output);
      const attempt = newWindow(client, { sessionId: 4 });
      await expect(attempt).rejects.toBeInstanceOf(TmuxReplyFormatError);
      await expect(attempt).rejects.toMatchObject({ output });
    },
  );
});

describe("respawnPane", () => {
  it("issues respawn-pane on the pane with cwd, environment, and command", async () => {
    const { client, sent } = fakeConnection([]);
    await respawnPane(client, 7, {
      command: "echo #S",
      environment: { QUOTE: "it's", FORMAT: "#{session_name}" },
      cwd: "/tmp/a#Sb",
    });

    expect(sent).toEqual([
      VERSION_PROBE,
      "respawn-pane -t '%7' -c '/tmp/a##Sb' " +
        "-e 'QUOTE=it'\\''s' -e 'FORMAT=#{session_name}' -- 'echo #S'",
    ]);
  });

  it("issues a bare respawn-pane when no process is given, leaving it to tmux", async () => {
    const { client, sent } = fakeConnection([]);
    await respawnPane(client, 7);

    expect(sent).toEqual([VERSION_PROBE, "respawn-pane -t '%7'"]);
  });

  it("puts a command starting with '-' after '--', so tmux does not read it as the kill flag", async () => {
    const { client, sent } = fakeConnection([]);
    await respawnPane(client, 7, { command: "-k" });

    expect(sent).toEqual([VERSION_PROBE, "respawn-pane -t '%7' -- '-k'"]);
  });

  it.each(REFUSED)(
    "rejects a process tmux would honor somewhere else, without sending: %j names %s",
    async (paneProcess, field) => {
      const { client, sent } = fakeConnection([]);
      const attempt = respawnPane(client, 7, paneProcess);
      await expect(attempt).rejects.toBeInstanceOf(RangeError);
      await expect(attempt).rejects.toThrow(field);
      expect(sent).toEqual([]);
    },
  );
});

it.each([
  ["new-window", 2],
  ["set-option", 3],
  ["respawn-pane", 4],
] as const)(
  "never carries a %s result across a reconnect",
  async (step, count) => {
    const client = new FakeTmuxClient();
    client.setConnectionState({ status: "ready" });
    const { client: wire, sent } = fakeConnection(["@3\t%7\t"]);
    client.execute = (command) => {
      const result = wire.execute(command);
      if (command.startsWith(step)) {
        client.setConnectionState({ status: "reconnecting", attempt: 1 });
        client.setConnectionState({ status: "ready" });
      }
      return result;
    };
    await expect(
      newWindow(client, { sessionId: 0, keepOnExit: "always" }),
    ).rejects.toMatchObject({
      created: { windowId: 3, paneId: 7 },
      cause: { message: "Connection ended during pane launch" },
    });
    expect(sent).toHaveLength(count);
    expect(client.held().listeners).toEqual([]);
  },
);

it("allows a queued probe to establish its first ready connection", async () => {
  const client = new FakeTmuxClient();
  client.setConnectionState({ status: "reconnecting", attempt: 1 });
  const { client: wire } = fakeConnection(["@3\t%7\t"]);
  client.execute = (command) => {
    if (command === VERSION_PROBE) {
      client.setConnectionState({ status: "connecting" });
      client.setConnectionState({ status: "ready" });
    }
    return wire.execute(command);
  };
  expect(
    await newWindow(client, { sessionId: 0, keepOnExit: "always" }),
  ).toEqual({ windowId: 3, paneId: 7 });
  expect(client.held().listeners).toEqual([]);
});

it.each(["display-message", "respawn-pane"])(
  "rejects a refused %s even if the adapter returns a reply",
  async (prefix) => {
    const { client } = fakeConnection([]);
    const execute = client.execute;
    client.execute = async (command) => ({
      ...(await execute(command)),
      success: !command.startsWith(prefix),
    });
    await expect(
      respawnPane(client, 7, { command: ["tool"] }),
    ).rejects.toMatchObject({ name: "TmuxCommandError" });
  },
);

it("hands the allocated window to the caller when setup fails", async () => {
  const { client, sent } = fakeConnection(["@3\t%7\t"]);
  const cause = new Error("option refused");
  const execute = client.execute;
  client.execute = (cmd: string) =>
    cmd.startsWith("set-option") ? Promise.reject(cause) : execute(cmd);
  const error: unknown = await newWindow(client, {
    sessionId: 0,
    keepOnFailure: true,
    command: "run",
  }).catch((e: unknown) => e);
  if (!(error instanceof WindowSetupError))
    throw new Error("missing setup error");
  expect(error.cause).toBe(cause);
  expect(error.created).toEqual({ windowId: 3, paneId: 7 });
  await closeWindow(client, error.created.windowId);
  expect(sent.at(-1)).toBe("kill-window -t @3");
  expect(sent.some((s) => s.startsWith("respawn-pane"))).toBe(false);
});
it("stops before launching if the adapter returns a refused option as data", async () => {
  const { client, sent } = fakeConnection(["@3\t%7\t"]);
  const execute = client.execute;
  client.execute = async (command) => {
    const reply = await execute(command);
    return command.startsWith("set-option")
      ? { ...reply, success: false, output: ["refused"] }
      : reply;
  };
  await expect(
    newWindow(client, { sessionId: 0, keepOnFailure: true }),
  ).rejects.toMatchObject({
    created: { windowId: 3, paneId: 7 },
    cause: { message: "refused" },
  });
  expect(sent.some((s) => s.startsWith("respawn-pane"))).toBe(false);
});

it("refuses mixed or unknown retention before allocation", async () => {
  const { client, sent } = fakeConnection([]);
  await expect(
    newWindow(client, {
      sessionId: 0,
      keepOnFailure: false,
      keepOnExit: "always",
    }),
  ).rejects.toThrow(RangeError);
  await expect(
    // @ts-expect-error Exercise a JavaScript caller.
    newWindow(client, { sessionId: 0, keepOnExit: "sometimes" }),
  ).rejects.toThrow(RangeError);
  expect(sent).toEqual([]);
});

it("refuses retention on older servers before opening a window", async () => {
  const { client, sent } = fakeConnection([], "3.5");
  await expect(
    newWindow(client, { sessionId: 0, keepOnExit: "always" }),
  ).rejects.toMatchObject({
    name: "UnsupportedTmuxVersionError",
    required: { major: 3, minor: 6 },
  });
  expect(sent).toEqual([VERSION_PROBE]);
});

it("returns the temporary window's cleanup IDs if a 3.6 launch cannot split", async () => {
  const { client, sent } = fakeConnection(["@3\t%7\t"], "3.6");
  const execute = client.execute;
  const cause = new Error("no space for new pane");
  client.execute = (command) =>
    command.includes("split-window") ? Promise.reject(cause) : execute(command);
  await expect(
    newWindow(client, {
      sessionId: 4,
      keepOnExit: "always",
      command: ["tool"],
    }),
  ).rejects.toMatchObject({ cause, created: { windowId: 3, paneId: 7 } });
  expect(sent).toEqual([VERSION_PROBE, `${NEW_WINDOW} -- /bin/cat -u`]);
});

it("returns cleanup IDs on a refused retained respawn", async () => {
  const { client } = fakeConnection(["@3\t%7\t"]);
  const execute = client.execute;
  const cause = new Error("respawn refused");
  client.execute = (command) =>
    command.startsWith("respawn-pane")
      ? Promise.reject(cause)
      : execute(command);
  await expect(
    newWindow(client, { sessionId: 0, keepOnExit: "always" }),
  ).rejects.toMatchObject({ cause, created: { windowId: 3, paneId: 7 } });
});

it("validates retained launch input before allocating a resource", async () => {
  const { client, sent } = fakeConnection([]);
  await expect(
    newWindow(client, { sessionId: 0, keepOnFailure: true, command: "" }),
  ).rejects.toThrow(RangeError);
  expect(sent).toHaveLength(0);
});

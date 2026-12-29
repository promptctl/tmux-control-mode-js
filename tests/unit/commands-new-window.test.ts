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
import { TmuxClient, type TmuxConnection } from "../../src/client.js";
import type { CommandResponse } from "../../src/protocol/types.js";
import {
  newWindow,
  splitPane,
  respawnPane,
  WindowSetupError,
  closeWindow,
} from "../../src/commands/index.js";
import type {
  NewWindowOptions,
  PaneProcess,
} from "../../src/commands/index.js";
import { TmuxCommandError, TmuxReplyFormatError } from "../../src/errors.js";
import { launchInTarget } from "../../src/panes.js";
import {
  displayMessageVersion,
  inDirectory,
} from "../../src/protocol/encoder.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";

const VERSION_PROBE = displayMessageVersion();

it.each([
  [{ select: 1 }, "select must be a boolean"],
  [{ cwd: null }, "PaneProcess.cwd must be a string"],
  [{ command: null }, "PaneProcess.command needs a program"],
  [{ environment: null }, "PaneProcess.environment must be an object"],
  [
    { environment: { KEY: null } },
    "PaneProcess.environment value of KEY must be a string",
  ],
  [{ sessionId: NaN }, "Invalid session id"],
] as const)(
  "refuses invalid launch options %j before ordinary or retained launches send anything",
  async (invalid, diagnostic) => {
    const { client, sent } = fakeConnection([]);
    const options = { sessionId: 0, ...invalid } as NewWindowOptions;
    await expect(newWindow(client, options)).rejects.toThrow(diagnostic);
    await expect(
      newWindow(client, { ...options, keepOnExit: "always" }),
    ).rejects.toThrow(diagnostic);
    expect(sent).toEqual([]);
  },
);

it("refuses invalid program inputs before resolving the requested session", async () => {
  const sent: string[] = [];
  const client = new TmuxClient({
    onData(listener) {
      listener(STARTUP_GREETING);
    },
    send(command) {
      sent.push(command);
      return { ok: false, reason: "unexpected command", closing: false };
    },
    onClose() {},
    close() {},
  });
  const options = {
    session: "project",
    directory: "/project",
    command: ["echo", "hi"],
  } as const;
  for (const [invalid, diagnostic] of [
    [{ directory: null }, "directory must be a string"],
    [{ command: null }, "PaneProcess.command needs a program"],
    [
      { command: ["echo", null] },
      "PaneProcess.command argument must be a string",
    ],
  ] as const) {
    await expect(
      // @ts-expect-error JavaScript callers can supply null fields or arguments.
      launchInTarget(client, { ...options, ...invalid }),
    ).rejects.toThrow(diagnostic);
  }
  expect(sent).toEqual([]);
  client.close();
});

it("refuses unusable working directories and programs before allocating a pane", async () => {
  const { client, sent } = fakeConnection([]);
  const launch = async (directory: string, program: string) =>
    newWindow(client, {
      sessionId: 0,
      command: inDirectory(directory, [program, "true"]),
      keepOnExit: "always",
    });
  for (const directory of ["", "relative", "/a\0b", "/\ud800"]) {
    await expect(launch(directory, "echo")).rejects.toThrow(RangeError);
  }
  for (const program of ["", "A=B", "-"]) {
    await expect(launch("/project", program)).rejects.toThrow(RangeError);
  }
  expect(sent).toEqual([]);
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
    [["@4294967296\t%40\t"]],
  ])(
    "reports possible creation without assigning IDs for %j",
    async (output) => {
      const { client, sent } = fakeConnection(output);
      const attempt = newWindow(client, { sessionId: 4 });
      await expect(attempt).rejects.toBeInstanceOf(TmuxReplyFormatError);
      await expect(attempt).rejects.toMatchObject({
        command: "new-window",
        output,
        message: expect.stringMatching(
          /may have created.*no reliable creation IDs/,
        ),
      });
      expect(sent).toEqual([NEW_WINDOW]);
    },
  );

  it.each([
    [["diagnostic", "@12\t%40\t\r", "@13\t%41"]],
    [["@12\t%40\t", "@12\t%40\t"]],
  ])(
    "preserves a unique pair in malformed creation reply %j",
    async (output) => {
      const { client, sent } = fakeConnection(output);
      const attempt = newWindow(client, {
        sessionId: 4,
        environment: { API_KEY: "secret-env" },
        command: ["tool", "secret-arg"],
      });
      await expect(attempt).rejects.toBeInstanceOf(WindowSetupError);
      await expect(attempt).rejects.toMatchObject({
        created: { windowId: 12, paneId: 40 },
        cause: expect.objectContaining({
          name: "TmuxReplyFormatError",
          command: "new-window",
          output,
        }),
      });
      await expect(attempt).rejects.not.toThrow(/secret-env|secret-arg/);
      expect(sent).toHaveLength(1);
    },
  );

  it("preserves a tmux refusal even if its diagnostic resembles a receipt", async () => {
    const { client, sent } = fakeConnection(["@12\t%40\t"]);
    const execute = client.execute;
    client.execute = async (command) => ({
      ...(await execute(command)),
      success: false,
    });
    const attempt = newWindow(client, { sessionId: 4 });
    await expect(attempt).rejects.toBeInstanceOf(TmuxCommandError);
    await expect(attempt).rejects.toMatchObject({
      response: { output: ["@12\t%40\t"] },
    });
    expect(sent).toEqual([NEW_WINDOW]);
  });
});

it("reports the created split pane in its existing window on a damaged reply", async () => {
  const { client, sent } = fakeConnection(["@12\t%41\t", "diagnostic"]);
  const attempt = splitPane(client, { paneId: 40, orientation: "horizontal" });
  await expect(attempt).rejects.toBeInstanceOf(WindowSetupError);
  await expect(attempt).rejects.toMatchObject({
    created: { windowId: 12, paneId: 41 },
    cause: expect.objectContaining({
      name: "TmuxReplyFormatError",
      command: "split-window",
    }),
    message: expect.stringContaining("reported pane %41 in window @12"),
  });
  expect(sent).toHaveLength(1);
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
    keepOnExit: "failed",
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
    newWindow(client, { sessionId: 0, keepOnExit: "failed" }),
  ).rejects.toMatchObject({
    created: { windowId: 3, paneId: 7 },
    cause: { message: "refused" },
  });
  expect(sent.some((s) => s.startsWith("respawn-pane"))).toBe(false);
});

it("refuses unknown retention before allocation", async () => {
  const { client, sent } = fakeConnection([]);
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

it.each([
  [["diagnostic", "@3\t%8\t"], 8],
  [["@3\t%8\t", "@3\t%9\t"], 7],
  [["@8\t%9\t"], 7],
  [["@3\t%7\t"], 7],
] as const)(
  "preserves the retained window address from split reply %j with pane %i",
  async (output, paneId) => {
    const { client, sent } = fakeConnection(["@3\t%7\t"], "3.6");
    const execute = client.execute;
    client.execute = async (command) => {
      const reply = await execute(command);
      return command.includes("split-window") ? { ...reply, output } : reply;
    };
    const attempt = newWindow(client, {
      sessionId: 4,
      keepOnExit: "always",
      command: ["tool", "secret-arg"],
    });
    await expect(attempt).rejects.toBeInstanceOf(WindowSetupError);
    await expect(attempt).rejects.toMatchObject({
      created: { windowId: 3, paneId },
      cause: expect.objectContaining({
        name: "TmuxReplyFormatError",
        command: "split-window",
        output,
      }),
    });
    await expect(attempt).rejects.not.toThrow("secret-arg");
    expect(sent).toEqual([
      VERSION_PROBE,
      `${NEW_WINDOW} -- /bin/cat -u`,
      expect.stringMatching(/^set-option .* ; split-window /),
    ]);
  },
);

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
    newWindow(client, { sessionId: 0, keepOnExit: "failed", command: "" }),
  ).rejects.toThrow(RangeError);
  expect(sent).toHaveLength(0);
});

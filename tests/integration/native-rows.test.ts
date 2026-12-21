import { describe, expect, expectTypeOf, it, type TestContext } from "vitest";
import { connect, TmuxCommandError } from "@promptctl/tmux-control-mode-js";
import { readUntil, tmux, uniqueSocket } from "../helpers/integration.js";

// [LAW:effects-at-boundaries] Only the fixture creates sessions. It owns
// precisely these sessions on a fresh socket.
async function fixture({ onTestFinished }: TestContext) {
  const socketPath = uniqueSocket("rows");
  const run = (...args: string[]) => tmux(socketPath, args);
  for (const session of ["work", "review"]) {
    run("new-session", "-ds", session, "sleep 60");
    onTestFinished(() => {
      run("kill-session", "-t", "=" + session);
    });
  }
  async function attach(session: string) {
    const client = await connect({ socketPath, session });
    onTestFinished(() => client.close());
    return client;
  }
  return { run, attach, client: await attach("work") };
}

describe.skipIf(process.env.TMUX_INTEGRATION !== "1")("native rows", () => {
  it("finds each matching project link, including a completed pane with status zero", async (context) => {
    const { client, run } = await fixture(context);
    const project = "%end 1 2 3\téditeur 🍎\\src\\n\n%error 4 5 6\r";
    run("set-option", "-p", "-t", "%1", "@project", project);
    run("link-window", "-d", "-s", "@1", "-t", "review:4");
    run("set-option", "-wg", "remain-on-exit", "on");
    run("new-window", "-d", "-t", "review:5", "/bin/sh", "-c", "exit 0");
    run("set-option", "-p", "-t", "%2", "@project", "%error finished");
    await readUntil(
      () => run("display-message", "-pt", "%2", "#{pane_dead_status}"),
      (status) => status === "0",
      "retained pane exit",
    );

    const projects = await client.rows(
      ["list-panes", "-a", "-f", "#{@project}"],
      {
        project: "#{@project}",
        session: "#{session_id}",
        window: "#{window_id}",
        index: "#{window_index}",
        pane: "#{pane_id}",
        state: "#{?pane_dead,exited,running}",
        status: "#{pane_dead_status}",
      },
    );
    const running = {
      project,
      session: "$1",
      window: "@1",
      pane: "%1",
      state: "running",
      status: "",
    };
    expect(projects).toEqual([
      { ...running, index: "0" },
      { ...running, index: "4" },
      {
        project: "%error finished",
        session: "$1",
        window: "@2",
        index: "5",
        pane: "%2",
        state: "exited",
        status: "0",
      },
    ]);

    expect(await client.rows(["list-windows", "-t", "$1"], {})).toEqual([
      {},
      {},
      {},
    ]);
    expect(
      await client.rows(["list-panes", "-a", "-f", "#{@absent}"], {
        id: "#{pane_id}",
      }),
    ).toEqual([]);
    expect(
      await client.exec(["list-panes", "-F", "#{session_id}:#{pane_id}"]),
    ).toEqual(["$0:%0"]);
    expect(run("list-clients", "-F", "#{session_name}")).toBe("work");
  });

  it("inspects the attached clients without changing the set or their sessions", async (context) => {
    const { client, run, attach } = await fixture(context);
    await attach("review");
    const attached = () =>
      run("list-clients", "-F", "#{client_name} #{client_pid} #{session_name}")
        .split("\n")
        .sort();
    const before = attached();
    expect(before).toHaveLength(2);

    const clients = await client.rows(["list-clients"], {
      name: "#{client_name}",
      pid: "#{client_pid}",
      session: "#{session_name}",
    });
    expectTypeOf(clients).toEqualTypeOf<
      readonly {
        readonly name: string;
        readonly pid: string;
        readonly session: string;
      }[]
    >();
    expect(
      clients
        .map(({ name, pid, session }) => [name, pid, session].join(" "))
        .sort(),
    ).toEqual(before);
    expect(attached()).toEqual(before);
  });

  it("keeps literal braces and quotes in mixed formats and passes filters as words", async (context) => {
    const { client } = await fixture(context);
    expect(
      await client.rows(
        ["list-sessions", "-f", "#{==:#{session_name},review}"],
        {
          description: "  it's {#{session_name}} #} ## } ",
          constant: "Málaga 🍎\t\n\\",
          trailing: "###",
          blank: "",
        },
      ),
    ).toEqual([
      {
        description: "  it's {review} } # } ",
        constant: "Málaga 🍎\t\n\\",
        trailing: "#",
        blank: "",
      },
    ]);
    await expect(
      client.rows(["list-panes", ";", "new-window"], {}),
    ).rejects.toBeInstanceOf(TmuxCommandError);
    expect(await client.exec("list-windows -F '#{window_id}'")).toEqual(["@0"]);
  });
});

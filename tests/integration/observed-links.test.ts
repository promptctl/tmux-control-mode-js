import { when } from "mobx";
import { describe, expect, it, type TestContext } from "vitest";
import { watchServer } from "@promptctl/tmux-control-mode-js/mobx";
import {
  meetsTmuxVersion,
  RETAIN_EXIT_MIN_VERSION,
} from "../../src/tmux-compat.js";
import { tmux, uniqueSocket } from "../helpers/integration.js";
import { killTmuxServer } from "../helpers/reap-test-sockets.js";
import { runningTmuxVersion } from "../helpers/running-tmux.js";

const version = process.env.TMUX_INTEGRATION === "1" && runningTmuxVersion();
const canRetain = version && meetsTmuxVersion(version, RETAIN_EXIT_MIN_VERSION);

function workspace({ onTestFinished }: TestContext) {
  const socketName = uniqueSocket("observed-links");
  const run = (...args: string[]) => tmux(socketName, args);
  onTestFinished(() => {
    killTmuxServer(socketName);
  });
  run("new-session", "-ds", "work", "-x", "100", "-y", "30", "sleep", "60");
  run("new-session", "-ds", "review", "sleep", "60");

  async function observe() {
    const server = watchServer({ socketName, session: "work" });
    onTestFinished(() => server.dispose());
    await when(
      () => server.connection.status === "ready" && !!server.session(1),
      { timeout: 5_000 },
    );
    return { work: server.session(0)!, review: server.session(1)! };
  }

  return { observe, run };
}

describe.skipIf(!canRetain)("observed window links", () => {
  it("shares a retained failure without changing focus and removes only its review link", async (context) => {
    const { observe, run } = workspace(context);
    run("set-option", "-t", "review", "base-index", "4");
    run("new-window", "-dt", "review:4", "sleep", "60");
    run("new-window", "-dt", "review:6", "sleep", "60");
    const { work, review } = await observe();
    const focus = () =>
      run("list-sessions", "-F", "#{session_id}:#{window_id}.#{pane_id}");
    const links = () =>
      run("list-windows", "-t", "review", "-F", "#{window_index}:#{window_id}");
    const initialFocus = focus();
    const initialLinks = links();
    const job = await work.launch({
      directory: "/",
      command: ["/bin/sh", "-c", "echo 'checkout failed'; exit 17"],
    });
    const exit = { kind: "status", status: 17 };
    await expect(job.waitForPaneExit()).resolves.toEqual(exit);

    run("new-session", "-ds", "review-peer", "-t", "review");
    await expect(review.linkWindow(job)).rejects.toMatchObject({
      reason: "link-refused",
    });
    expect(links()).toBe(initialLinks);
    run("kill-session", "-t", "=review-peer");

    const shared = await review.linkWindow(job);
    expect(shared).toMatchObject({
      session_id: "$1",
      window_id: job.window_id,
      pane_id: job.pane_id,
      window_index: 5,
    });
    expect(links().split("\n")).toContain(
      `${shared.window_index}:${job.window_id}`,
    );
    expect(focus()).toBe(initialFocus);
    await expect(shared.waitForPaneExit()).resolves.toEqual(exit);
    await expect(shared.readText({ history: "all" })).resolves.toContain(
      "checkout failed",
    );
    const sharedLinks = links();
    await expect(review.linkWindow(job)).rejects.toMatchObject({
      reason: "link-refused",
    });
    expect(links()).toBe(sharedLinks);

    await shared.unlinkWindow();
    expect(links()).toBe(initialLinks);
    expect(focus()).toBe(initialFocus);
    await expect(shared.readText()).rejects.toThrow();
    await expect(job.readText({ history: "all" })).resolves.toContain(
      "checkout failed",
    );
  });

  it("refuses a foreign watcher, an ambiguous source and a pane moved out of its window", async (context) => {
    const { observe, run } = workspace(context);
    const { work, review } = await observe();
    const other = await observe();
    const job = await work.launch({ directory: "/", command: ["sleep", "60"] });
    const reviewLinks = () =>
      run("list-windows", "-t", "review", "-F", "#{window_id}");
    const original = reviewLinks();
    await expect(other.review.linkWindow(job)).rejects.toThrow(
      /different server observer/,
    );

    run("link-window", "-d", "-s", job.window_id, "-t", "work:9");
    await expect(review.linkWindow(job)).rejects.toMatchObject({
      reason: "link-refused",
    });
    run("unlink-window", "-t", "work:9");

    run("split-window", "-d", "-t", job.pane_id, "sleep", "60");
    run("move-pane", "-d", "-s", job.pane_id, "-t", "%0");
    await expect(review.linkWindow(job)).rejects.toMatchObject({
      reason: "link-refused",
    });
    expect(reviewLinks()).toBe(original);
  });
});

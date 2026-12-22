import { expect, expectTypeOf, it } from "vitest";
import { TmuxClient } from "../../src/client.js";
import { TransportClosedError } from "../../src/errors.js";
import { subscribe, type Notifications } from "../../src/native-events.js";
import { bytesToLatin1 } from "../../src/protocol/byte-codec.js";
import { attachLineSink } from "../../src/line-sink.js";
import { paneScope } from "../../src/pane-output.js";
import { STARTUP_GREETING } from "./_helpers/greeting.js";
import {
  block,
  lineNumberOf,
  replyTo,
  sentinelBlock,
} from "./_helpers/wire.js";

// [LAW:behavior-not-structure] Drive the real parser and connection. Holding
// replies at this boundary lets one read contain notifications between blocks.
function attached() {
  let receive!: (wire: string) => void;
  let disconnect!: (reason?: string) => void;
  const sent: string[] = [];
  const client = new TmuxClient({
    onData(callback) {
      receive = callback;
    },
    onClose(callback) {
      disconnect = callback;
    },
    send(command) {
      sent.push(command);
      return { ok: true };
    },
    close() {
      disconnect();
    },
  });
  receive(STARTUP_GREETING);
  const feed = (wire: string) =>
    receive(bytesToLatin1(new TextEncoder().encode(wire)));
  return { client, feed, sent, disconnect };
}

type Example = {
  [K in keyof Notifications]: [K, string, Notifications[K]];
}[keyof Notifications];
const examples: Example[] = [
  ["pause", " %3", { pane_id: "%3" }],
  ["continue", " %3", { pane_id: "%3" }],
  ["pane-mode-changed", " %3", { pane_id: "%3" }],
  ["window-add", " @7", { window_id: "@7" }],
  ["window-close", " @0", { window_id: "@0" }],
  [
    "window-renamed",
    " @7 東京 🍵",
    { window_id: "@7", window_name: "東京 🍵" },
  ],
  ["window-pane-changed", " @7 %0", { window_id: "@7", pane_id: "%0" }],
  ["unlinked-window-add", " @8", { window_id: "@8" }],
  ["unlinked-window-close", " @8", { window_id: "@8" }],
  [
    "unlinked-window-renamed",
    " @8 café",
    { window_id: "@8", window_name: "café" },
  ],
  [
    "layout-change",
    " @7 b260,80x24,0,0,3 b261,80x24,0,0,4 *Z",
    {
      window_id: "@7",
      window_layout: "b260,80x24,0,0,3",
      window_visible_layout: "b261,80x24,0,0,4",
      window_raw_flags: "*Z",
    },
  ],
  [
    "session-changed",
    " $0 révision",
    { session_id: "$0", session_name: "révision" },
  ],
  ["session-renamed", " $0 雪 2", { session_id: "$0", session_name: "雪 2" }],
  ["sessions-changed", "", {}],
  ["session-window-changed", " $0 @3", { session_id: "$0", window_id: "@3" }],
  [
    "client-session-changed",
    " /dev/tty 8 $0 revisão",
    { client_name: "/dev/tty 8", session_id: "$0", session_name: "revisão" },
  ],
  ["client-detached", " /dev/tty 8", { client_name: "/dev/tty 8" }],
  ["paste-buffer-changed", " résumé draft", { buffer_name: "résumé draft" }],
  ["paste-buffer-deleted", " résumé draft", { buffer_name: "résumé draft" }],
  [
    "subscription-changed",
    " x $123 phrase $0 @0 0 %0 reserved : α $4 @5 6 %7 : β",
    {
      name: "x $123 phrase",
      session_id: "$0",
      window_id: "@0",
      window_index: 0,
      pane_id: "%0",
      value: "α $4 @5 6 %7 : β",
    },
  ],
  [
    "subscription-changed",
    "  leading   $3 - - - : ",
    {
      name: " leading  ",
      session_id: "$3",
      window_id: null,
      window_index: null,
      pane_id: null,
      value: "",
    },
  ],
  [
    "subscription-changed",
    "  - - - - : none",
    {
      name: "",
      session_id: null,
      window_id: null,
      window_index: null,
      pane_id: null,
      value: "none",
    },
  ],
  ["message", " bon día", { message: "bon día" }],
  ["config-error", " échec", { error: "échec" }],
  ["exit", "", {}],
  ["exit", " fermé", { reason: "fermé" }],
];

it.each(examples)("delivers %s%s", (event, args, payload) => {
  const { client, feed, sent } = attached();
  const seen: unknown[] = [];
  subscribe(client, event, (value) => seen.push(value));
  feed(`%${event}${args}\n`);
  client.close();
  expect(seen).toStrictEqual([payload]);
  expect(sent).toEqual([]);
});

it("keeps bytes, interruption and rename notifications separate from command text", async () => {
  const { client, feed, sent } = attached();
  const seen: unknown[] = [];
  subscribe(client, "output", (value) => {
    expectTypeOf(value.pane_id).toEqualTypeOf<`%${number}`>();
    seen.push(value);
  });
  subscribe(client, "extended-output", (value) => {
    seen.push({ ...value, event: "extended-output" });
  });
  subscribe(client, "window-renamed", (value) => {
    expectTypeOf(value.window_id).toEqualTypeOf<`@${number}`>();
    seen.push(value);
  });
  subscribe(client, "gap", (value) => seen.push(value));
  const pending = client.execute(
    "display-message -p first ; display-message -p second",
  );
  feed(
    block(1, "end", ["%output %2 text"]) +
      "%output %2 \\000\\377\\342\n%pause %2\n%window-renamed @2 雪\n%continue %2\n" +
      "%extended-output %2 42 : \\202\\254\\012\n" +
      block(2, "end", ["second"]) +
      sentinelBlock(3, lineNumberOf(sent[0])),
  );
  expect((await pending).output).toEqual(["%output %2 text", "second"]);
  expect(seen).toStrictEqual([
    { pane_id: "%2", data: Uint8Array.of(0, 255, 226) },
    { pane_id: "%2" },
    { window_id: "@2", window_name: "雪" },
    {
      event: "extended-output",
      pane_id: "%2",
      age: 42,
      data: Uint8Array.of(130, 172, 10),
    },
  ]);
});

it("interrupts native and complete-line readers once per switch, even back to the same pane", () => {
  const { client, feed } = attached();
  const seen: unknown[] = [];
  const native: unknown[] = [];
  subscribe(client, "gap", (gap) => native.push(gap));
  attachLineSink(client, ({ line }) => seen.push(line), {
    scope: paneScope(5),
    completeOnly: true,
    onGap: (id) => seen.push(id),
  });
  feed(
    "%output %5 sync\\012DE\n%session-changed $1 other\n%session-changed $0 work\n%output %5 PLOY\\012done\\012\n",
  );
  expect(seen).toEqual([5, 5, "done"]);
  expect(native).toEqual([{}, {}]);
});

it("keeps split UTF-8 across a session list update but discards it on switch", () => {
  const { client, feed } = attached();
  const lines: string[] = [];
  attachLineSink(client, ({ line }) => lines.push(line));
  feed(
    "%output %5 price\\342\n%sessions-changed\n%output %5 \\202\\254\\012old\\342\n",
  );
  feed("%session-changed $1 other\n%output %5 new\\012\n");
  expect(lines).toEqual(["price€", "new"]);
});

it("breaks a stream across session changes and output disabled in a simple command list", async () => {
  const { client, feed, sent } = attached();
  const gaps: unknown[] = [];
  const stop = subscribe(client, "gap", (gap) => gaps.push(gap));
  feed("%session-changed $1 next\n");
  const result = client.execute(
    "display-message -p 'literal ; text' ; refresh-client -f no-output",
  );
  feed(
    block(1, "end", ["literal ; text"]) +
      block(2, "end", []) +
      sentinelBlock(3, lineNumberOf(sent[0])),
  );
  await result;
  const second = client.execute("select-pane -t %0 ; refresh-client -A%0:off");
  feed(
    block(4, "end", []) +
      block(5, "end", []) +
      sentinelBlock(6, lineNumberOf(sent[1])),
  );
  await second;
  stop();
  feed("%session-changed $0 work\n");
  expect(gaps).toEqual([{}, {}, { pane_id: "%0" }]);
});

it("signals a client-wide gap only when tmux accepts no-output", async () => {
  const { client, feed, sent } = attached();
  const seen: unknown[] = [];
  const stop = subscribe(client, "gap", (gap) => seen.push(gap));
  const command = "refresh-client -f no-output";
  const refused = client.execute(command);
  feed(replyTo(sent[0], ["refused"], "error"));
  await expect(refused).rejects.toThrow("refused");
  expect(seen).toEqual([]);
  const accepted = client.execute(command);
  feed(replyTo(sent[1]));
  await accepted;
  stop();
  feed("%pause %5\n");
  expect(seen).toStrictEqual([{}]);
});

it("disposes each registration of a listener independently", () => {
  const { client, feed } = attached();
  const names: string[] = [];
  const outputs: number[] = [];
  const rename = ({ session_name }: Notifications["session-renamed"]) =>
    names.push(session_name);
  const write = ({ data }: Notifications["output"]) => {
    outputs.push(data[0]);
    data.fill(0);
  };
  const stopRename = subscribe(client, "session-renamed", rename);
  const stopSecondRename = subscribe(client, "session-renamed", rename);
  const stopOutput = subscribe(client, "output", write);
  const stopSecondOutput = subscribe(client, "output", write);
  feed("%session-renamed $0 one\n%output %1 A\n");
  stopRename();
  stopOutput();
  stopRename();
  stopOutput();
  feed("%session-renamed $0 two\n%output %1 B\n");
  stopSecondRename();
  stopSecondOutput();
  feed("%session-renamed $0 three\n%output %1 C\n");
  expect(names).toEqual(["one", "one", "two"]);
  expect(outputs).toEqual([65, 65, 66]);
});

it("reports a transport failure once and settles an outstanding command", async () => {
  const { client, disconnect } = attached();
  const exits: Notifications["exit"][] = [];
  subscribe(client, "exit", (value) => exits.push(value));
  const pending = client.execute("list-sessions");
  disconnect("lost café");
  client.close();
  await expect(pending).rejects.toBeInstanceOf(TransportClosedError);
  expect(exits).toStrictEqual([{ reason: "lost café" }]);
});

it.each([
  ["output", "%output %0 A\n"],
  ["window-renamed", "%window-renamed @2 snow\n"],
] as const)(
  "starts new %s registrations at the next notification",
  (event, line) => {
    const { client, feed } = attached();
    const seen: string[] = [];
    const stop = subscribe(client, event, () => {
      seen.push("first");
      stop();
      cancelPeer();
      subscribe(client, event, () => seen.push("new"));
    });
    const cancelPeer = subscribe(client, event, () => seen.push("cancelled"));
    subscribe(client, event, () => seen.push("retained"));
    feed(line + line);
    expect(seen).toEqual(["first", "retained", "retained", "new"]);
  },
);

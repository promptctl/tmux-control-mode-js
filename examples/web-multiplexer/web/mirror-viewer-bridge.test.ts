// examples/web-multiplexer/web/mirror-viewer-bridge.test.ts
//
// The mirror viewer and its collaborative sibling over a socket the test
// feeds: a control frame outside the vocabulary is shown as the connection's
// error, naming what was wrong with it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollabBridge } from "./collab-bridge.ts";
import { MirrorViewerBridge } from "./mirror-viewer-bridge.ts";

/** The browser WebSocket, as far as the viewers use it. */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static opened: FakeSocket[] = [];
  binaryType = "blob";
  readyState = FakeSocket.CONNECTING;

  constructor(readonly url: string) {
    super();
    FakeSocket.opened.push(this);
  }

  close(): void {}

  /** The server sends a text frame. */
  receive(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

beforeEach(() => {
  FakeSocket.opened = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ["MirrorViewerBridge", () => new MirrorViewerBridge("ws://bridge", 3)],
  ["CollabBridge", () => new CollabBridge("ws://bridge", 3)],
])("%s control frames", (_name, open) => {
  it("goes live on a size frame", () => {
    const bridge = open();
    bridge.connect();

    FakeSocket.opened[0].receive('{"kind":"size","cols":80,"rows":24}');

    expect(bridge).toMatchObject({ status: "live", cols: 80, rows: 24 });
  });

  it("shows a frame outside the vocabulary as its error", () => {
    const bridge = open();
    bridge.connect();

    FakeSocket.opened[0].receive('{"kind":"size","cols":80}');

    expect(bridge.status).toBe("error");
    expect(bridge.errorMessage).toBe(
      'malformed control frame from bridge (a size frame needs whole-number cols and rows): {"kind":"size","cols":80}',
    );
  });
});

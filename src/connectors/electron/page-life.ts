// src/connectors/electron/page-life.ts
// The life of a page in Electron main: whether a message came from the page
// its WebContents shows now, and when that page ends.
//
// [LAW:single-enforcer] The one definition of a page's life in main. The
//   bridge's proxies live and die by it (./sender-registry.ts), and a host
//   whose own IPC opens something for a page follows the same page with it.

import {
  PAGE_END_EVENTS,
  type IpcMainEventLike,
  type WebContentsLike,
  type WebFrameLike,
} from "./types.js";

/**
 * Whether `frame` hosts the page `wc` shows now.
 *
 * A destroyed WebContents and a crashed renderer show no page, though their
 * `mainFrame` may still name the last host (before Electron 34, reading a
 * crashed one throws), so both are ruled out before `mainFrame` is read.
 * `isCrashed` turns false once a reload commits a new document.
 */
function showsFrame(wc: WebContentsLike, frame: WebFrameLike): boolean {
  return (
    !wc.isDestroyed() &&
    !wc.isCrashed() &&
    wc.mainFrame.processId === frame.processId &&
    wc.mainFrame.routingId === frame.routingId
  );
}

/**
 * A page its WebContents showed when a message from it was delivered.
 * [LAW:parse-dont-validate] Only `livePage` makes one: its private field
 * makes the type nominal, so no other value passes for it.
 */
export class LivePage {
  constructor(
    /** The WebContents showing the page. */
    readonly sender: WebContentsLike,
    private readonly frame: WebFrameLike,
  ) {}

  /**
   * Hear the page end: its WebContents is destroyed, its main frame commits
   * a new document, its renderer dies, or a failed load commits an error
   * page. `onEnd` runs once, when it does, and never during this call: a
   * page that ended before the watch began is told on a microtask.
   * Returns a function that stops listening, after which `onEnd` never runs.
   *
   * [LAW:no-ambient-temporal-coupling] Watch the page while handling the
   *   message that named it. Electron names a page only by its frame host,
   *   and a reload can reuse the host: a page that ended that way before the
   *   watch began is not told apart from the page after it.
   */
  watchEnd(onEnd: () => void): () => void {
    const wc = this.sender;
    let listening = true;
    // A listener removed while its event is emitted still runs (Node emits
    // over a copy of the list), so `listening` is what silences one.
    const end = (): void => {
      if (!listening) return;
      stop();
      onEnd();
    };
    // A failed main-frame load that commits an error page moves the main
    // frame to another host (Chromium isolates main-frame error pages); a
    // subframe's failure leaves the page shown. Comparing hosts asks the
    // question directly instead of reading `did-fail-load`'s arguments.
    const onLoadFailed = (): void => {
      if (!showsFrame(wc, this.frame)) end();
    };
    // Every listener comes off when the page ends or the caller stops, so
    // none fires later against the next page.
    function stop(): void {
      listening = false;
      for (const e of PAGE_END_EVENTS) wc.removeListener(e, end);
      wc.removeListener("did-fail-load", onLoadFailed);
    }
    for (const e of PAGE_END_EVENTS) wc.once(e, end);
    wc.on("did-fail-load", onLoadFailed);
    // [LAW:no-silent-failure] The listeners hear every end from now on. A
    //   page that ended before now emitted its end unheard, so it is told
    //   after this call returns.
    if (!showsFrame(wc, this.frame)) queueMicrotask(end);
    return stop;
  }
}

/**
 * The page that sent `event`, or undefined when that page is not the one its
 * WebContents shows now.
 *
 * A page that has ended can still have messages in flight: an invoke the old
 * page queued may land after `did-navigate` ended it. When the navigation
 * reused the frame host, Chromium delivers the old document's IPC before the
 * commit that fires `did-navigate`, so it reached the old page; when it
 * swapped hosts, the old host's ids no longer match `mainFrame`. The new
 * document's first IPC arrives after `did-navigate`. (`WebFrameMain` object
 * identity is no test: before Electron 34 one object follows the frame across
 * host swaps.) Messages from subframes are refused too — `wc.send` reaches
 * only the main frame's document.
 */
export function livePage(event: IpcMainEventLike): LivePage | undefined {
  const frame = { processId: event.processId, routingId: event.frameId };
  return showsFrame(event.sender, frame)
    ? new LivePage(event.sender, frame)
    : undefined;
}

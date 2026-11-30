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

/** The frame host that sent `event`. */
function senderFrame(event: IpcMainEventLike): WebFrameLike {
  return { processId: event.processId, routingId: event.frameId };
}

/**
 * Whether `event` was sent by the page its WebContents shows now.
 *
 * A page that has ended can still have messages in flight: an invoke the old
 * page queued may land after `did-navigate` ended it. When the navigation
 * reused the frame host, Chromium delivers the old document's IPC before the
 * commit that fires `did-navigate`, so it reached the old page; when it
 * swapped hosts, the old host's ids no longer match `mainFrame`. The new
 * document's first IPC arrives after `did-navigate`. (`WebFrameMain` object
 * identity is no test: before Electron 34 one object follows the frame across
 * host swaps.) Messages from subframes fail too — `wc.send` reaches only the
 * main frame's document.
 */
export function sentByLivePage(event: IpcMainEventLike): boolean {
  return showsFrame(event.sender, senderFrame(event));
}

/**
 * Follow the page that sent `event` until it ends: its WebContents is
 * destroyed, its main frame commits a new document, its renderer dies, or a
 * failed load commits an error page. `onEnd` runs once, when it does; if the
 * page has ended already, before this returns. Returns a function that stops
 * following the page, after which `onEnd` never runs.
 */
export function watchPageEnd(
  event: IpcMainEventLike,
  onEnd: () => void,
): () => void {
  const wc = event.sender;
  const frame = senderFrame(event);
  let following = true;
  const end = (): void => {
    if (!following) return;
    stop();
    onEnd();
  };
  // A failed main-frame load that commits an error page moves the main frame
  // to another host (Chromium isolates main-frame error pages); a subframe's
  // failure leaves the page shown. Comparing hosts asks the question directly
  // instead of reading `did-fail-load`'s arguments.
  const onLoadFailed = (): void => {
    if (!showsFrame(wc, frame)) end();
  };
  // [LAW:no-ambient-temporal-coupling] Every listener comes off when the page
  //   ends or the caller stops, so none fires later against the next page.
  function stop(): void {
    following = false;
    for (const e of PAGE_END_EVENTS) wc.removeListener(e, end);
    wc.removeListener("did-fail-load", onLoadFailed);
  }
  if (!showsFrame(wc, frame)) {
    following = false;
    onEnd();
    return stop;
  }
  for (const e of PAGE_END_EVENTS) wc.once(e, end);
  wc.on("did-fail-load", onLoadFailed);
  return stop;
}

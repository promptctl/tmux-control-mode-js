// examples/web-multiplexer/web/page-root.ts
// The page's long-lived stores, built once per page load beside its bridge.
//
// [LAW:single-enforcer] DemoStore wires its handlers onto the bridge when it
//   is built, so the entry point builds it at module scope, never in a render:
//   React may run a render, or recompute a memo, more than once.

import type { TmuxBridge } from "./bridge.ts";
import { DemoStore } from "./store.ts";
import { UiStore } from "./ui-store.ts";

export interface PageRoot {
  readonly uiStore: UiStore;
  readonly demoStore: DemoStore;
}

export function pageRoot(bridge: TmuxBridge): PageRoot {
  const uiStore = new UiStore();
  // The library's keymap emits `choose-session` for C-b s; the demo pops the
  // sidebar open rather than run tmux's `choose-tree`, which renders inside a
  // pane and doesn't translate to the browser.
  const demoStore = new DemoStore(bridge, {
    onChooseSession: () => uiStore.expandNavbar(),
  });
  return { uiStore, demoStore };
}

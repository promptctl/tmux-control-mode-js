// examples/web-multiplexer/web/page-root.ts
// The page's stores, built once per page load beside its bridge.
//
// [LAW:single-enforcer] Every page store is built here and nowhere else. A
//   store that wires handlers onto the bridge when it is built must be built
//   once, never in a render: React may run a render, or recompute a memo, more
//   than once. The stores live as long as the page; App reads them, and drives
//   only the connection and each mode's start/stop.

import type { TmuxBridge } from "./bridge.ts";
import { BisectStore } from "./bisect-store.ts";
import { BroadcastStore } from "./broadcast-store.ts";
import { ByteAttributionStore } from "./byte-attribution-store.ts";
import { CollabStore } from "./collab-store.ts";
import { ConformanceStore } from "./conformance-store.ts";
import { ConsoleStore } from "./console-store.ts";
import { CopilotStore } from "./copilot-store.ts";
import type { DemoIpc } from "./demo-ipc.ts";
import { DataSnifferStore } from "./data-sniff-store.ts";
import { EscapePlaygroundStore } from "./escape-playground-store.ts";
import { HeatmapStore } from "./heatmap-store.ts";
import { HostConnectionStore } from "./host-connection-store.ts";
import { HyperlinkStore } from "./hyperlink-store.ts";
import { ImageExtractorStore } from "./image-extractor-store.ts";
import { InspectorStore } from "./inspector-store.ts";
import type { LlmClient } from "./llm-client.ts";
import { MirrorStore } from "./mirror-store.ts";
import { MomentDiffStore } from "./moment-diff-store.ts";
import { PromptStore } from "./prompt-store.ts";
import { ReaderStore } from "./reader-store.ts";
import { RegexMatcherStore } from "./regex-matcher-store.ts";
import { ScrollbackTimeMachineStore } from "./scrollback-store.ts";
import { SearchStore } from "./search-store.ts";
import { SessionRecorderStore } from "./session-recorder-store.ts";
import { DemoStore } from "./store.ts";
import { SyncScrollStore } from "./sync-store.ts";
import { TutorialStore } from "./tutorial-store.ts";
import { UiStore } from "./ui-store.ts";
import { WebGLStressStore } from "./webgl-stress-store.ts";

/**
 * Who owns the page's tmux connection: the page, over its own socket, which
 * it redials; or Electron main, which tells the page where it stands and
 * switches sockets when the page asks.
 */
export type ConnectionOwner<Main> =
  | { readonly kind: "page" }
  | { readonly kind: "main"; readonly main: Main };

export interface PageRoot {
  readonly uiStore: UiStore;
  readonly demoStore: DemoStore;
  readonly owner: ConnectionOwner<HostConnectionStore>;
  readonly inspectorStore: InspectorStore;
  readonly heatmapStore: HeatmapStore;
  readonly searchStore: SearchStore;
  readonly regexStore: RegexMatcherStore;
  readonly imageStore: ImageExtractorStore;
  readonly playgroundStore: EscapePlaygroundStore;
  readonly recorderStore: SessionRecorderStore;
  readonly attributionStore: ByteAttributionStore;
  readonly timeMachineStore: ScrollbackTimeMachineStore;
  readonly momentDiffStore: MomentDiffStore;
  readonly bisectStore: BisectStore;
  readonly broadcastStore: BroadcastStore;
  readonly syncStore: SyncScrollStore;
  readonly mirrorStore: MirrorStore;
  readonly collabStore: CollabStore;
  readonly snifferStore: DataSnifferStore;
  readonly hyperlinkStore: HyperlinkStore;
  readonly promptStore: PromptStore;
  readonly copilotStore: CopilotStore;
  readonly readerStore: ReaderStore;
  readonly webglStore: WebGLStressStore;
  readonly consoleStore: ConsoleStore;
  readonly tutorialStore: TutorialStore;
  readonly conformanceStore: ConformanceStore;
}

/**
 * The page's stores over `bridge`. `llm` is where the co-pilot's chat
 * completions go: the bridge, or Electron main. `owner` is who owns the
 * connection, and for Electron main, its demo IPC.
 */
export function pageRoot(
  bridge: TmuxBridge,
  llm: LlmClient,
  owner: ConnectionOwner<DemoIpc>,
): PageRoot {
  const uiStore = new UiStore();
  // The library's keymap emits `choose-session` for C-b s; the demo pops the
  // sidebar open rather than run tmux's `choose-tree`, which renders inside a
  // pane and doesn't translate to the browser.
  const demoStore = new DemoStore(bridge, {
    onChooseSession: () => uiStore.expandNavbar(),
  });
  const { client, paneStreamClient } = demoStore;
  // [LAW:one-source-of-truth] Every store below that takes `client` drives the
  //   page's one bridge; the firehose stores source the dedicated firehose
  //   channel, never the attached %output the terminals render.
  return {
    uiStore,
    demoStore,
    owner:
      owner.kind === "page"
        ? owner
        : {
            kind: "main",
            main: new HostConnectionStore(owner.main, (message) =>
              demoStore.reportError(message),
            ),
          },
    // The sole event ring in the app: DebugPanel reads events from it too,
    // and event-type visibility stays with uiStore.
    inspectorStore: new InspectorStore(client, uiStore),
    heatmapStore: new HeatmapStore(paneStreamClient),
    searchStore: new SearchStore(paneStreamClient),
    regexStore: new RegexMatcherStore(client),
    // tmux strips graphics sequences from the attached %output, so the
    // firehose is the only place images survive.
    imageStore: new ImageExtractorStore(client),
    // Spawns one scratch pane while its mode is active and writes to it.
    playgroundStore: new EscapePlaygroundStore(client, paneStreamClient),
    recorderStore: new SessionRecorderStore(client),
    attributionStore: new ByteAttributionStore(client),
    timeMachineStore: new ScrollbackTimeMachineStore(client),
    momentDiffStore: new MomentDiffStore(client),
    bisectStore: new BisectStore(client),
    // Reads the live pane model off demoStore, and writes through the same
    // `sendKeys` the rest of the page does.
    broadcastStore: new BroadcastStore(client, demoStore),
    syncStore: new SyncScrollStore(client),
    // [LAW:decomposition] Mirror and collab hold only the operator's pane
    //   selection; the connection is the view's own, on its own endpoint.
    mirrorStore: new MirrorStore(),
    collabStore: new CollabStore(),
    snifferStore: new DataSnifferStore(client),
    hyperlinkStore: new HyperlinkStore(client),
    promptStore: new PromptStore(client),
    // [LAW:composability] The co-pilot composes its own PromptStore over the
    //   bridge and adds the LLM round-trip through `llm`.
    copilotStore: new CopilotStore(client, llm),
    readerStore: new ReaderStore(client),
    webglStore: new WebGLStressStore(demoStore),
    consoleStore: new ConsoleStore(paneStreamClient, uiStore),
    // [LAW:decomposition] The tutorial and the conformance catalogue run
    //   in-browser over the library's mock server: no bridge, no tmux.
    tutorialStore: new TutorialStore(),
    conformanceStore: new ConformanceStore(),
  };
}

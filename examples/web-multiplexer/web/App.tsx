// examples/web-multiplexer/web/App.tsx
// Top-level component: the shell and the active mode's view, over the page's
// stores (./page-root.ts). Each mode's start/stop is an effect here, keyed on
// the mode.

import { useEffect } from "react";
import { observer } from "mobx-react-lite";
import {
  AppShell,
  Group,
  Title,
  Badge,
  Text,
  Stack,
  Tabs,
  ActionIcon,
  Tooltip,
  Modal,
  Button,
} from "@mantine/core";
import type { PageRoot } from "./page-root.ts";
import { APP_MODES, parseAppMode } from "./app-mode.ts";
import { SessionList } from "./components/SessionList.tsx";
import { SocketBadge } from "./components/SocketBadge.tsx";
import { WindowTabs } from "./components/WindowTabs.tsx";
import { PaneView } from "./components/PaneView.tsx";
import { DebugPanel } from "./components/DebugPanel.tsx";
import { ErrorPanel } from "./components/ErrorPanel.tsx";
import { NavbarResizer } from "./components/NavbarResizer.tsx";
import { InspectorView } from "./components/InspectorView.tsx";
import { HeatmapView } from "./components/HeatmapView.tsx";
import { SearchView } from "./components/SearchView.tsx";
import { RegexMatcherView } from "./components/RegexMatcherView.tsx";
import { ImageExtractorView } from "./components/ImageExtractorView.tsx";
import { EscapePlaygroundView } from "./components/EscapePlaygroundView.tsx";
import { SessionRecorderView } from "./components/SessionRecorderView.tsx";
import { ByteAttributionView } from "./components/ByteAttributionView.tsx";
import { ScrollbackTimeMachineView } from "./components/ScrollbackTimeMachineView.tsx";
import { MomentDiffView } from "./components/MomentDiffView.tsx";
import { BisectView } from "./components/BisectView.tsx";
import { BroadcastView } from "./components/BroadcastView.tsx";
import { SyncScrollView } from "./components/SyncScrollView.tsx";
import { MirrorView } from "./components/MirrorView.tsx";
import { CollabView } from "./components/CollabView.tsx";
import { DataSnifferView } from "./components/DataSnifferView.tsx";
import { HyperlinkSidebarView } from "./components/HyperlinkSidebarView.tsx";
import { CommandPaletteView } from "./components/CommandPaletteView.tsx";
import { CopilotView } from "./components/CopilotView.tsx";
import { ReaderView } from "./components/ReaderView.tsx";
import { WebGLStressView } from "./components/WebGLStressView.tsx";
import { TutorialView } from "./components/TutorialView.tsx";
import { ConformanceView } from "./components/ConformanceView.tsx";
import { ConsoleView } from "./components/ConsoleView.tsx";
import { SegmentedControl } from "@mantine/core";

export interface AppProps {
  /** The page's stores over its bridge, built once by the entry point (./page-root.ts). */
  readonly root: PageRoot;
}

export const App = observer(function App({ root }: AppProps) {
  const {
    uiStore,
    demoStore,
    inspectorStore,
    heatmapStore,
    searchStore,
    regexStore,
    imageStore,
    playgroundStore,
    recorderStore,
    attributionStore,
    timeMachineStore,
    momentDiffStore,
    bisectStore,
    broadcastStore,
    syncStore,
    mirrorStore,
    collabStore,
    snifferStore,
    hyperlinkStore,
    promptStore,
    copilotStore,
    readerStore,
    webglStore,
    consoleStore,
    tutorialStore,
    conformanceStore,
    owner,
  } = root;

  // The stores live as long as the page; App holds only the connection, which
  // tolerates connect/disconnect any number of times.
  useEffect(() => {
    demoStore.connect();
    return () => demoStore.disconnect();
  }, [demoStore]);

  // Lazily seed the full-scrollback index the first time search mode opens —
  // capturing every pane's history on app load would be wasteful when the
  // user may never search. The live `%output` tail keeps the index warm
  // regardless; this one-shot adds the pre-connection history.
  useEffect(() => {
    if (uiStore.appMode === "search") void searchStore.ensureBackfilled();
  }, [uiStore.appMode, searchStore]);

  // Open the cross-terminal firehose only while regex mode is active — taps on
  // every pane cost server-side resources, so idle modes pay nothing. Leaving
  // the mode (or unmounting) closes the taps. [LAW:no-ambient-temporal-coupling]
  // the lifecycle has one owner: this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "regex") {
      regexStore.start();
      return () => regexStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, regexStore]);

  // Same firehose-only lifecycle for the inline image extractor: taps open while
  // image mode is active and close on leave. [LAW:no-ambient-temporal-coupling]
  // one owner per effect, both keyed on appMode.
  // Same firehose-only lifecycle for the structured data sniffer: taps open
  // while sniffer mode is active and close on leave. [LAW:no-ambient-temporal-
  // coupling] one owner: this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "sniffer") {
      snifferStore.start();
      return () => snifferStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, snifferStore]);

  // Same firehose-only lifecycle for the OSC 8 hyperlink aggregator: taps open
  // while hyperlink mode is active and close on leave. [LAW:no-ambient-temporal-
  // coupling] one owner: this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "hyperlinks") {
      hyperlinkStore.start();
      return () => hyperlinkStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, hyperlinkStore]);

  // Same firehose-only lifecycle for the OSC 133 command palette: taps open
  // while command mode is active and close on leave. [LAW:no-ambient-temporal-
  // coupling] one owner: this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "commands") {
      promptStore.start();
      return () => promptStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, promptStore]);

  // Same firehose-only lifecycle for the AI co-pilot: it composes a PromptStore,
  // so entering the mode opens the command-history taps and leaving closes them.
  // [LAW:no-ambient-temporal-coupling] one owner: this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "copilot") {
      copilotStore.start();
      return () => copilotStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, copilotStore]);

  // Same firehose-only lifecycle for the Terminal Reader: taps open while reader
  // mode is active and close on leave. The store accumulates each pane's stripped
  // output for reflowed reading. [LAW:no-ambient-temporal-coupling] one owner:
  // this effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "reader") {
      readerStore.start();
      return () => readerStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, readerStore]);

  // [LAW:no-ambient-temporal-coupling] one owner for the WebGL demo's live
  // PaneStream lifecycle: this effect, keyed on appMode. start() begins
  // reconciling live taps; stop() tears every PaneStream down on leave.
  useEffect(() => {
    if (uiStore.appMode === "webgl") {
      webglStore.start();
      return () => webglStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, webglStore]);

  useEffect(() => {
    if (uiStore.appMode === "image") {
      imageStore.start();
      return () => imageStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, imageStore]);

  // Same firehose-only lifecycle for the session recorder: taps open while
  // record mode is active and close on leave. The recorder captures the firehose
  // (raw pty bytes of every pane) with timing; nothing is recorded until the
  // user hits Record. [LAW:no-ambient-temporal-coupling] one owner, keyed on
  // appMode — leaving the mode freezes any in-progress recording and closes taps.
  useEffect(() => {
    if (uiStore.appMode === "record") {
      recorderStore.start();
      return () => recorderStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, recorderStore]);

  // Same firehose-only lifecycle for byte attribution: taps open while the mode
  // is active and close on leave. The store reconstructs the selected pane's
  // grid from the captured bytes so each cell can be traced to its source byte.
  // [LAW:no-ambient-temporal-coupling] one owner, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "attribution") {
      attributionStore.start();
      return () => attributionStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, attributionStore]);

  // Same firehose-only lifecycle for the scrollback time machine: taps open
  // while the mode is active and close on leave. The store also takes a one-shot
  // capture-pane seed of every pane at record-start.
  // [LAW:no-ambient-temporal-coupling] one owner, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "timemachine") {
      timeMachineStore.start();
      return () => timeMachineStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, timeMachineStore]);

  // Same firehose-only lifecycle for the moment diff: taps open while the mode
  // is active and close on leave. Like the time machine it also seeds every pane
  // at record-start. [LAW:no-ambient-temporal-coupling] one owner, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "momentdiff") {
      momentDiffStore.start();
      return () => momentDiffStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, momentDiffStore]);

  // Same firehose-only lifecycle for the bisect demo: taps open while the mode
  // is active and close on leave. Like the moment diff it seeds every pane at
  // record-start. [LAW:no-ambient-temporal-coupling] one owner, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "bisect") {
      bisectStore.start();
      return () => bisectStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, bisectStore]);

  // Same firehose-only lifecycle for synchronized scrollback: taps open while the
  // mode is active and close on leave. Like the time machine it seeds every pane
  // at record-start. [LAW:no-ambient-temporal-coupling] one owner, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "syncscroll") {
      syncStore.start();
      return () => syncStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, syncStore]);

  // The playground owns a scratch tmux pane only while its mode is active:
  // entering spawns the byte-mirror pane, leaving (or unmounting) kills it so
  // no scratch window litters the user's session. [LAW:no-ambient-temporal-
  // coupling] one owner per effect, keyed on appMode.
  useEffect(() => {
    if (uiStore.appMode === "playground") {
      playgroundStore.start();
      return () => playgroundStore.stop();
    }
    return undefined;
  }, [uiStore.appMode, playgroundStore]);

  // Document-level keymap routing.
  //
  // Why this lives at window scope (and not on xterm's attachCustomKey-
  // EventHandler): tmux-style shortcuts should keep working even when the
  // focus drifts off the terminal — e.g. after C-b n unmounts the old
  // xterm and the new one hasn't grabbed focus yet, or when the user
  // clicked a UI control. Attaching per-xterm would make the keymap deaf
  // in exactly those moments.
  //
  // Capture phase (useCapture: true) runs this listener BEFORE xterm's
  // own keydown handler on its textarea, so consumed chords can be
  // preventDefault'd before xterm translates them into pane bytes.
  //
  // Text-input exclusion: when the user is typing into a real form
  // input (filter boxes, inspector search) we must NOT interpret those
  // keystrokes as tmux commands. The xterm helper textarea is an
  // exception — that's where the keymap SHOULD fire.
  useEffect(() => {
    function isRegularTextInput(el: Element | null): boolean {
      if (el === null) return false;
      // xterm's invisible textarea is how xterm captures input. Treat it
      // as "not a text input" so the keymap handles C-b there.
      if (el.classList.contains("xterm-helper-textarea")) return false;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return true;
      if ((el as HTMLElement).isContentEditable) return true;
      return false;
    }
    function onKeyDown(ev: KeyboardEvent): void {
      if (isRegularTextInput(document.activeElement)) return;
      // When a confirm/action modal is open, let it handle keys itself.
      // Otherwise our capture-phase listener would swallow Enter/Escape
      // before the Modal's button could react.
      if (demoStore.pendingConfirm !== null) return;
      const consumed = demoStore.handleKeyEvent({
        key: ev.key,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
        meta: ev.metaKey,
      });
      if (consumed) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [demoStore]);

  const {
    activeSessionId,
    currentSession,
    currentWindow,
    connectionState,
    sessions,
    errors,
  } = demoStore;

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{
        width: uiStore.navbarWidth,
        breakpoint: 0,
        collapsed: {
          desktop: uiStore.navbarCollapsed,
          mobile: uiStore.navbarCollapsed,
        },
      }}
      aside={{
        width: 420,
        breakpoint: 0,
        collapsed: {
          desktop: uiStore.asideCollapsed,
          mobile: uiStore.asideCollapsed,
        },
      }}
      padding="md"
    >
      <AppShell.Header p="sm">
        <Group justify="space-between" h="100%" wrap="nowrap">
          <Group
            gap="sm"
            wrap="nowrap"
            style={{ minWidth: 0, overflow: "hidden" }}
          >
            <Tooltip
              label={
                uiStore.navbarCollapsed
                  ? "Show session sidebar"
                  : "Hide session sidebar"
              }
            >
              <ActionIcon
                variant="subtle"
                onClick={() => uiStore.toggleNavbar()}
                aria-label="toggle session sidebar"
              >
                {uiStore.navbarCollapsed ? "▶" : "◀"}
              </ActionIcon>
            </Tooltip>
            <Title order={4}>tmux-control-mode-js</Title>
            <Text c="dimmed" size="sm" truncate="end">
              Web Multiplexer Demo
            </Text>
            <SegmentedControl
              size="xs"
              value={uiStore.appMode}
              onChange={(v) => {
                // [LAW:no-silent-failure] The control can only report a value
                // from APP_MODES, so an unknown one is a bug — never a mode.
                const mode = parseAppMode(v);
                if (mode === null) throw new Error(`unknown app mode: ${v}`);
                uiStore.setAppMode(mode);
              }}
              data={[...APP_MODES]}
            />
          </Group>
          <Group gap="xs" wrap="nowrap">
            {/* Prefix-active indicator. Only rendered when the keymap
                engine is in prefix mode; occupies no space otherwise so
                the header layout doesn't jitter. */}
            {demoStore.prefixActive && (
              <Badge color="yellow" variant="filled">
                prefix: C-b
              </Badge>
            )}
            <Text size="xs" c="dimmed">
              {sessions.length} sessions
            </Text>
            {/* Connection-status badge. On the Electron target this is
                also the entry point to the socket picker (click → menu of
                live tmux sockets). On the web target it falls back to a
                plain reconnect button. See components/SocketBadge.tsx. */}
            <SocketBadge demoStore={demoStore} owner={owner} />
            <Tooltip
              label={
                uiStore.asideCollapsed ? "Show debug panel" : "Hide debug panel"
              }
            >
              <ActionIcon
                variant="subtle"
                onClick={() => uiStore.toggleAside()}
                aria-label="toggle debug panel"
              >
                {uiStore.asideCollapsed ? "◀" : "▶"}
              </ActionIcon>
            </Tooltip>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="sm">
        {/* Wrap the navbar content in a relative-positioned full-size box
            so the absolutely-positioned resizer handle anchors to it.
            DO NOT set position: relative on AppShell.Navbar itself —
            that overrides Mantine's intended fixed positioning and
            collapses the entire AppShell layout. */}
        <div style={{ position: "relative", height: "100%", width: "100%" }}>
          <SessionList store={demoStore} />
          <NavbarResizer uiStore={uiStore} />
        </div>
      </AppShell.Navbar>

      <AppShell.Main
        style={{
          display: "flex",
          flexDirection: "column",
          // 100vh because Mantine AppShell's grid cell uses `min-height`,
          // so `height: 100%` on Main never resolves. Mantine automatically
          // adds `padding-top: var(--app-shell-header-offset)` to Main, so
          // the content area (box minus padding-top) is viewport minus the
          // header — which is exactly what we want.
          height: "100vh",
        }}
      >
        {uiStore.appMode === "console" ? (
          <ConsoleView store={consoleStore} demoStore={demoStore} />
        ) : uiStore.appMode === "inspector" ? (
          <InspectorView
            store={inspectorStore}
            demoStore={demoStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "heatmap" ? (
          <HeatmapView
            demoStore={demoStore}
            heatmapStore={heatmapStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "search" ? (
          <SearchView
            demoStore={demoStore}
            searchStore={searchStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "regex" ? (
          <RegexMatcherView
            demoStore={demoStore}
            regexStore={regexStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "image" ? (
          <ImageExtractorView
            demoStore={demoStore}
            imageStore={imageStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "playground" ? (
          <EscapePlaygroundView
            demoStore={demoStore}
            store={playgroundStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "record" ? (
          <SessionRecorderView
            demoStore={demoStore}
            store={recorderStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "attribution" ? (
          <ByteAttributionView demoStore={demoStore} store={attributionStore} />
        ) : uiStore.appMode === "timemachine" ? (
          <ScrollbackTimeMachineView
            demoStore={demoStore}
            store={timeMachineStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "momentdiff" ? (
          <MomentDiffView demoStore={demoStore} store={momentDiffStore} />
        ) : uiStore.appMode === "bisect" ? (
          <BisectView
            demoStore={demoStore}
            store={bisectStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "broadcast" ? (
          <BroadcastView store={broadcastStore} />
        ) : uiStore.appMode === "syncscroll" ? (
          <SyncScrollView
            demoStore={demoStore}
            store={syncStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "mirror" ? (
          <MirrorView
            demoStore={demoStore}
            store={mirrorStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "collaborate" ? (
          <CollabView
            demoStore={demoStore}
            store={collabStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "sniffer" ? (
          <DataSnifferView
            demoStore={demoStore}
            store={snifferStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "hyperlinks" ? (
          <HyperlinkSidebarView
            demoStore={demoStore}
            store={hyperlinkStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "commands" ? (
          <CommandPaletteView
            demoStore={demoStore}
            store={promptStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "copilot" ? (
          <CopilotView
            demoStore={demoStore}
            store={copilotStore}
            uiStore={uiStore}
          />
        ) : uiStore.appMode === "reader" ? (
          <ReaderView demoStore={demoStore} store={readerStore} />
        ) : uiStore.appMode === "webgl" ? (
          <WebGLStressView store={webglStore} />
        ) : uiStore.appMode === "tutorial" ? (
          <TutorialView store={tutorialStore} uiStore={uiStore} />
        ) : uiStore.appMode === "conformance" ? (
          <ConformanceView store={conformanceStore} uiStore={uiStore} />
        ) : currentSession === null ? (
          <Text c="dimmed">
            {demoStore.ready
              ? activeSessionId === null
                ? "No sessions available."
                : `Session $${activeSessionId} · Window list unavailable`
              : `Connecting to bridge (${connectionState.status})…`}
          </Text>
        ) : (
          <Stack gap="sm" style={{ flex: 1, minHeight: 0 }}>
            <WindowTabs store={demoStore} />
            {currentWindow !== null && (
              <PaneView store={demoStore} uiStore={uiStore} />
            )}
          </Stack>
        )}
      </AppShell.Main>

      <AppShell.Aside p="sm">
        <Tabs
          value={uiStore.activeAsideTab}
          onChange={(v) => v !== null && uiStore.setActiveAsideTab(v)}
        >
          <Tabs.List>
            <Tabs.Tab value="debug">
              Debug ({inspectorStore.notifications.length})
            </Tabs.Tab>
            <Tabs.Tab
              value="errors"
              color={errors.length > 0 ? "red" : undefined}
            >
              Errors ({errors.length})
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="debug" pt="xs">
            <DebugPanel
              demoStore={demoStore}
              uiStore={uiStore}
              inspectorStore={inspectorStore}
              key="debug"
            />
          </Tabs.Panel>
          <Tabs.Panel value="errors" pt="xs">
            <ErrorPanel demoStore={demoStore} />
          </Tabs.Panel>
        </Tabs>
      </AppShell.Aside>

      {/* Confirm modal for destructive keymap actions (C-b x, C-b &).
          The demo intercepts kill-pane / kill-window in DemoStore and
          shows this prompt before dispatching — matching tmux's own
          `confirm-before` UX without forcing that policy into the
          library layer. */}
      <Modal
        opened={demoStore.pendingConfirm !== null}
        onClose={() => demoStore.cancelPendingAction()}
        title="Confirm"
        centered
        size="sm"
      >
        <Stack gap="md">
          <Text>{demoStore.pendingConfirm?.prompt ?? ""}</Text>
          <Group justify="flex-end" gap="xs">
            <Button
              variant="default"
              onClick={() => demoStore.cancelPendingAction()}
            >
              Cancel
            </Button>
            <Button
              color="red"
              onClick={() => demoStore.confirmPendingAction()}
              // Mantine's focus trap uses `data-autofocus` — React's
              // `autoFocus` prop is ignored by the trap because Modal runs
              // its own focus management after mount. Wrap the attr in a
              // truthy value so Mantine picks this as the initial target.
              data-autofocus
            >
              Kill
            </Button>
          </Group>
        </Stack>
      </Modal>
    </AppShell>
  );
});

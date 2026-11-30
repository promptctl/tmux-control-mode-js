// examples/web-multiplexer/web/components/SocketBadge.tsx
// The header status badge for the connection. Two modes:
//
//   web target:    plain reconnect button (legacy behavior — clicking
//                  re-dials the WebSocket bridge when state === "closed").
//
//   electron:      Mantine Menu trigger. Clicking opens a dropdown of
//                  live tmux sockets read from window.demoIpc; selecting
//                  one swaps the demo's TmuxClient onto that socket.
//
// Mode is detected at render time via getDemoIpc() — the WebSocket
// preload doesn't expose demoIpc, so the picker simply isn't reachable
// there.

import { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { Badge, Menu, Tooltip, Text } from "@mantine/core";

import type { ConnectionState } from "@promptctl/tmux-control-mode-js/browser";
import type { DemoStore } from "../store.ts";
import { getDemoIpc, type DemoIpc } from "../demo-ipc.ts";

interface Props {
  readonly demoStore: DemoStore;
}

export const SocketBadge = observer(function SocketBadge({ demoStore }: Props) {
  const ipc = getDemoIpc();
  // Web target — fall back to the legacy reconnect badge.
  if (ipc === null) {
    return <ReconnectBadge demoStore={demoStore} />;
  }
  return <PickerBadge demoStore={demoStore} ipc={ipc} />;
});

interface ReconnectView {
  readonly tooltip: string;
  readonly ariaLabel: string;
  readonly canReconnect: boolean;
}

/** What the badge says and offers in `state`. [LAW:one-source-of-truth] The
 *  badge's one reading of the state. */
function reconnectView(state: ConnectionState): ReconnectView {
  if (state.status !== "closed") {
    return {
      tooltip: `Bridge is ${state.status}`,
      ariaLabel: `Bridge status: ${state.status}`,
      canReconnect: false,
    };
  }
  const why =
    state.reason === "refused"
      ? `Refused: ${state.error.message}`
      : `Closed (${state.reason})`;
  return {
    tooltip: `${why}. Click to reconnect`,
    ariaLabel: "Reconnect to the tmux bridge",
    canReconnect: true,
  };
}

const ReconnectBadge = observer(function ReconnectBadge({ demoStore }: Props) {
  const state = demoStore.connectionState;
  const view = reconnectView(state);
  return (
    <Tooltip label={view.tooltip}>
      <Badge
        component="button"
        type="button"
        color={demoStore.statusColor}
        variant="light"
        disabled={!view.canReconnect}
        aria-label={view.ariaLabel}
        style={{
          cursor: view.canReconnect ? "pointer" : "default",
          userSelect: "none",
          border: "none",
        }}
        // [LAW:single-enforcer] The bridge's connect() is the gate: it does
        //   nothing while a connection is live.
        onClick={() => demoStore.connect()}
      >
        bridge: {state.status}
      </Badge>
    </Tooltip>
  );
});

const PickerBadge = observer(function PickerBadge({
  demoStore,
  ipc,
}: Props & { readonly ipc: DemoIpc }) {
  const status = demoStore.connectionState.status;
  const [opened, setOpened] = useState(false);
  const [sockets, setSockets] = useState<readonly string[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mount: fetch the current socket once so the badge label is correct
  // before the user opens the menu. Re-fetched after every swap and
  // whenever the bridge transitions to "ready" (catches main-side
  // changes the renderer didn't initiate).
  useEffect(() => {
    if (status !== "ready") return;
    let cancelled = false;
    ipc
      .currentSocket()
      .then((cur) => {
        if (!cancelled) setCurrent(cur);
      })
      // [LAW:no-silent-failure] The badge falls back to "bridge: <state>",
      //   and the error log says why.
      .catch((err: unknown) =>
        demoStore.reportError(
          `current socket: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    return () => {
      cancelled = true;
    };
  }, [status, ipc, demoStore]);

  // Refresh the LIST whenever the menu opens. Cheap (one IPC + one
  // readdir on the main side); doing it lazily keeps the badge cost
  // near zero when the user never clicks it.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    setError(null);
    ipc
      .listSockets()
      .then((list) => {
        if (!cancelled) setSockets(list);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [opened, ipc]);

  async function selectSocket(name: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      // Tear down the renderer-side proxy first so the store's MobX
      // observers see a clean disconnect → reconnect cycle. The bridge
      // re-installs subscriptions on "ready" via DemoStore, which
      // refetches sessions/windows/panes against the new socket.
      demoStore.disconnect();
      // [LAW:one-source-of-truth] clearTopology() is the single site that
      // resets the model fields after a swap — not onStateChange("closed"),
      // which fires for transient reconnects too.
      demoStore.clearTopology();
      await ipc.switchSocket(name);
      demoStore.connect();
      // Mirror the main-side change locally so the badge re-renders
      // with the new label before the bridge's "ready" state lands.
      setCurrent(name);
      setOpened(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Best-effort recovery: try to reconnect to whatever the main
      // process is currently bound to (it may already have completed
      // the swap before throwing).
      demoStore.connect();
    } finally {
      setBusy(false);
    }
  }

  // The badge itself shows the current socket name — much more
  // informative than "bridge: ready" once switching is possible.
  const badgeLabel = current === null ? `bridge: ${status}` : current;

  return (
    <Menu
      opened={opened}
      onChange={setOpened}
      shadow="md"
      width={280}
      position="bottom-end"
      closeOnItemClick={false}
    >
      <Menu.Target>
        <Tooltip label="Switch tmux socket">
          <Badge
            component="button"
            type="button"
            color={demoStore.statusColor}
            variant="light"
            aria-label={`Current socket: ${badgeLabel}. Click to switch.`}
            style={{ cursor: "pointer", userSelect: "none", border: "none" }}
          >
            {badgeLabel}
          </Badge>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Current</Menu.Label>
        <Menu.Item disabled>{current ?? "(disconnected)"}</Menu.Item>
        <Menu.Divider />
        <Menu.Label>Live sockets</Menu.Label>
        {sockets === null && !error && <Menu.Item disabled>Loading…</Menu.Item>}
        {sockets !== null && sockets.length === 0 && (
          <Menu.Item disabled>
            <Text size="xs" c="dimmed">
              No other live sockets
            </Text>
          </Menu.Item>
        )}
        {sockets?.map((name) => (
          <Menu.Item
            key={name}
            disabled={busy}
            onClick={() => void selectSocket(name)}
          >
            {name}
          </Menu.Item>
        ))}
        {error !== null && (
          <>
            <Menu.Divider />
            <Menu.Item disabled c="red">
              <Text size="xs" c="red">
                {error}
              </Text>
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
});

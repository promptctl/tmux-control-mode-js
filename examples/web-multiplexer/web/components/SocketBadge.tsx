// examples/web-multiplexer/web/components/SocketBadge.tsx
// The header status badges for the connection and the firehose. The
// connection badge has two modes:
//
//   web target:    plain reconnect button (clicking re-dials the WebSocket
//                  bridge when state === "closed").
//
//   electron:      Mantine Menu trigger. The badge shows main's tmux
//                  connection; clicking opens a dropdown of live tmux
//                  sockets read from window.demoIpc, and selecting one swaps
//                  the demo's TmuxClient onto that socket.
//
// Mode is detected at render time via getDemoIpc() — the WebSocket
// preload doesn't expose demoIpc, so the picker simply isn't reachable
// there.

import { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { Badge, Group, Menu, Tooltip, Text } from "@mantine/core";

import type { ConnectionState } from "@promptctl/tmux-control-mode-js/browser";
import type { FirehoseStatus } from "../bridge.ts";
import type { DemoStore } from "../store.ts";
import { getDemoIpc, type DemoIpc, type HostConnection } from "../demo-ipc.ts";
import { describeError } from "../../shared/describe-error.ts";

interface Props {
  readonly demoStore: DemoStore;
}

export const SocketBadge = observer(function SocketBadge({ demoStore }: Props) {
  const ipc = getDemoIpc();
  return (
    <Group gap={6} wrap="nowrap">
      {ipc === null ? (
        <ReconnectBadge demoStore={demoStore} />
      ) : (
        <PickerBadge demoStore={demoStore} ipc={ipc} />
      )}
      <FirehoseBadge demoStore={demoStore} />
    </Group>
  );
});

interface ReconnectView {
  readonly label: string;
  readonly tooltip: string;
  readonly ariaLabel: string;
  readonly canReconnect: boolean;
}

/** What the badge says and offers in `state`. [LAW:one-source-of-truth] The
 *  badge's one reading of the state. */
function reconnectView(state: ConnectionState): ReconnectView {
  switch (state.status) {
    case "connecting":
    case "ready":
      return {
        label: `bridge: ${state.status}`,
        tooltip: `Bridge is ${state.status}`,
        ariaLabel: `Bridge status: ${state.status}`,
        canReconnect: false,
      };
    case "reconnecting": {
      // [LAW:nothing-unseen] Which retry this is, and what ended the last.
      const why =
        state.lastError === undefined ? "" : `: ${state.lastError.message}`;
      return {
        label: `bridge: reconnecting (attempt ${state.attempt})`,
        tooltip: `Reconnecting, attempt ${state.attempt}${why}`,
        ariaLabel: `Bridge status: reconnecting, attempt ${state.attempt}${why}`,
        canReconnect: false,
      };
    }
    case "closed": {
      const why =
        state.reason === "refused"
          ? `Refused: ${state.error.message}`
          : `Closed (${state.reason})`;
      return {
        label: `bridge: ${state.status}`,
        tooltip: `${why}. Click to reconnect`,
        ariaLabel: "Reconnect to the tmux bridge",
        canReconnect: true,
      };
    }
  }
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
        {view.label}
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
  // Main's tmux connection as it last answered; null until it first does.
  const [host, setHost] = useState<HostConnection | null>(null);
  // Bumped after each switch, so main is asked again whatever it answered.
  const [switches, setSwitches] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Ask main where its tmux connection stands on mount, on every change of
  // the page's connection state (catching main-side changes the renderer
  // didn't initiate), and after every switch.
  useEffect(() => {
    let cancelled = false;
    ipc
      .hostConnection()
      .then((connection) => {
        if (!cancelled) setHost(connection);
      })
      // [LAW:no-silent-failure] The badge falls back to "bridge: <state>",
      //   and the error log says why.
      .catch((err: unknown) =>
        demoStore.reportError(`main's connection: ${describeError(err)}`),
      );
    return () => {
      cancelled = true;
    };
  }, [status, switches, ipc, demoStore]);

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
        setError(describeError(err));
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
      setOpened(false);
    } catch (err) {
      setError(describeError(err));
      // A failed switch leaves main disconnected, and the badge says why;
      // the page reconnects so a later switch finds it listening.
      demoStore.connect();
    } finally {
      // [LAW:one-source-of-truth] Main says where it ended up.
      setSwitches((n) => n + 1);
      setBusy(false);
    }
  }

  const view = hostView(host, status);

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
        <Tooltip label={view.detail ?? "Switch tmux socket"}>
          <Badge
            component="button"
            type="button"
            color={view.detail === null ? demoStore.statusColor : "red"}
            variant="light"
            aria-label={`Current socket: ${view.label}. Click to switch.`}
            style={{ cursor: "pointer", userSelect: "none", border: "none" }}
          >
            {view.label}
          </Badge>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Current</Menu.Label>
        <Menu.Item disabled>{view.label}</Menu.Item>
        {view.detail !== null && (
          <Menu.Item disabled>
            <Text size="xs" c="red">
              {view.detail}
            </Text>
          </Menu.Item>
        )}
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

interface HostView {
  readonly label: string;
  /** Why main has no tmux client attached, or null while it has one. */
  readonly detail: string | null;
}

/** What the picker badge says of main's connection. Before main first
 *  answers, the page's own state is all there is to show. */
function hostView(
  host: HostConnection | null,
  status: ConnectionState["status"],
): HostView {
  if (host === null) return { label: `bridge: ${status}`, detail: null };
  switch (host.kind) {
    case "connected":
      return { label: host.socket, detail: null };
    case "connecting":
      return { label: `${host.socket} (connecting)`, detail: null };
    case "disconnected":
      // [LAW:nothing-unseen] A failed attach or switch shows on the page,
      //   with main's reason, not only in main's log.
      return { label: `${host.socket}: disconnected`, detail: host.reason };
  }
}

interface FirehoseView {
  readonly label: string;
  readonly color: string;
  readonly tooltip: string;
}

/** What the firehose badge says of `status`. */
function firehoseView(status: FirehoseStatus): FirehoseView {
  switch (status.kind) {
    case "closed":
      return {
        label: "firehose: off",
        color: "gray",
        tooltip: "No view is reading the firehose",
      };
    case "open":
      return {
        label: "firehose: open",
        color: "green",
        tooltip: "Tapping every pane in every session",
      };
    case "reopening":
      return {
        label: `firehose: reopening (attempt ${status.attempt})`,
        color: "yellow",
        tooltip: `Ended: ${status.reason}. Reopening in ${status.waitMs / 1000}s`,
      };
    case "failed":
      return {
        label: "firehose: failed",
        color: "red",
        tooltip: `Stopped: ${status.reason}`,
      };
  }
}

/** The firehose's state, as the bridge announces it.
 *  [LAW:nothing-unseen] A firehose that is reopening or has stopped says so
 *  here, beside the connection it rides on. */
function FirehoseBadge({ demoStore }: Props) {
  const client = demoStore.client;
  const [status, setStatus] = useState<FirehoseStatus>({ kind: "closed" });
  useEffect(() => client.onFirehoseStatus(setStatus), [client]);
  const view = firehoseView(status);
  return (
    <Tooltip label={view.tooltip}>
      <Badge color={view.color} variant="light">
        {view.label}
      </Badge>
    </Tooltip>
  );
}

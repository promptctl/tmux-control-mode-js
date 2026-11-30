import { mountRoot } from "./mount-root.ts";
import { MantineProvider, createTheme } from "@mantine/core";
import "@mantine/core/styles.css";
import "@xterm/xterm/css/xterm.css";
import "./fonts.css";
import "./window-terminal.css";
import { App } from "./App.tsx";
import { pageRoot } from "./page-root.ts";
import { webSocketBridge } from "./ws-bridge.ts";
import { HttpLlmClient } from "./llm-client.ts";

const theme = createTheme({
  primaryColor: "teal",
  defaultRadius: "sm",
});

// [LAW:single-enforcer] One bridge and one set of page stores per page load.
// App calls connect/disconnect through React lifecycles; both are idempotent,
// so a remount is benign.
const root = pageRoot(
  webSocketBridge(location, (url, protocols) => new WebSocket(url, protocols)),
  new HttpLlmClient(),
  { kind: "page" },
);

mountRoot(
  <MantineProvider theme={theme} defaultColorScheme="dark">
    <App root={root} />
  </MantineProvider>,
);

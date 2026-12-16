// [LAW:single-enforcer] Electron and the web bridge attach to the user's
// existing server. An explicit socket lets a caller supply its own fixture.
export function demoSocket(): string {
  return process.env.TMUX_DEMO_SOCKET || "default";
}

// Pin the socket even when launched inside another tmux server. -N forbids
// starting a server and -E keeps the app's environment out of the session.
export function demoAttachArgs(socket = demoSocket()): string[] {
  return ["-N", "-L", socket, "attach-session", "-E"];
}

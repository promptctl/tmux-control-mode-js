// [LAW:single-enforcer] Electron and the web bridge attach to the user's
// existing server. An explicit socket lets a caller supply its own fixture.
export function demoSocket(): string {
  return process.env.TMUX_DEMO_SOCKET || "default";
}

// -N forbids starting a server and -E keeps the app's environment out of the session.
export function demoAttachArgs(): string[] {
  return ["-N", "attach-session", "-E"];
}

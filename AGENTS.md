# AGENTS

## Priorities for implementation and review

**The library is the deliverable.** Prioritize protocol correctness and a
straightforward public API. The runnable demos under `examples/` show what
the library can do, teach developers how to use it, and expose places where
a real integration is awkward. Production deployment of the demo is out of scope.

Start an example change by naming the library behavior a reader should be able
to see and reproduce. Keep the path from the public API call to the visible
result easy to follow. When that path needs substantial glue, ask why.

- **Would another consumer need the same workaround?** Reproduce it through
  the public API. Fix a broken contract in the library and test it there.
  Consider a new public abstraction only for a demonstrated, reusable need.
- **Is it a choice about this UI?** Keep it local. Simplify the interaction
  before building infrastructure for it. For example, ending a recording visibly
  on detach is a reasonable policy. Seamless recovery needs its own reason to
  be part of the demonstration.

**The multiplexer is a guest on the user's tmux server.** On launch, show
the sessions the user sees with `tmux -L default ls`. A private demo server
makes their work appear to have vanished. If attach fails, show the failure
and let the user pick a live server. Startup and switching only attach.
Quitting releases the client. Keep server shutdown and socket deletion out
of the app entirely. Fixtures own any servers and sessions they need.

During review, prioritize library defects, misleading output, unsafe behavior,
resource leaks, and examples that teach consumers a workaround. Keep failures
visible and respect the host's trust boundaries. For demo-only complexity,
ask which supported interaction breaks or which lesson becomes harder to follow.
In demo reviews, treat hypothetical production needs, cosmetic polish and
missing law citations alone as nonblocking. Preserve the project's law
markers as you edit. Test the public contract thoroughly and use focused
integration checks to prove what the example shows.

<!-- BEGIN LINKS INTEGRATION -->
## links Agent-Native Workflow

This repository is configured for agent-native issue tracking with `lit`.

Run `lit quickstart` to get instructions.

<!-- END LINKS INTEGRATION -->

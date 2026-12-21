# AGENTS

## API design and retention

**Every existing API in this project is disposable unless explicitly marked
for retention.** Design as though we will delete the entire API surface.
Mark an interface for retention only when we would choose it again from
scratch and cannot design a better one. A published, widely used and
thoroughly tested interface can still be the wrong design.

**Get out of tmux’s way wherever its API already works well.** A tmux
expert should be able to use familiar commands, targets and formats
directly. Before introducing a library concept, show what the caller gains
over using tmux directly. If it just makes them learn our spelling for
something they already know, remove it.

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

## Repo objective — Make tmux a dependable foundation for programmable workspaces

**Enable developers to discover, observe, and act on the work running in tmux through a straightforward, composable TypeScript API. Carry the meaning and identity of the user's choices through every operation, even as the workspace changes.**

A consumer should be able to build a terminal application, workspace manager, development tool, or agent interface that works with existing tmux sessions and processes. The library should handle the protocol details, resource identity, and lifecycle behavior that would otherwise force each consumer to rediscover how tmux works.

### What this means for the repo

These capabilities form a complete consumer workflow.

| Capability | What the consumer should be able to do |
|---|---|
| **Discover** | Find sessions, windows, panes, and running processes using meaningful properties such as working directory, command, and state. |
| **Select** | Carry a chosen resource forward with its original server and location context. |
| **Observe** | Follow output, state changes, and process completion through a consistent API. |
| **Act** | Send input, launch commands, share windows, or change workspace state on the resource the user selected. |
| **Manage ownership** | Understand which resources the consumer owns, which it borrows, and what cleanup will affect. |
| **Recover from change** | Receive clear outcomes when a resource disappears, a connection ends, or tmux cannot fulfill the request. |

### The architectural principle

**Make the natural path through the API preserve the user's intent.**

When a developer discovers a pane, the next operation should be able to use that result directly. When a command starts in a chosen directory, the library should respect that directory. When a user selects one destination for input, the operation should reach that destination. When a window is shared, removing a link should affect the chosen link.

The library earns its abstraction by making these relationships reliable across operations.

### How to judge future work

I would use four questions to evaluate feature proposals and architectural changes.

1. **Can a consumer express a real workflow naturally?** Follow the path from the user's intent through the public API to the visible result.
2. **Does the library preserve the meaning of that intent?** Check resource identity, server identity, ownership, and the effects of concurrent changes.
3. **What does the library add over using tmux directly?** Prefer the native operation where it already fits. An abstraction earns its place by removing recurring work or providing a guarantee the caller would otherwise have to build.
4. **Can the consumer understand the outcome?** Success, refusal, disappearance, and cleanup should have clear observable behavior.

These questions help distinguish useful capabilities from additions that increase the API surface without improving a consumer's experience.

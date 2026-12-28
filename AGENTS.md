# AGENTS

## API design and retention

**Apply the [fundamental requirements](DIRECTION.md#fundamental-requirements)
to every public path.** Start with the code a consumer should need to write.
Keep resource values easy to use, make observation health independently
available and deliver changes at the point tmux reports them. Check the
same interaction across all interfaces that expose it.

**Use tmux's model.** Two rules guide how we design the library.

1. When tmux already provides a good abstraction for the job, reuse it.
2. Someone who knows tmux inside and out should be able to use the library
   without learning a different data model.

These rules leave room for new abstractions at any level. For example,
a caller can choose a pane and follow its output across a change of focus.
The library can manage the attachment, check the location and release the
resources it owns. The caller still thinks in terms of panes and sessions.

We support passing native commands. We don't encourage developers to do
so. An API can express a whole workflow even when tmux has no single
command for it. See [Project direction](DIRECTION.md#how-we-design-the-api)
for examples of applying both rules.

**Make [MobX observation](DIRECTION.md#observe-tmux-with-mobx) central to
the API.** Propagate what tmux reports immediately and in order. Apply related
facts from one logical change atomically. Let reactions run before the
next change, even if both arrived in one read and the second undoes the
first. A consumer can combine paints. The library must preserve both
changes. Query only for missing information and keep reported facts
independent of that round trip.

**Every existing API in this project is disposable unless explicitly marked
for retention.** Design as though we will delete the entire API surface.
Mark an interface for retention only when we would choose it again from
scratch and cannot design a better one. A published, widely used and
thoroughly tested interface can still be the wrong design. See the
[explicit retention decisions](design-docs/public-api.md) for the consumer
workflows that justify the current interfaces.

## Priorities for implementation and review

**Review reactive changes at the observer.** Trace each fact from the
incoming message to the reaction. For each query, name the missing fact
it supplies. Use the [overlay check](DIRECTION.md#prove-delivery-at-the-observer)
with follow-up replies held and the same input cut into different chunks.
Check the whole sequence, including A → B → A. Keep shared reads and
narrow subscriptions efficient without dropping intermediate values.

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
| **Observe** | React to each reported change as it arrives, follow output and process completion, and know when observation is interrupted. |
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
2. **Does the library preserve the meaning of that intent?** Check resource identity, server identity, ownership and the order in which changes reach observers. Could a later read conceal a change tmux already reported?
3. **What can the caller rely on the library to do?** Look for work callers can stop doing themselves while keeping their understanding of tmux intact.
4. **Can the consumer understand the outcome?** Success, refusal, disappearance, and cleanup should have clear observable behavior.

These questions help distinguish useful capabilities from additions that increase the API surface without improving a consumer's experience.

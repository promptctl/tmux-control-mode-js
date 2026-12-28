# Project direction

Our [repo objective](AGENTS.md#repo-objective--make-tmux-a-dependable-foundation-for-programmable-workspaces)
is to **make tmux a dependable foundation for programmable workspaces**.
A developer who understands sessions, windows and panes should be able to
use the TypeScript API to work with what’s already running, without learning
the control protocol. The user’s choice should still mean the same thing a
few operations later. While they work, [observers should see each change
as tmux reports it](#observe-tmux-with-mobx), even if it immediately reverses.

## Fundamental requirements

**A developer should be able to work with tmux resources without having
to understand the machinery that discovers, observes or maintains them.**
Give the caller the simplest truthful answer to the question they asked.
This is the standard for every public interface, including commands,
selection, browser clients and MobX.

1. **Make the ordinary operation direct.** Let a caller observe a pane’s
   bounds, run a program in a checkout or read its result. The library owns
   quoting, initial reads, subscriptions, retries needed by the protocol
   and cleanup of the work it starts. The application owns decisions such
   as where to draw and whether to retry a failed operation.
2. **Make initialization the library’s job.** A caller can start observing
   before the first answer. Waiting for a connection, installing a
   subscription and processing the first report must not require a setup
   sequence in every application.
3. **Give absence a natural meaning.** A value that may be absent has one
   ordinary representation for absence. No caller should have to decode
   both `null` and `undefined` on the same property. A known empty list, a
   zero exit status and a false flag are real answers. Never invent one
   to stand in for missing evidence.
4. **Make observation health available separately.** A caller drawing an
   overlay needs a rectangle when it can draw. A caller diagnosing why it
   cannot draw also needs to distinguish a hidden pane, an unanswered read,
   a removed pane and an interruption. Expose those facts where the caller
   observes the resource. Keep diagnostic keys and subscription bookkeeping
   out of application code. A stale picture must never claim to be live.
5. **Deliver reported facts immediately and in order.** A change and its
   reversal are two changes. Update related facts atomically. Query only
   for what is missing, and protect a newer observation from an older reply.
   State the limits of sampled sources. See [the observer checks](#prove-delivery-at-the-observer).
6. **Carry the user’s choice through the workflow.** A selected pane
   keeps its server and location through reads, actions and waits. A
   focus change must never silently switch the target. A borrowed connection
   belongs to its caller.
7. **Resolve shared work once.** If the library already knows a fact or
   relationship, callers should not have to reconstruct it from several
   properties, parse diagnostics or repeat a query. Share observation work
   and release it with the last observer.

Review these requirements with a small consumer. Write down what the
person wants to do, what their code needs to know and what it actually
receives during startup, change, disappearance and failure. If a second
consumer would have to rediscover the same rule, put it in the library.

## The public model

**Observe a resource. Save a location. Act through the object that owns
the choice.** A developer can choose a work session, call
`const job = await work.launch(program)`, observe
`server.pane(job)?.visibleBounds` and wait for `job.waitForPaneExit()`.
They can share the result with `const shared = await review.linkWindow(job)`
and remove that one link with `shared.unlinkWindow()`. None of these
operations asks the caller to create another connection or reconstruct a
target from identifiers.

A pane moving between windows shows why these are different questions.
The overlay follows the **pane**. A command addressed to the saved
**location** must fail if the pane is no longer there. A session can
also link the same window twice. Only the choice of a particular link
determines which slot the user intended to remove.

A direct report can be the first evidence of an entity. Make that fact
observable immediately, even when it establishes the relationship that
causes a reaction to start observing the entity. An unfinished listing,
a failed refresh and the retirement of a subscription are observations
about the library's coverage. None proves the entity has gone away.

The [explicit retention decisions](design-docs/public-api.md) describe
which public interfaces serve these workflows and why.

## How we design the API

Two rules govern our relationship to tmux.

1. **When tmux already provides a good abstraction for the job, reuse it.**
2. **Someone who knows tmux inside and out should be able to use the
   library without learning a different data model.**

The test is whether a tmux expert can predict what a library call will
affect. How closely the call resembles a tmux command tells us little
about that. New abstractions can express a whole workflow in TypeScript
while preserving the concepts and relationships the developer knows.

### Keep the relationships a tmux user knows

tmux already has a good abstraction for sharing a window across sessions.
Suppose a developer links a window from a work session into a review
session. Both sessions now show the same panes. Removing the review link
should leave the original window and its processes running. A library
that gives each window a single owning session loses that distinction,
even if it uses familiar field names.

The [pane API](README.md#keep-a-selected-pane) returns a location for
each link. If the developer picks a pane in the review session, the
resulting `PaneTarget` remembers that choice. Its `unlinkWindow()` method
checks the selected link before removing it, even if focus has moved.

### Build abstractions for the work people do

An editor needs to run a test in a particular checkout and read its exit
status even if it finishes immediately. That requires arranging for tmux
to retain the result *before* the test can exit.

[`session.launch`](README.md#run-a-test-and-share-the-result) handles that
sequence and returns the same kind of pane the developer could have found
in an existing window. They can wait for its exit, read its diagnostics
or [follow its output](README.md#follow-a-pane-in-another-session).
The editor gets a reliable way to launch a test without having to learn
a second model for working with the result.

### Where native commands fit

[`exec`](README.md#run-a-command) is available to someone who already has
a command they want to run. We don't encourage developers to pass native
commands through the library. A developer can discover a pane,
launch a program and follow its output without constructing a single
tmux command.

When reviewing a proposed abstraction, go beyond “you can already do
that with tmux.” What would each caller have to keep track of? What
could change between steps? What should the caller be able to do with
the result?

## Observe tmux with MobX

**MobX observation is central to the API. Publish what tmux reports
immediately and in order.** A developer should be able to attach a reaction
to the property they care about and act on each change. This applies across
the model, from sessions opening to a particular pane resizing, entering
zoom or coming back out. See the [public API](README.md#observe-tmux-with-mobx)
for what is available today.

### Follow an overlay through a zoom

Imagine drawing an overlay over a pane. When tmux reports that the pane
fills the window, the overlay needs the new visible bounds immediately.
If the next report restores the split, the overlay needs that change too.
The application decides whether to paint twice or combine the paints.
Only the application knows whether it can afford to skip a frame.

**One logical change belongs in one MobX transaction.** Publish the
zoomed pane's identity, the visible bounds and which panes are hidden
together. Let reactions run before applying the next change. A transport
read can contain half a message or twenty messages. How the bytes arrive
must have no effect on what a reaction sees. If tmux reports A → B → A,
an observer starting at A must see B and then A.

**Use the notification while it is current.** A valid `%layout-change`
already carries the layouts and zoom flags. Asking tmux again adds a
round trip and can replace the change with a later answer. A query stuck
behind another command can delay the overlay indefinitely.

### Separate what we know from what we still need

Publish every fact the report establishes. Read missing details separately
when an observer needs them. For example, a layout cell can be 50 × 30
while the usable terminal inside it is 50 × 29 because a border takes a
row. Give the overlay the cell immediately. Give a terminal emulator the
actual terminal size when known. A pending, failed or stale read must
never hold back, erase or roll back a newer fact.

Be precise about the limits of the source. `%sessions-changed` alone
identifies neither the session nor whether it opened or closed. A later
list can miss a short-lived session. Preserve the notice and distinguish
what we observed from what we learned later. If observation breaks, make
that interruption visible to the affected consumer.

**Save work by narrowing and sharing observations.** Follow the selected
pane without subscribing to its contents or making every session picker
redraw. Share subscriptions and release them when the last observer leaves.
An identical report can leave a value unchanged. A return to an earlier
value after an intervening change is a real transition. Throttling,
debouncing and sampling are choices for the application.

### Prove delivery at the observer

Start with a known split. Feed a zoom, a restore and a resize to the same
public MobX observer. Deliver the reports together, separately and split
inside messages. Hold back all replies to follow-up queries. In every case
the overlay must see the same three coherent changes in order, with the
right pane and bounds, before any reply is released. Then release an older
answer and verify the overlay stays current. Checking only the final
bounds would let an implementation that missed the zoom pass.

## What that feels like in an editor

Imagine adding “run this test” to an editor. The user wants to find their
project in tmux, run a test there, let a teammate watch and bring the result
back into the editor. They should be free to switch projects along the way.

**Find the work.** The user recognizes a checkout by its directory and the
command running there. The editor decides how to rank matches. The library
should supply the facts and let the editor carry the chosen location into
the next call. Two servers can have the same pane ID. A shortcut that saves
the focused pane and a picker that saves a search result both need to keep
the original server and location through a confirmation dialog.

**Run in the chosen checkout.** The editor already has an argument list and
knows whether the directory is required. Let it express both directly.
If the checkout disappeared, a test run in the home directory could still
come back green. If a required directory is missing, stop before running
the test and tell the editor why.

**Follow the job.** The editor should be able to preview the job it just
started and use the same launch result to read its exit status and
diagnostics, even for a test that fails immediately. A quiet test and a
disconnected preview can look identical. Tell the editor when updates
stop. If it answers a prompt, deliver the answer to the selected pane
alone or explain why that’s impossible. The editor can then observe how
the program responded. If the user switches panes and switches back,
the editor's Back command should remember the intervening pane.

**Share it and clean up.** A teammate can watch the same process through a
window linked into a review session. Removing that link should leave the
original window intact. Closing a preview releases its own attachment.
A connection borrowed from the editor stays open.

**Account for uncertainty.** Suppose the connection drops just as tmux
links the window. If the library received confirmation, it can tell the
editor which link tmux created on the original server. If the reply was
lost, the editor needs to check that server before retrying. A generic
“connection lost” error can hide a change the user may need to undo.

## What carries over to other tools

A script may need the focused pane once. A reactive UI follows focus as it
changes. Both should be able to pass the location they get to the same
operations.

Different tools also need different evidence. A fresh picture can bring a
terminal viewer up to date after lost output. It cannot repair a log. If a
recorder joins fragments across the gap, it can invent a line the program
never printed. The library should mark the gap so the recorder can decide
how to handle it.

## How we choose what to improve

Start outside this repository. What would someone reasonably expect to
build, even if nobody has asked for it yet? Explore several uses before
ranking them. Follow each promising one past the first successful call.
What does the person do next? What might change while they decide?
What should still be there when they leave? For reactive work, follow a
change from tmux to the caller's reaction. What could delay it or let the
next change hide it?

Sketch the code you’d hope to write before looking at the current exports.
Apply the [API retention rule](AGENTS.md#api-design-and-retention) even
to familiar interfaces. **If this API disappeared today, would we design
it exactly this way?**

Compare the sketch with what a tmux expert would do and what the library requires
today. **What can the caller safely stop knowing?** If each editor has
to quote arguments for the shell or learn how to retain a fast test’s exit
status, there’s a design opportunity even when the integration works.

Use the [four questions for judging future work](AGENTS.md#how-to-judge-future-work)
to compare proposals. Give the most weight to convincing but wrong answers
and unintended effects. Then favor changes that remove recurring protocol
work and let existing capabilities work together. A clearer example may be
enough when the API already fits. A test that reliably exposes a lost update
can make the next change much easier to ship. If there’s no worthwhile
change, say so.

**The library is the deliverable.** The [demos](examples/) teach the API and
expose awkward integrations. If the demo disappeared, would the improvement
still matter? Change the demo only as needed to prove or adopt a library
improvement. Choices like which sessions to show or when to retry belong to
the application.

## How we know we’ve made progress

Make the desired change straightforward, then make it. If the rules about
which panes a client can see change tomorrow, how many places have to
change together? Giving that decision one home can be the most valuable
part of the work. Try a different abstraction if the first gets in the way.

Revisit the original goal as you go. Existing callers tell us what people
need to accomplish. If removing a redundant interface makes that work
straightforward, stop there. The planned feature may have lost its reason
to exist.

Prove the outcome with a small independent consumer. When the question is
what tmux actually does, check it against real tmux. For the editor, run a
test that fails immediately. Share its window with a review session, switch
projects, read the original failure and remove the review link. Check that
the original window is still there and the other project is untouched.

See the [command examples](README.md#opening-a-window-in-a-session),
[pane previews](README.md#follow-a-pane-in-another-session) and
[public API tests](tests/integration/checked-panes.test.ts) for working cases.

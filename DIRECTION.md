# Project direction

Our [repo objective](AGENTS.md#repo-objective--make-tmux-a-dependable-foundation-for-programmable-workspaces)
is to **make tmux a dependable foundation for programmable workspaces**.
A developer who understands sessions, windows and panes should be able to
use the TypeScript API to work with what’s already running, without learning
the control protocol. The real test is whether the user’s choice still means
the same thing a few operations later.

## Start with tmux

Someone who already knows how to ask tmux for a result should be able to
use that knowledge here. If they have a working `list-panes -a -F` query,
let them use it. Making them learn our names for the same fields and
reconstruct the query in TypeScript would make their job harder.

The library can still do valuable work. It can match a reply to the
command that produced it while pane output is streaming, or preserve a
fast process’s exit status before the caller has a chance to ask for it.
Those are problems a consumer would otherwise have to solve.

Apply the [API retention rule](AGENTS.md#api-design-and-retention) when
assessing even a familiar, widely used interface. **If it disappeared
today, would we design it exactly this way?** Compare it with using tmux
directly, replacing it and leaving it out altogether.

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
the program responded.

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
What should still be there when they leave?

Sketch the code you’d hope to write before looking at the current exports.
Compare it with what a tmux expert would do and what the library requires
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

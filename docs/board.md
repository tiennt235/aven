# Board: what waits on the user

Status: phase 1, 2026-12-28. Each project has a board of what the user (not
an agent) has to decide, answer or do. It replaces the "pending" lists
agents repeat in their chats.

## Items

`BoardItem` (`proto/aven/v1/board.proto`), kept in the daemon's SQLite
database by `daemon/internal/board`:

- **Kind**: decision, action, question, follow-up.
- **Priority** P1 to P3: the agent proposes one, the user can change it
  (`priority_set_by_user`).
- **Blocks**: who or what waits, an agent or words ("5 fixes"). Only items
  that block and have no answer yet join Home's Needs you.
- **Source**: the agent's chat (with the newest message's index), a pull
  request, its checks, or the user.
- **Column**: named by the user. Inbox comes first and Done last, both
  fixed; a new board has only those. Removing a column moves its items to
  Inbox. A closed item is in Done and keeps its column for reopening.

A project's board lives on the machine of the project, like its worktrees.
Items with no project are a board of their own (`project_id` empty), shown on
Home. Removing a project from Aven deletes its board.

## In the app

The Board row under each project in the sidebar opens it (DESIGN.md, "Board";
`packages/ui/src/board`). Home's Needs you, and so its badge, takes the open
items that block someone and are neither answered nor handed off. Home also
links every board with open items, the one of no project included. There are no
notifications. A client connected to a daemon without boards shows none.

## Answers

`answer_board_item` types the answer into the asking agent's chat, like a
message the user sends, with the command that closes the item. The item stays
open ("Answered, waiting for <agent> to close it") until the agent runs `aven
board close`. While the agent shows a prompt, or its input line holds a draft
or was typed into in the last 10 s, the answer waits (`answer_sent` unset): Enter there would answer the
prompt or send the draft. With no running agent the answer becomes the
item's resolution and the item closes.

`hand_off_board_item` sends the item to a running agent, or starts a Claude
Code agent on it in a new worktree of its project. That agent may then close
it.

## Agents

`aven board list|add|close|answer` (docs/agent-cli.md). Changes follow "Let
agents start worktrees and agents". An agent closes only items from its own
chat, ones handed to it, and those of agents it started. A title it already
has open is not added twice, and it may have at most 50 open.

## GitHub events

From the pull requests the daemon tracks for worktree branches (docs/PLAN.md
5.5); these items close themselves:

| Item | Added when | Closed when |
|---|---|---|
| Review PR #n | open, not a draft, no check failing or running, no changes requested | merged, closed, back to draft, changes requested |
| Checks fail on PR #n | a check failed on a PR by one of gh's accounts | checks pass, merged, closed |

Both also close when the worktree goes or switches branches, since the daemon
then stops watching that PR. An item the user closes or deletes does not come
back while its event still holds. Draft releases are not covered: the daemon
watches no releases (`BOARD_SOURCE_KIND_RELEASE` is reserved).

## Not built yet (phase 2)

A scan of the user's own chats for open points when a chat goes idle, run
with the user's CLI, and suggestions to merge duplicates
(`BoardItem.duplicate_of` holds the hint).

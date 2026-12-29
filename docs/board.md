# Board: what waits on the user

Status: phase 2, 2026-12-28. Each project has a board of what the user (not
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

## Dismissing

`dismiss_board_item` closes an item the user does not need: it is in Done as
"Dismissed by you" (`dismissed`, `closed_by` user), can be reopened, and goes with
Clear history. Clients from before it read "“Dismissed” · closed by you".

An agent that waits for the item is sent "The user dismissed this: decide
yourself and say what you chose.", the way an answer is (`answer_to_agent_id`,
`answer_sent`), and Done says "<agent> decides". Waiting are the agent the
item blocks and one whose reply Aven filed the item from (`BoardSource.from_reply`;
not a follow-up, which holds nothing up), as long as they have no answer yet;
also those of items merged into it. It is sent after 12 s, as long as the
toast's Undo shows: reopened by then, the agent hears nothing. With no waiting
agent only the board changes.

The point does not come back from the same chat: the daemon keeps the agent (or
terminal) and the title (table `board_dismissed`; case and end punctuation
do not count). A reply's point with that title is not filed, and `aven board
add` refuses it, `--duplicate-of` included, with the same instruction. This
outlasts Clear history; it ends when the item is reopened or the agent
removed. A reworded point counts as a new one.

## Agents

`aven board list|add|close|answer` (`dismiss` is the user's) (docs/agent-cli.md). Changes follow "Let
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

## From the chats

Points an agent leaves in a reply reach the board through Claude Code's hooks
(`daemon/internal/agents/boardhooks.go`, `daemon/internal/board/points.go`).
Aven makes no model call for it and never holds an agent back. Codex is not
covered.

**Stop.** When a reply seems to leave the user something, the daemon notes the
point (table `board_points`, one per agent, so a restart loses none). Most are
answered in the chat within minutes, so it becomes an item only when the user
has not written there for 15 minutes (Settings › Agents, "Put open points on the
board", per machine: `AgentSettings.board_points`, `board_after_minutes`). The time set
when it is due counts, also for a point noted before.

- **Title**: the question, or the sentence that says it waits on the user. A
  lead-in ("Decisions for you:") gives the first point of its list, with "(+2
  more)", and the list as the body.
- **Body**: the question's paragraph and what follows it (the options, the
  agent's recommendation), up to the next heading; for a short question
  ("Should I merge it?") also the paragraph before it.
- **Source**: the reply in the chat. A question or a decision marks the agent
  as waiting, like `aven board add`.

A point is dropped when the user writes in the chat (or uses `/clear`), the
agent runs `aven board add`, the chat is closed, or the setting is turned off.
Prompts the user did not write (a background task ended, a message from another
agent) leave it, and a reply to one replaces it only with a point of its own,
at the first one's time. Nothing is noted for a worker the user did not prompt:
its replies go to its coordinator.

One item per reply, in the agent's words; nothing marks it as a duplicate of an
item from another chat. A point the user passes over by writing about something
else in time is lost.

The rule (`openpoints.go`) reads words only, in English and Vietnamese:

| Found | Example |
|---|---|
| A question to the user in the last four paragraphs | "Should I merge it?", "Should the error say A or B?", "Gửi tin này nhé?" |
| Something said to wait on the user, anywhere | "Decisions for you", "needs your approval", "tell me which", "Cần bạn chốt" |
| A point of the user's prompt put off, sharing two words with it | "I haven't touched the settings table yet" |

Code, quotes and tables do not count, nor do offers the user may ignore ("Want
me to add a diagram?") or sentences that repeat an item already open from the
chat. Measured on 1,941 turns of past chats (workers left out): it
fires on 485 (25%): 335 questions, 149 waiting, 1 put off. Read by hand, on
earlier builds of the rule: 3 to 5 of 80 that fired left nothing to the user, and
about 5 of 30 that did not fire did leave something. For 80 of the 485
(4% of turns) the user did not write in that chat within 15 minutes; those would
have become items. Of 40 of them, about 5 had a title that says little by itself
("This needs your go-ahead."); the body and the link to the reply tell the rest. Only the last 16 KB of a reply is read; none of the past replies was longer.

**UserPromptSubmit.** When the chat has open items (its own, handed to it, or
merged from it), one line lists them (id and title, eight at most) and asks the
agent to close those the turn settles. With none open nothing is added.

On a machine where agents may change nothing in Aven (the default on remotes)
points are filed all the same, but the line is left out: the agent could not
close them, so the user does.

## Duplicates

`aven board add --duplicate-of <item>` marks an item as the same point as an
open one (`duplicate_of`; a duplicate of a duplicate names the first). The
board shows them together, in the first one's column, until the user picks:

- **Merge, keep first title** (`merge_board_item`): the first item stays, with
  the other's source in `merged`; the other closes with `merged_into`. Both
  chats get the user's answer, and either agent may close the item. An item that
  blocked nothing takes over what the other blocked.
- **Keep both** clears the hint.

Undo in the toast, or Undo merge on the merged item in Done, brings it back
(`update_board_item` with a column).

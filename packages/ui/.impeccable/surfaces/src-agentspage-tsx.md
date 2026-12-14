---
version: 1
slug: "src-agentspage-tsx"
primary_target: "src/AgentsPage.tsx"
related_targets: ["src/bots/BotView.tsx","src/Sidebar.tsx"]
---

# Agents page: running bots (Operate)

Scope: packages/ui/src/AgentsPage.tsx (the Agents destination), the bot rows under Agents in the sidebar (Sidebar.tsx), and the bot view (bots/BotView.tsx). Mode: Operate. One developer runs a few long-lived machine-wide agents ("bots"), each started from a template, on this computer and remotes; they come back to see which bot needs them and talk to it.

Decision substitution: dispatched worker, no live user; the roll ran degraded (telemetry off, no challengers) and the structure was locked in-thread from the dealt hand, recorded here.

## FORM

seed: seed:707cd02906e9e045 (surface roll over 5 grounded candidates, ranked: 1 rows grouped by machine like Home's tables; 2 master-detail, bot list beside its chat; 3 conversation cards with each bot's last reply; 4 every template as a roster row, running ones lit; 5 sortable table)
dealt: 3 (lead), 2, 4
locked: 3, conversation cards. Why not 2: the sidebar already lists the bots and opens one into the main area, so a second list beside the chat repeats it. Why not 4: the owner asked for running bots with "+ New"; templates live in Settings.

## Direction contract

THESIS: Agents is a wall of open conversations, not a process table: each bot is a card that says who it is and what it last said. Refuses the runs table (Home has one) and the template gallery.

OWN-WORLD: Aven tokens unchanged. Card = Surface-elevated, 1px border, lg radius, 16px pad; head row: 20px monogram tile (ProjectIcon, the template's tint), name 13px/500, machine chip for remotes, StatusMark + state word right; body: the last reply, 2 lines, muted 13px; foot: age (tabular, muted 12px) and the menu. Needs input: `--attention-bg` card with attention border.

STORY: See every running bot on every machine, which one waits for you and what it said; open one to chat, or start another from a template.

FIRST VIEWPORT: Page header "Agents" with "+ New" (primary, right). Under it the cards in a responsive grid (min 300px), grouped by machine with a quiet small-caps machine label when more than one machine has bots; waiting cards first. Empty: one line and New.

MEMORABLE: the last reply quoted on each card, so the page reads like an inbox of conversations.

CONSTRAINTS: no new tokens; New is a menu above everything (portal, scrolls when long) listing every template of the picked machine, running ones marked; phone: one column, 44px targets; bot view head carries Chat/Terminal segmented toggle and Stop.

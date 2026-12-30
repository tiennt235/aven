---
version: 1
slug: "src-profiles-agenttemplates-tsx"
primary_target: "src/profiles/AgentTemplates.tsx"
related_targets: ["src/profiles/ProfilesPanel.tsx"]
---

# Bot templates (Operate)

Scope: packages/ui/src/profiles/AgentTemplates.tsx and profiles/*, in Bots › Settings (moved from the page itself on 2026-12-14; Bots (named Agents until 2026-12-30) now lists running bots). Mode: Operate. Templates are YAML in ~/.aven/profiles per machine; user-facing name "template".

Decision substitution: dispatched worker, no live user, so no one could lock a card; the structure was chosen in-thread from the dealt structures and recorded here.

## FORM

seed: seed:4f2ded2921edc3ce (surface roll over 5 grounded candidates, ranked: 1 master-detail roster plus sectioned editor with an index; 2 card grid then a separate editor page; 3 table plus side drawer; 4 step-by-step wizard; 5 one long form)
dealt: 3 (lead), 1, 4
locked: 1, master-detail roster plus sectioned editor. Why not the lead (3): nine sections, a YAML editor and a command preview do not fit a drawer beside a table, and the table's columns would repeat what Home's Agents table already shows for runs. Why not 4: an agent is edited many times after it is made; a wizard serves only the first time.

## Direction contract

THESIS: An agent is a quiet roster entry that you open like a settings file. Refuses the card-grid "bot gallery" and the tabbed form; one list and one scrolling editor with a section index, like Settings.

OWN-WORLD: Aven's tokens unchanged. Rows 44px (name over description) with the project monogram tile (FNV tint) for identity; provider as KindIcon + name; state marks only for running instances. Editor = one elevated panel, sections separated by 1px rules, sticky index on the left of the editor at >=1100px (current section marked), a sticky "Section" select below 1100px.

STORY: See every agent on this machine, which are running or waiting; open one, change who it is, what it knows and what it may do; save; start it in a worktree.

FIRST VIEWPORT: Left 260px roster (Agents count, New, 44px two-line rows); the machine picker sits in the page toolbar above. Right: the editor head (monogram 32px, name, provider, Start, Save, Delete), then Identity. On a wide window the agent waiting for an answer (else the first) opens by itself.

MEMORABLE: the Permission picker as four radio rows with one-line consequences; the unsafe end carries the warning shield like Settings.

CONSTRAINTS: no new tokens, sizes from the six-step scale, no modals except Start (existing dialog pattern), phone: roster then editor full width with back.

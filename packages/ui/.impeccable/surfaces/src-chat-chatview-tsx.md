---
version: 1
slug: "src-chat-chatview-tsx"
primary_target: "src/chat/ChatView.tsx"
related_targets: ["src/WorktreeView.tsx"]
---

# Agent chat view (and terminal key bar)

Scope: the chat view of a Claude Code or Codex agent tab (packages/ui/src/chat/), and the key bar a terminal shows on touch devices. Mode: Operate.

Audience and job: the owner on an iPhone over Tailscale (390px wide, one thumb, dictation) checking an agent, answering its question or permission prompt, sending the next prompt, stopping it. Secondary: the same view on desktop as a per-tab option.

Constraints: same session as the terminal; nothing typed may mix with an unsent draft; Aven world fixed (DESIGN.md tokens, Inter, six-step type, state-only color).

## Direction contract
THESIS: A conversation that reads like a reply thread, not a terminal; the agent's work is one quiet line per step, its words are the content. Refuses the chat-app default of every event as a bubble.
OWN-WORLD: Aven tokens only: Surface-elevated user bubble on the right, assistant markdown on the page ground, tool steps as 13px muted rows with a 14px lucide mark per kind, state colors only on status.
STORY: Open the tab, see the last reply and what it is doing now; answer or type; watch it work.
SIGNATURE: The dock: one bottom region in the thumb zone that changes with the agent's state: a working line with the current step and Stop, or the question with its numbered choices as full-width buttons, always above the composer.
FIRST VIEWPORT: newest messages bottom-anchored, the dock, the composer with Send.
MOTION: none beyond the shared spinner; new messages appear in place; reduced motion unchanged.
seed: seed:ae854ca6f80c7a49 (degraded roll, lead structure chosen unattended)

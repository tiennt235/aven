---
version: 1
slug: "src-graph-projectgraph-tsx"
primary_target: "src/graph/ProjectGraph.tsx"
related_targets: ["src/WorktreeView.tsx"]
---

# Project graph (worktree view: Terminals | Graph)

Mode: Operate. Inside the established Aven world (DESIGN.md); no new identity.
Audience: the one developer running a coordinator agent with workers, shells and remote controls (Telegram, Ask Aven) in one project.
Task: see who opened, coordinates, messages, types into and closed whom; find the node that needs input; jump to its terminal.

## Direction contract
seed: none (pinned) — the user approved the HTML draft graphcanvas/project/Main.dc.html; no concept roll.
THESIS: The terminals you already have, drawn as the wiring between them. Refuses the force-directed hairball: a left-to-right reading of who opened whom, with lanes per worktree.
OWN-WORLD: Aven Green tokens; nodes are flat Surface cards with the product's status marks and kind marks; worktrees are quiet Background-step bands with a mono label; edges neutral, typed by dash pattern; accent only for selection and the travelling pulse. Sources column (You, Telegram, Ask Aven) on the left.
STORY: Glance: what runs, what waits (needs-input amber diamond), what failed (red cross, muted). Then follow an edge to who caused it.
MEMORABLE MOMENT: switching Terminals → Graph morphs each pane into its node; a message travels as a dot along its edge.
MOTION: one authored transition (pane→node FLIP, 300ms --ease-out), short pulses for interactions; reduced motion: instant switch, pulses become a brief highlight.
CONSTRAINTS: keyboard + screen-reader list alternative; phone: touch pan/pinch, bottom-sheet details; SVG, crisp at any DPR; no heavy graph library.

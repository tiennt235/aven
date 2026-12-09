# Vendored Obsidian skills

Text-only Agent Skills from [obsidianmd/obsidian-skills](https://github.com/obsidianmd/obsidian-skills),
MIT licensed (see LICENSE), copied unchanged with the upstream layout
(`plugins/obsidian/skills/<name>/` becomes `skills/<name>/`).

- Upstream commit: `9c9560a870fd490b0e1a847f2c8401a50e2d931d` (2026-11-26)
- Plugin version: 1.2.3
- Skills: obsidian-markdown, obsidian-bases, json-canvas

Distill condenses the obsidian-markdown rules into its prompt and copies these
skills into the temp dir of a Claude run as project skills
(`.claude/skills/<name>/`). Bases and Canvas files Aven writes follow
obsidian-bases and json-canvas.

Do not edit these files by hand: run `scripts/update-obsidian-skills.sh [sha]`.

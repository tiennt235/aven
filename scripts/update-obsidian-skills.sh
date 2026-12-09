#!/bin/sh
# Refreshes the vendored Obsidian agent skills (obsidianmd/obsidian-skills)
# under daemon/internal/knowledge/obsidianskills from a pinned commit.
#   scripts/update-obsidian-skills.sh            -> the SHA pinned below
#   scripts/update-obsidian-skills.sh <sha>      -> another commit (then update SHA below)
# Only the text skills distill uses are copied: obsidian-markdown,
# obsidian-bases and json-canvas, with their references and the MIT license.
# The daemon embeds them (go:embed); nothing is fetched at runtime.
set -eu

SHA="${1:-9c9560a870fd490b0e1a847f2c8401a50e2d931d}"
REPO="https://github.com/obsidianmd/obsidian-skills.git"
SKILLS="obsidian-markdown obsidian-bases json-canvas"

root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/daemon/internal/knowledge/obsidianskills"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git -c advice.detachedHead=false clone -q "$REPO" "$tmp/src"
git -C "$tmp/src" checkout -q "$SHA"
src="$tmp/src/plugins/obsidian"
version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$src/plugin.json" | head -n 1)"
date="$(git -C "$tmp/src" log -1 --format=%cs)"

rm -rf "$dest/skills"
mkdir -p "$dest/skills"
for s in $SKILLS; do
  cp -R "$src/skills/$s" "$dest/skills/$s"
done
cp "$tmp/src/LICENSE" "$dest/LICENSE"

cat > "$dest/README.md" <<EOF
# Vendored Obsidian skills

Text-only Agent Skills from [obsidianmd/obsidian-skills](https://github.com/obsidianmd/obsidian-skills),
MIT licensed (see LICENSE), copied unchanged with the upstream layout
(\`plugins/obsidian/skills/<name>/\` becomes \`skills/<name>/\`).

- Upstream commit: \`$SHA\` ($date)
- Plugin version: $version
- Skills: $(echo $SKILLS | sed 's/ /, /g')

Distill condenses the obsidian-markdown rules into its prompt and copies these
skills into the temp dir of a Claude run as project skills
(\`.claude/skills/<name>/\`). Bases and Canvas files Aven writes follow
obsidian-bases and json-canvas.

Do not edit these files by hand: run \`scripts/update-obsidian-skills.sh [sha]\`.
EOF

echo "obsidian-skills $version ($SHA) -> $dest"

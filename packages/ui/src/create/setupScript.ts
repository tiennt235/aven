/**
 * The setup script Aven suggests for a project, from the marker files the
 * daemon found in its main checkout (get_project_setup). Steps follow the
 * daemon's marker order; nothing here reads the network.
 */

/** One step per marker; a marker that needs a partner (uv.lock) is handled in suggestSetupScript. */
const STEPS: Record<string, { comment: string; command: string }> = {
  "pnpm-lock.yaml": { comment: "Node dependencies (pnpm)", command: "pnpm install --frozen-lockfile" },
  "package-lock.json": { comment: "Node dependencies (npm)", command: "npm ci" },
  "yarn.lock": { comment: "Node dependencies (Yarn)", command: "yarn install --frozen-lockfile" },
  "bun.lockb": { comment: "Node dependencies (Bun)", command: "bun install" },
  "bun.lock": { comment: "Node dependencies (Bun)", command: "bun install" },
  "go.mod": { comment: "Go modules", command: "go mod download" },
  "requirements.txt": { comment: "Python dependencies", command: "pip install -r requirements.txt" },
  "Cargo.toml": { comment: "Rust crates", command: "cargo fetch" },
  Gemfile: { comment: "Ruby gems", command: "bundle install" },
  ".env": { comment: "Local settings git ignores, from the main checkout", command: 'cp "$AVEN_ROOT_PATH/.env" .env' },
};

/** The variables every setup script gets, for the editor's reference list. */
export const SETUP_ENV: { name: string; text: string }[] = [
  { name: "AVEN_ROOT_PATH", text: "the project's main checkout" },
  { name: "AVEN_WORKTREE_PATH", text: "the new worktree (also the working directory)" },
  { name: "AVEN_WORKTREE_NAME", text: "its directory name" },
  { name: "AVEN_BRANCH", text: "its branch" },
];

export function suggestSetupScript(markers: readonly string[]): string {
  const has = new Set(markers);
  const lines = ["#!/bin/sh", "# Runs in each new worktree before its agents start.", "set -e"];
  const add = (comment: string, command: string) => lines.push("", `# ${comment}`, command);
  let node = false;
  for (const m of markers) {
    if (m === "pyproject.toml" || m === "uv.lock") {
      // uv sync needs both; the step goes once, where the first of them is.
      if (has.has("pyproject.toml") && has.has("uv.lock") && !lines.includes("uv sync")) add("Python dependencies (uv)", "uv sync");
      continue;
    }
    if (m === "requirements.txt" && has.has("pyproject.toml") && has.has("uv.lock")) continue;
    const step = STEPS[m];
    if (!step) continue;
    const isNode = step.comment.startsWith("Node");
    // One package manager: the first lockfile found wins.
    if (isNode && node) continue;
    node ||= isNode;
    add(step.comment, step.command);
  }
  if (lines.length === 3) lines.push("", "# Install dependencies, copy local config, ...");
  return lines.join("\n") + "\n";
}

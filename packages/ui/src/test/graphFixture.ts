import type { NoteData } from "../knowledge/graph/model.js";

/**
 * A generated vault for graph tests and the harness's performance check:
 * n notes in clusters (one per project) with a few hubs, cross-cluster
 * links, tags, distill frontmatter and some unresolved links. Deterministic.
 */
export function generateVault(n = 5000, seed = 7): NoteData[] {
  let s = seed >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const projects = ["aven", "dotfiles", "billing", "search", "mobile", "infra", "docs", "ghi-chú"];
  const tags = ["auth", "web", "reliability", "architecture", "git", "shell", "perf", "testing", "ux", "security", "data", "ops"];
  const kinds = ["decision", "pattern", "debugging", "convention", "detail"];
  const sources = ["claude-code", "codex", "terminal", "import"];
  const words = ["retry", "cache", "token", "cookie", "queue", "index", "schema", "build", "deploy", "prompt", "worker", "socket", "lỗi đăng nhập", "Đồng bộ"];
  const notes: NoteData[] = [];
  for (let i = 0; i < n; i++) {
    const project = projects[i % projects.length]!;
    const title = `${pick(words)} ${pick(words)} ${i}`;
    notes.push({
      path: `${project}/${title}.md`,
      title,
      tags: [pick(tags), ...(rand() < 0.4 ? [pick(tags)] : [])].filter((t, j, a) => a.indexOf(t) === j),
      links: [],
      unresolvedLinks: rand() < 0.05 ? [`missing ${i}`] : [],
      source: rand() < 0.85 ? pick(sources) : "",
      project: rand() < 0.9 ? project : "",
      kind: rand() < 0.85 ? pick(kinds) : "",
    });
  }
  // Links: mostly to earlier notes of the same project, biased to hubs.
  for (let i = 1; i < n; i++) {
    const count = 1 + Math.floor(rand() * 2.2);
    const links = new Set<string>();
    for (let j = 0; j < count; j++) {
      const same = rand() < 0.85;
      let t: number;
      if (rand() < 0.25) t = (i % projects.length) + projects.length * Math.floor(rand() * 4); // hubs
      else t = Math.floor(rand() * i);
      if (same) t = t - (t % projects.length) + (i % projects.length);
      if (t >= 0 && t < i) links.add(notes[t]!.path);
    }
    notes[i]!.links = [...links];
  }
  return notes;
}

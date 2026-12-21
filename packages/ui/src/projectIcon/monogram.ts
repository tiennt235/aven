/**
 * What a project's icon is made of: the GitHub owner of its origin remote
 * (whose avatar the host daemon fetches), else a two-letter monogram on a
 * color picked from the name.
 */

/**
 * The owner ("tiennt235") of a github.com remote URL, or null for any other
 * host. Takes https, http, ssh:// and git:// URLs and the scp-like
 * git@github.com:owner/repo.git form.
 */
export function githubOwner(url: string | undefined | null): string | null {
  return githubRepo(url)?.owner ?? null;
}

/**
 * The github.com web page of a remote URL ("https://github.com/owner/repo"), or null for any other host or a URL
 * without a repository. Same forms as githubOwner; a trailing ".git" or "/" is dropped.
 */
export function githubRepoUrl(url: string | undefined | null): string | null {
  const r = githubRepo(url);
  return r?.repo ? `https://github.com/${r.owner}/${r.repo}` : null;
}

function githubRepo(url: string | undefined | null): { owner: string; repo: string } | null {
  const s = (url ?? "").trim();
  if (!s) return null;
  let host: string;
  let path: string;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(s);
  if (scheme) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    host = u.hostname;
    path = u.pathname;
  } else {
    // git@github.com:owner/repo.git (user optional).
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(s);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
  }
  if (!/^(?:www\.|ssh\.)?github\.com$/i.test(host)) return null;
  const m = /^\/?([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([^/]+)/.exec(path);
  if (!m) return null;
  const repo = m[2]!.replace(/\.git$/i, "");
  return { owner: m[1]!, repo: /^[A-Za-z0-9._-]+$/.test(repo) && repo !== "." && repo !== ".." ? repo : "" };
}

/**
 * Two letters for a project name: the first letters of its first two words
 * (split on dash, underscore, space or dot), or the first two letters of a
 * single word. "my-project" → "MP", "aven desktop" → "AD", "aven" → "AV".
 */
export function monogram(name: string): string {
  const words = name
    .split(/[-_ .]+/)
    .map((w) => Array.from(w).filter((c) => /[\p{L}\p{N}]/u.test(c)))
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  const letters = words.length >= 2 ? [words[0]![0]!, words[1]![0]!] : words[0]!.slice(0, 2);
  return letters.join("").toUpperCase();
}

/** One monogram color: tile and letters for light and dark schemes. */
export interface MonogramColor {
  name: string;
  light: { bg: string; fg: string };
  dark: { bg: string; fg: string };
}

/**
 * Muted tints that sit beside the green-grey neutrals without reading as a
 * state color. Letters are 6.6:1 or more on their tile in both schemes
 * (projectIcon.test.ts checks 4.5:1).
 */
export const MONOGRAM_COLORS: readonly MonogramColor[] = [
  { name: "slate", light: { bg: "#dfe5ef", fg: "#34445e" }, dark: { bg: "#2c3648", fg: "#c9d4e6" } },
  { name: "teal", light: { bg: "#d6ebe7", fg: "#1f5249" }, dark: { bg: "#203d38", fg: "#b8dcd4" } },
  { name: "olive", light: { bg: "#e4e8d3", fg: "#4a5226" }, dark: { bg: "#363b22", fg: "#d3dab3" } },
  { name: "ochre", light: { bg: "#f0e4cc", fg: "#664714" }, dark: { bg: "#43361d", fg: "#e6d1a6" } },
  { name: "clay", light: { bg: "#f1ddd5", fg: "#73392a" }, dark: { bg: "#472c25", fg: "#ebc4b6" } },
  { name: "plum", light: { bg: "#e9dcec", fg: "#5a3563" }, dark: { bg: "#3c2c41", fg: "#dcc4e2" } },
  { name: "rose", light: { bg: "#f1dbe1", fg: "#6e3043" }, dark: { bg: "#46282f", fg: "#ecc2cd" } },
  { name: "steel", light: { bg: "#dde4e6", fg: "#3a4d55" }, dark: { bg: "#2d383c", fg: "#c5d3d8" } },
];

/** A palette entry by its name ("teal"), or undefined. */
export function monogramColorNamed(color: string | undefined | null): MonogramColor | undefined {
  return color ? MONOGRAM_COLORS.find((c) => c.name === color) : undefined;
}

/** The palette entry for a name: FNV-1a of the lowercased name, so it is stable across runs and machines. */
export function monogramColor(name: string): MonogramColor {
  let h = 0x811c9dc5;
  for (const c of name.toLowerCase()) {
    h ^= c.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return MONOGRAM_COLORS[h % MONOGRAM_COLORS.length]!;
}

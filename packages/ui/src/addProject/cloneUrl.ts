/**
 * What the clone tab can tell from a pasted URL before asking the daemon:
 * the repository's directory name, and whether it is GitHub. The daemon's
 * NormalizeCloneURL (daemon/internal/projects/clone.go) is the authority;
 * this mirrors it for the destination preview.
 */
export interface ParsedRepo {
  name: string;
  /** "owner/repo" for GitHub repositories, else "". */
  github: string;
}

const SHORTHAND = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const SCP = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/\\].*)$/;
const GH_PATH = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/.*)?$/;
const NAME = /^[A-Za-z0-9._-]+$/;

function lastName(path: string): string {
  const seg = path.replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  const n = seg.replace(/\.git$/, "");
  return NAME.test(n) && n !== "." && n !== ".." ? n : "";
}

export function parseRepo(raw: string): ParsedRepo | null {
  let s = raw.trim();
  if (!s || s.startsWith("-") || /\s/.test(s)) return null;
  if (/^github\.com\//i.test(s)) s = `https://${s}`;
  const short = SHORTHAND.exec(s);
  if (short && !s.startsWith(".")) return { name: short[2]!, github: `${short[1]}/${short[2]}` };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    const scheme = u.protocol.replace(/:$/, "").toLowerCase();
    if ((scheme === "https" || scheme === "http") && /^(www\.)?github\.com$/i.test(u.hostname)) {
      const m = GH_PATH.exec(u.pathname);
      return m ? { name: m[2]!, github: `${m[1]}/${m[2]}` } : null;
    }
    if (!["https", "http", "ssh", "git", "file", "git+ssh", "ssh+git"].includes(scheme)) return null;
    const name = lastName(decodeURIComponent(u.pathname));
    return name ? { name, github: "" } : null;
  }
  if (s.startsWith("/") || s === "~" || s.startsWith("~/")) {
    const name = lastName(s);
    return name ? { name, github: "" } : null;
  }
  const scp = SCP.exec(s);
  if (scp) {
    const name = lastName(scp[2]!);
    if (!name) return null;
    const gh = /^github\.com$/i.test(scp[1]!) ? /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(scp[2]!) : null;
    return { name, github: gh ? `${gh[1]}/${gh[2]}` : "" };
  }
  return null;
}

/** "~/aven" + "repo" → "~/aven/repo". */
export function joinDest(dir: string, name: string): string {
  const d = dir.replace(/\/+$/, "") || "/";
  return d.endsWith("/") ? d + name : `${d}/${name}`;
}

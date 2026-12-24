import { findUrls } from "../terminalUrls.js";

/** A place in a file as text names it: "src/a.ts:42:7", "src/a.ts#L42-L60". 1-based; 0 = not given. */
export interface Place {
  line: number;
  column: number;
  endLine: number;
}

/** Text that may name a file: [start, end) in UTF-16 units covers the path and its line number. */
export interface Candidate extends Place {
  /** The path as written, without the line number. */
  path: string;
  start: number;
  end: number;
}

const NOWHERE: Place = { line: 0, column: 0, endLine: 0 };
/** Longest path looked up (the daemon refuses longer ones too). */
const MAX_PATH = 1024;
/** Candidates taken from one text. */
const MAX_CANDIDATES = 200;

/** Never part of a path here: white space, quotes, pipes, control characters, box drawing and block glyphs. */
const NOT_PATH = "\\s\"'`<>|“”‘’«»…\\u0000-\\u001f\\u007f\\u2500-\\u259f\\u25cf\\u23bf\\u276f";
const TOKEN = new RegExp(`[^${NOT_PATH}()[\\]{},;=]+`, "g");
/** The same with brackets, commas and "=" inside: "app/[slug]/page.tsx". */
const LOOSE = new RegExp(`[^${NOT_PATH}]+`, "g");
/** Quoted text with a space or a bracket in it (the rest are tokens). A lookahead, so an apostrophe does not eat the next quote. */
const QUOTED = /(?<![\p{L}\p{N}])["'`“‘](?=([^"'`“”‘’\n]*[\s()[\]{},;=][^"'`“”‘’\n]*)["'`”’])/gu;

const SUFFIX = /^(.+?)(?::(\d+)(?:[:.](\d+)|-(\d+))?|#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?)(?=$|:)/;
/** What compilers and Python write after the path: "(59,17)", ", line 42, column 7". */
const AFTER = /^(?:\((\d+)(?:[,:] ?(\d+))?\)|["'`”’]?,? (?:on )?line (\d+)(?:,? col(?:umn)? (\d+))?)/;

const BARE_NAMES = new Set(["makefile", "dockerfile", "license", "readme", "gemfile", "rakefile", "procfile", "justfile", "codeowners", "changelog"]);

/** Whether text has the shape of a path: a slash with a word around it, or a file name with an extension. */
export function pathShaped(p: string): boolean {
  if (p.length === 0 || p.length > MAX_PATH || /[*?\n]/.test(p)) return false;
  if (p.includes("/")) return /[\p{L}\p{N}]/u.test(p) && !/^\d+(\/\d+)+$/.test(p) && !p.startsWith("//") && !p.includes("://");
  if (/^(e\.g|i\.e)$/i.test(p)) return false;
  if (BARE_NAMES.has(p.toLowerCase())) return true;
  return /^\.?[\p{L}\p{N}_@+-][^/:]*\.\p{L}[\p{L}\p{N}]{0,9}$/u.test(p) || /^\.\p{L}[\p{L}\p{N}_.-]+$/u.test(p);
}

/** "src/a.ts:42:7" → the path, its place and how much of the text they take. */
function split(text: string): { path: string; place: Place; length: number } {
  const m = SUFFIX.exec(text);
  if (m) {
    const n = (i: number) => Number(m[i] ?? 0);
    return { path: m[1]!, place: { line: n(2) || n(5), column: n(3) || n(6), endLine: n(4) || n(7) }, length: m[0].length };
  }
  // "src/a.ts: warning", grep's "src/a.ts:const x".
  const colon = text.indexOf(":", 1);
  const path = colon > 0 && !text.includes("://") ? text.slice(0, colon) : text;
  return { path, place: NOWHERE, length: path.length };
}

const CLOSE: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const count = (s: string, c: string) => s.split(c).length - 1;

/** Punctuation around a path rather than in it: how much to drop at each end. */
function trim(s: string): [number, number] {
  let a = 0;
  let b = s.length;
  while (a < b && "([{*@,;:=".includes(s[a]!)) {
    const close = { "(": ")", "[": "]", "{": "}" }[s[a]!];
    // "(app)/page.tsx" keeps its bracket.
    if (close && count(s.slice(a, b), close) >= count(s.slice(a, b), s[a]!) && s[b - 1] !== close) break;
    a++;
  }
  for (; b > a; b--) {
    const last = s[b - 1]!;
    if (".,;:!?*=".includes(last)) continue;
    const open = CLOSE[last];
    const body = s.slice(a, b);
    if (open && count(body, last) > count(body, open)) continue;
    break;
  }
  return [a, b];
}

/**
 * Every piece of text that has the shape of a path, with its line number.
 * Candidates may overlap ("app/[slug]/page.tsx" also gives "app/"); once
 * the daemon has said which exist, pickLinks keeps the longest. whole: the
 * text as a whole may be a path, spaces included (an inline code span).
 */
export function findPaths(text: string, whole = false): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const urls = findUrls(text);
  const add = (raw: string, at: number) => {
    if (out.length >= MAX_CANDIDATES) return;
    const [a, b] = trim(raw);
    const s = split(raw.slice(a, b));
    const start = at + a;
    let end = start + s.length;
    let place = s.place;
    if (!pathShaped(s.path)) return;
    if (urls.some((u) => start < u.end && end > u.start)) return;
    if (!place.line) {
      const m = AFTER.exec(text.slice(end, end + 48));
      if (m) {
        place = { line: Number(m[1] ?? m[3]), column: Number(m[2] ?? m[4] ?? 0), endLine: 0 };
        // The link ends at the path when a quote sits between it and the line.
        if (m[1]) end += m[0].length;
      }
    }
    const key = `${start}:${end}:${s.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: s.path, ...place, start, end });
  };
  if (whole && !text.includes("\n")) add(text, 0);
  for (const m of text.matchAll(QUOTED)) add(m[1]!, m.index + 1);
  for (const m of text.matchAll(TOKEN)) add(m[0], m.index);
  for (const m of text.matchAll(LOOSE)) if (m[0].includes("/") && /[()[\]{},;=]/.test(m[0])) add(m[0], m.index);
  return out;
}

/** The candidates that exist, longest first where they overlap, in text order. */
export function pickLinks<T>(cands: readonly Candidate[], lookup: (path: string) => T | null | undefined): (Candidate & { hit: T })[] {
  const out: (Candidate & { hit: T })[] = [];
  for (const c of [...cands].sort((x, y) => y.end - y.start - (x.end - x.start) || x.start - y.start)) {
    const hit = lookup(c.path);
    if (hit && !out.some((o) => c.start < o.end && c.end > o.start)) out.push({ ...c, hit });
  }
  return out.sort((x, y) => x.start - y.start);
}

/** The path of a markdown link's target: "src/a.ts#L4", "file:///w/a.ts", "docs/a%20b.md". Null for other schemes. */
export function hrefPath(href: string): (Place & { path: string }) | null {
  let h = href.replace(/^file:\/\/(localhost)?(?=\/)/i, "");
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(h) || /^(mailto|tel|javascript|data):/i.test(h) || h.startsWith("#")) return null;
  try {
    h = decodeURIComponent(h);
  } catch {
    // Not percent-encoded: as written.
  }
  const s = split(h);
  return pathShaped(s.path) ? { path: s.path, ...s.place } : null;
}

/**
 * Where an edit is in the file as it is now: the added lines as one block,
 * else (edited again since) the longest of them. Null when none is left.
 */
export function locate(text: string, find: string): { line: number; endLine: number } | null {
  const body = text.replace(/\r\n/g, "\n");
  const lineAt = (i: number) => count(body.slice(0, i), "\n") + 1;
  const block = find.replace(/^\n+|\n+$/g, "");
  if (!block.trim()) return null;
  const at = body.indexOf(block);
  if (at >= 0) return { line: lineAt(at), endLine: lineAt(at + block.length) };
  const longest = block.split("\n").reduce((a, b) => (b.trim().length > a.length ? b.trim() : a), "");
  const one = longest.length >= 4 ? body.indexOf(longest) : -1;
  return one >= 0 ? { line: lineAt(one), endLine: lineAt(one) } : null;
}

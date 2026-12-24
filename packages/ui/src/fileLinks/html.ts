import { findPaths, hrefPath, pickLinks, type Candidate, type Place } from "./paths.js";
import type { Hit } from "./resolver.js";

/** What a file link opens: a file (at a line, or where `find` is) or a folder. */
export interface FileTarget extends Partial<Place> {
  /** As written, to ask the daemon again on a click. */
  text: string;
  /** Absolute. */
  path: string;
  dir: boolean;
  /** Lines to look for in the file instead of a line number: what an edit added. */
  find?: string | undefined;
}

export const targetOf = (c: Pick<Candidate, "path"> & Partial<Place>, hit: Hit, find?: string): FileTarget => ({
  text: c.path,
  path: hit.path,
  dir: hit.dir,
  ...(c.line ? { line: c.line, column: c.column ?? 0, endLine: c.endLine ?? 0 } : {}),
  ...(find ? { find } : {}),
});

const parse = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
const skipped = (el: Element | null) => Boolean(el?.closest("pre, [data-file]") || el?.closest('a[href^="http" i], a[href^="#"]'));

function* textNodes(doc: Document): Generator<{ node: Text; whole: boolean }> {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const all: Text[] = [];
  while (walker.nextNode()) all.push(walker.currentNode as Text);
  for (const node of all) {
    if (skipped(node.parentElement)) continue;
    // An inline code span (or a link's text) that is only this text may be a path with spaces.
    yield { node, whole: node.parentElement!.matches("code, a") && node.parentElement!.childNodes.length === 1 };
  }
}

/** The paths rendered markdown may link: in its text, inline code and relative link targets. Fenced code is left alone. */
export function htmlPaths(html: string): string[] {
  const doc = parse(html);
  const out = new Set<string>();
  for (const a of doc.querySelectorAll("a[href]")) {
    const h = skipped(a) ? null : hrefPath(a.getAttribute("href")!);
    if (h) out.add(h.path);
  }
  for (const { node, whole } of textNodes(doc)) for (const c of findPaths(node.data, whole)) out.add(c.path);
  return [...out];
}

/** Wraps the paths that exist in `<span class="file-link" data-file="n">`, n indexing targets. */
export function linkHtml(html: string, lookup: (path: string) => Hit | null | undefined): { html: string; targets: FileTarget[] } {
  const doc = parse(html);
  const targets: FileTarget[] = [];
  const link = (t: FileTarget) => {
    const el = doc.createElement("span");
    el.className = "file-link";
    el.setAttribute("role", "link");
    el.setAttribute("tabindex", "0");
    el.setAttribute("title", titleOf(t));
    el.setAttribute("data-file", String(targets.push(t) - 1));
    return el;
  };
  // Marks a message brought itself.
  for (const el of doc.querySelectorAll("[data-file]")) el.removeAttribute("data-file");
  for (const a of [...doc.querySelectorAll("a[href]")]) {
    const h = skipped(a) ? null : hrefPath(a.getAttribute("href")!);
    const hit = h && lookup(h.path);
    if (!hit) continue;
    const el = link(targetOf(h, hit));
    el.append(...a.childNodes);
    a.replaceWith(el);
  }
  for (const { node, whole } of [...textNodes(doc)]) {
    const text = node.data;
    const links = pickLinks(findPaths(text, whole), lookup);
    if (links.length === 0) continue;
    const parts: (Node | string)[] = [];
    let at = 0;
    for (const c of links) {
      const el = link(targetOf(c, c.hit));
      el.textContent = text.slice(c.start, c.end);
      parts.push(text.slice(at, c.start), el);
      at = c.end;
    }
    node.replaceWith(...parts, text.slice(at));
  }
  return { html: doc.body.innerHTML, targets };
}

/** The tooltip: the whole path and where in it. */
export const titleOf = (t: FileTarget) => `${t.path}${t.dir ? "/" : ""}${t.line ? `:${t.line}${t.endLine ? `-${t.endLine}` : ""}` : ""}`;

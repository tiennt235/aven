import type { IBuffer, IBufferRange, ILink, ILinkProvider, Terminal } from "@xterm/xterm";

/** A URL found in a piece of text: [start, end) in UTF-16 units. */
export interface Found {
  url: string;
  start: number;
  end: number;
}

// http(s) and mailto only: other schemes (file:, vscode:, ...) are not made
// clickable. Not preceded by a letter, so "xhttp://" does not count.
const URL_RE = /(?<![\w+.-])(?:https?:\/\/[^\s<>"'`\u0000-\u001f\u007f]+|mailto:[^\s<>"'`\u0000-\u001f\u007f@]+@[^\s<>"'`\u0000-\u001f\u007f]+)/gi;
const CLOSE: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * Drops what ends a sentence around a URL rather than the URL: trailing
 * . , ; : ! ? and quotes, and a closing bracket with no opening one inside
 * the URL ("(see https://x.dev/a)" keeps "https://x.dev/a", while
 * "https://en.wikipedia.org/wiki/Foo_(bar)" keeps its parenthesis).
 */
export function trimUrl(url: string): string {
  let u = url;
  for (;;) {
    const last = u.at(-1);
    if (!last) return u;
    if (".,;:!?'\"*".includes(last)) {
      u = u.slice(0, -1);
      continue;
    }
    const open = CLOSE[last];
    if (open) {
      const opens = u.split(open).length - 1;
      const closes = u.split(last).length - 1;
      if (closes > opens) {
        u = u.slice(0, -1);
        continue;
      }
    }
    return u;
  }
}

/** The http, https and mailto URLs in text, trailing punctuation left out. */
export function findUrls(text: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    // "https://" alone, or a scheme followed only by punctuation.
    if (/^https?:\/\/$/i.test(url) || url.length < 8) continue;
    out.push({ url, start: m.index, end: m.index + url.length });
  }
  return out;
}

/** One logical line: its text and, for each UTF-16 unit, the cell it is in (1-based). */
export interface LogicalLine {
  text: string;
  cells: { x: number; y: number; width: number }[];
}

/** Longest logical line read (in rows): a wrapped wall of text should not stall the hover. */
const MAX_ROWS = 64;

/**
 * The logical line through buffer row y (0-based): rows the terminal
 * wrapped (isWrapped) are joined, so a URL longer than the width is one
 * link. Wide characters take two cells and one text position.
 */
export function logicalLine(buffer: IBuffer, y: number): LogicalLine {
  let first = y;
  while (first > 0 && y - first < MAX_ROWS && buffer.getLine(first)?.isWrapped) first--;
  let last = y;
  while (last - first < MAX_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;
  const out: LogicalLine = { text: "", cells: [] };
  const cell = buffer.getNullCell();
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x, cell);
      if (!c) break;
      const w = c.getWidth();
      if (w === 0) continue; // the second half of a wide character
      const chars = c.getChars() || " ";
      for (let i = 0; i < chars.length; i++) out.cells.push({ x: x + 1, y: row + 1, width: w });
      out.text += chars;
    }
  }
  // Trailing blanks are not part of any URL.
  const keep = out.text.trimEnd().length;
  out.text = out.text.slice(0, keep);
  out.cells.length = keep;
  return out;
}

/** The URLs on buffer row y (0-based), each with its cell range, which may span rows. */
export function linksOnRow(buffer: IBuffer, y: number): { url: string; range: IBufferRange }[] {
  const line = logicalLine(buffer, y);
  return findUrls(line.text)
    .map((f) => {
      const a = line.cells[f.start]!;
      const b = line.cells[f.end - 1]!;
      return { url: f.url, range: { start: { x: a.x, y: a.y }, end: { x: b.x + b.width - 1, y: b.y } } };
    })
    .filter((l) => l.range.start.y <= y + 1 && l.range.end.y >= y + 1);
}

/**
 * Makes URLs in a terminal's output links: underlined with a pointer on
 * hover, activate(url, event) on click.
 */
export function urlLinkProvider(t: Terminal, activate: (url: string, e: MouseEvent, range: IBufferRange) => void): ILinkProvider {
  return {
    provideLinks(row, callback) {
      const links: ILink[] = linksOnRow(t.buffer.active, row - 1).map(({ url, range }) => ({
        range,
        text: url,
        decorations: { pointerCursor: true, underline: true },
        activate: (e) => activate(url, e, range),
      }));
      callback(links.length ? links : undefined);
    },
  };
}

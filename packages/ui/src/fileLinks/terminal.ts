import type { IBufferRange, ILink, Terminal } from "@xterm/xterm";
import { logicalLine } from "../terminalUrls.js";
import { targetOf, type FileTarget } from "./html.js";
import { findPaths, pickLinks } from "./paths.js";
import type { PathResolver } from "./resolver.js";

/** Longer lines (minified code, a data dump) are not searched. */
const MAX_LINE = 2000;

/**
 * Makes the file paths in a terminal's output links once the daemon says
 * they exist: underlined with a pointer on hover. resolver() is read on
 * every hover (null: no links here). A URL keeps its own link: that
 * provider is asked first, and paths inside URLs are left out.
 */
export function fileLinkProvider(t: Terminal, resolver: () => PathResolver | null | undefined, activate: (f: FileTarget, e: MouseEvent, range: IBufferRange) => void) {
  return {
    provideLinks(row: number, callback: (links: ILink[] | undefined) => void) {
      const r = resolver();
      const line = r ? logicalLine(t.buffer.active, row - 1) : null;
      const cands = line && line.text.length <= MAX_LINE ? findPaths(line.text) : [];
      if (!r || !line || cands.length === 0) return callback(undefined);
      void r.resolve([...new Set(cands.map((c) => c.path))]).then((known) => {
        const links = pickLinks(cands, (p) => known.get(p)).flatMap((c): ILink[] => {
          const a = line.cells[c.start]!;
          const b = line.cells[c.end - 1]!;
          const range = { start: { x: a.x, y: a.y }, end: { x: b.x + b.width - 1, y: b.y } };
          if (range.start.y > row || range.end.y < row) return [];
          const target = targetOf(c, c.hit);
          return [{ range, text: line.text.slice(c.start, c.end), decorations: { pointerCursor: true, underline: true }, activate: (e) => activate(target, e, range) }];
        });
        callback(links.length ? links : undefined);
      });
    },
  };
}

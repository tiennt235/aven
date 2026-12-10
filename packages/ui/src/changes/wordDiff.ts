/**
 * Word-level highlights inside a diff: removed and added lines are paired
 * the way GitHub and VS Code pair them (a run of removed lines followed by
 * a run of added lines, matched in order; unequal runs pair the overlap),
 * and each pair gets a token diff. The changed character ranges come back
 * per line index, for a stronger tint over the line's own.
 *
 * Pairs that share too little, or lines that are too long, get no ranges:
 * unrelated lines would light up from end to end, and long ones cost time.
 */
import type { DiffLine } from "./diff.js";

/** A changed range in a line's text: [start, end) in UTF-16 units. */
export type Span = readonly [number, number];

/** Lines longer than this (characters) get no word highlights. */
export const MAX_LINE = 500;
/** Share of a pair's non-space characters that must be unchanged. */
export const MIN_COMMON = 0.4;
/** Upper bound on the LCS table (tokens × tokens) for one pair, after trimming. */
const MAX_CELLS = 40_000;

/** Words (letters, digits, _), runs of spaces, and single other characters. */
const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

export function tokenize(s: string): string[] {
  return s.match(TOKEN) ?? [];
}

const blank = (t: string) => /^\s+$/.test(t);
const weight = (t: string) => (blank(t) ? 0 : t.length);

/**
 * The changed ranges of `a` and `b`, or null when the two lines are too
 * different (under MIN_COMMON shared), too long, or have nothing in common
 * to set the changes against.
 */
export function wordDiff(a: string, b: string): { a: Span[]; b: Span[] } | null {
  if (a === b || a.length > MAX_LINE || b.length > MAX_LINE) return null;
  const x = tokenize(a);
  const y = tokenize(b);
  const total = x.reduce((n, t) => n + weight(t), 0) + y.reduce((n, t) => n + weight(t), 0);
  if (total === 0) return null;

  // Shared tokens as a multiset bound the LCS from above: a cheap early out.
  const bag = new Map<string, number>();
  for (const t of x) bag.set(t, (bag.get(t) ?? 0) + 1);
  let bound = 0;
  for (const t of y) {
    const n = bag.get(t);
    if (n) {
      bag.set(t, n - 1);
      bound += weight(t);
    }
  }
  if ((2 * bound) / total < MIN_COMMON) return null;

  const keepX = new Uint8Array(x.length);
  const keepY = new Uint8Array(y.length);
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) keepX[p] = keepY[p++] = 1;
  let s = 0;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) {
    keepX[x.length - 1 - s] = keepY[y.length - 1 - s] = 1;
    s++;
  }
  if (!lcs(x, y, p, x.length - s, p, y.length - s, keepX, keepY)) return null;

  let common = 0;
  for (let i = 0; i < x.length; i++) if (keepX[i]) common += weight(x[i]!);
  if ((2 * common) / total < MIN_COMMON) return null;

  const sa = spans(x, keepX);
  const sb = spans(y, keepY);
  // A line changed from end to end says nothing the line tint does not.
  if (covers(sa, a) || covers(sb, b)) return null;
  return { a: sa, b: sb };
}

/** Marks the LCS of x[x0,x1) and y[y0,y1) in keepX/keepY. False when the table would be too big. */
function lcs(x: string[], y: string[], x0: number, x1: number, y0: number, y1: number, keepX: Uint8Array, keepY: Uint8Array): boolean {
  const n = x1 - x0;
  const m = y1 - y0;
  if (n === 0 || m === 0) return true;
  if (n * m > MAX_CELLS) return false;
  const w = m + 1;
  const t = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      t[i * w + j] = x[x0 + i] === y[y0 + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[x0 + i] === y[y0 + j]) {
      keepX[x0 + i++] = 1;
      keepY[y0 + j++] = 1;
    } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
    else j++;
  }
  return true;
}

/** Changed tokens as character ranges; changes split only by spaces join into one range, trimmed of edge spaces. */
function spans(tokens: string[], keep: Uint8Array): Span[] {
  const out: [number, number][] = [];
  let at = 0;
  let gap = false; // only kept blanks since the last range
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const end = at + t.length;
    if (!keep[i]) {
      const last = out.at(-1);
      if (last && (last[1] === at || gap)) last[1] = end;
      else out.push([at, end]);
      gap = true;
    } else if (!blank(t)) gap = false;
    at = end;
  }
  // Spaces at a range's edges are not the change; a range of only spaces is.
  const text = tokens.join("");
  for (const r of out) {
    let [a, b] = r;
    while (a < b && /\s/.test(text[a]!)) a++;
    while (b > a && /\s/.test(text[b - 1]!)) b--;
    if (a < b) {
      r[0] = a;
      r[1] = b;
    }
  }
  return out;
}

function covers(s: Span[], text: string): boolean {
  return s.length === 1 && s[0]![0] === 0 && s[0]![1] === text.length;
}

/**
 * Pairs removed and added lines within each hunk and returns the changed
 * ranges by line index. "\ No newline" notes inside a change do not break it.
 * Combined (merge) diffs get none: their lines belong to several parents.
 */
export function wordHighlights(lines: readonly DiffLine[], combined = false): Map<number, Span[]> {
  const out = new Map<number, Span[]>();
  if (combined) return out;
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== "del") {
      i++;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (i < lines.length && (lines[i]!.kind === "del" || lines[i]!.kind === "note")) {
      if (lines[i]!.kind === "del") dels.push(i);
      i++;
    }
    while (i < lines.length && (lines[i]!.kind === "add" || lines[i]!.kind === "note")) {
      if (lines[i]!.kind === "add") adds.push(i);
      i++;
    }
    for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
      const d = wordDiff(lines[dels[k]!]!.text, lines[adds[k]!]!.text);
      if (!d) continue;
      if (d.a.length) out.set(dels[k]!, d.a);
      if (d.b.length) out.set(adds[k]!, d.b);
    }
  }
  return out;
}

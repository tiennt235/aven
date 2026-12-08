/**
 * Fuzzy match for the command palette: every query character must appear in
 * text in order, case ignored. Returns a score (higher is better) or null.
 * Best is the query as a substring at a word start (after a space, / - _ .
 * or a lower-to-upper case change), then initials ("ap" for "Agents ›
 * Profiles"), then any substring, then scattered matches, which score more
 * for word starts and runs of adjacent characters.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  // Tiers: a substring at a word start, then every character at a word
  // start (initials), then any substring, then a scattered match.
  const lengthCost = (t.length - q.length) * 0.1;
  const at = t.indexOf(q);
  if (at >= 0 && isWordStart(text, at)) return 3000 - at - lengthCost;

  let score = 0;
  let ti = 0;
  let prev = -2;
  let initials = true;
  const chars = [...q].filter((c) => c !== " ");
  for (let k = 0; k < chars.length; k++) {
    const ch = chars[k]!;
    // Prefer the next word-start occurrence when one comes before the plain one runs out.
    let i = t.indexOf(ch, ti);
    if (i < 0) return null;
    const ws = nextWordStart(text, t, ch, ti);
    // Jump only when the rest of the query still fits after the word start.
    if (ws >= 0 && i !== prev + 1 && fits(t, chars, k + 1, ws + 1)) i = ws;
    if (!isWordStart(text, i)) initials = false;
    if (i === prev + 1) score += 15;
    else if (isWordStart(text, i)) score += 10;
    else score += 1;
    if (i === 0) score += 10;
    score -= Math.min(5, i - ti) * 0.5;
    prev = i;
    ti = i + 1;
  }
  if (initials && chars.length > 1) return 2000 + score - lengthCost;
  if (at >= 0) return 1000 - at - lengthCost;
  return score - lengthCost;
}

function fits(t: string, chars: string[], k: number, from: number): boolean {
  for (; k < chars.length; k++) {
    const i = t.indexOf(chars[k]!, from);
    if (i < 0) return false;
    from = i + 1;
  }
  return true;
}

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const before = text[i - 1]!;
  const c = text[i]!;
  return /[\s/\-_.:·]/.test(before) || (before === before.toLowerCase() && c !== c.toLowerCase());
}

function nextWordStart(text: string, lower: string, ch: string, from: number): number {
  for (let i = lower.indexOf(ch, from); i >= 0; i = lower.indexOf(ch, i + 1)) if (isWordStart(text, i)) return i;
  return -1;
}

/** The best score of query against any of texts (the label first, then keywords), or null. */
export function bestScore(query: string, texts: readonly string[]): number | null {
  let best: number | null = null;
  texts.forEach((t, i) => {
    const s = fuzzyScore(query, t);
    // Keywords count a little less than the label.
    if (s !== null) best = Math.max(best ?? -Infinity, i === 0 ? s : s - 50);
  });
  return best;
}

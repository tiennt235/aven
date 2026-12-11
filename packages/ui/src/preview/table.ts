/** Rows and columns a table view draws; the rest is counted and named. */
export const MAX_ROWS = 1000;
export const MAX_COLS = 100;

/**
 * Parses CSV (RFC 4180: quotes, doubled quotes, newlines inside quotes) or
 * TSV. Returns every row; a trailing newline adds no empty row.
 */
export function parseDelimited(text: string, sep: "," | "\t"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Column names as spreadsheets write them: A … Z, AA, AB … */
export function columnName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** "Showing the first 1,000 of 52,310 rows and 100 of 140 columns." or "" when all fit. */
export function capNote(rows: number, cols: number): string {
  const r = rows > MAX_ROWS ? `the first ${MAX_ROWS.toLocaleString("en-US")} of ${rows.toLocaleString("en-US")} rows` : "";
  const c = cols > MAX_COLS ? `${MAX_COLS} of ${cols.toLocaleString("en-US")} columns` : "";
  if (!r && !c) return "";
  return `Showing ${[r, c].filter(Boolean).join(" and ")}.`;
}

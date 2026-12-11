import { useMemo } from "react";
import { capNote, columnName, MAX_COLS, MAX_ROWS, parseDelimited } from "./table.js";

/**
 * A grid of rows: the first row is the header and stays on top while the
 * body scrolls; row numbers on the left. At most MAX_ROWS × MAX_COLS are
 * drawn, and a line says what was left out. letters: spreadsheet column
 * letters on top and the sheet's first row frozen under them (sheets);
 * CSV uses its first row as the header. total and totalCols: the real
 * size when rows is already cut.
 */
export function Grid({ rows, letters, label, total, totalCols }: { rows: string[][]; letters?: boolean; label: string; total?: number; totalCols?: number }) {
  const cols = Math.max(totalCols ?? 0, rows.reduce((n, r) => Math.max(n, r.length), 0));
  const shownCols = Math.min(cols, MAX_COLS);
  const head = letters ? null : (rows[0] ?? []);
  const body = (letters ? rows : rows.slice(1)).slice(0, MAX_ROWS);
  const bodyTotal = total ?? (letters ? rows.length : Math.max(0, rows.length - 1));
  const note = capNote(bodyTotal, cols);
  const idx = Array.from({ length: shownCols }, (_, i) => i);
  return (
    <div className="grid-view">
      {note ? <p className="grid-note">{note}</p> : null}
      <div className="grid-scroll" tabIndex={0} role="region" aria-label={label}>
        <table className="grid-table">
          <thead>
            <tr>
              <th className="grid-n" scope="col">
                <span className="visually-hidden">Row</span>
              </th>
              {idx.map((i) => (
                <th key={i} scope="col">
                  {letters ? columnName(i) : (head?.[i] ?? "")}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((r, n) => (
              <tr key={n} className={letters && n === 0 ? "grid-frozen" : undefined}>
                <th className="grid-n" scope="row">
                  {letters ? n + 1 : n + 2}
                </th>
                {idx.map((i) => (
                  <td key={i}>{r[i] ?? ""}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** CSV or TSV text as a table. */
export function TableView({ text, tsv, name }: { text: string; tsv: boolean; name: string }) {
  const rows = useMemo(() => parseDelimited(text, tsv ? "\t" : ","), [text, tsv]);
  if (rows.length === 0) return <p className="grid-note">No rows.</p>;
  const body = rows.length - 1;
  const cols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  return (
    <div className="media-view">
      <div className="media-bar">
        <span className="media-facts mono">
          {`${body.toLocaleString("en-US")} ${body === 1 ? "row" : "rows"} × ${cols} ${cols === 1 ? "column" : "columns"} · header row on top`}
        </span>
      </div>
      <Grid rows={rows} label={`${name} as a table`} />
    </div>
  );
}

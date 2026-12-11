import { useEffect, useMemo, useState } from "react";
import { read, utils, type WorkBook } from "xlsx";
import { LoadingState } from "../primitives/States.js";
import { tablistKeys } from "../primitives/Tabs.js";
import { Grid } from "./TableView.js";
import { MAX_ROWS } from "./table.js";

/** Why a workbook did not open: encrypted files say so plainly. */
export function sheetError(e: unknown): { message: string; locked: boolean } {
  const m = e instanceof Error ? e.message : String(e);
  if (/password|encrypt/i.test(m)) return { message: "This workbook is password-protected; it does not open here.", locked: true };
  return { message: `This workbook could not be read: ${m}`, locked: false };
}

/**
 * A workbook (xlsx, xlsm, xlsb, xls, ods) with SheetJS: one tab per sheet,
 * the first MAX_ROWS rows of each as computed, formatted values (never
 * formulas; nothing is recalculated and macros never run), column letters
 * and the first row frozen on top.
 */
export default function SheetView({ data, name, onError }: { data: Uint8Array; name: string; onError: (message: string, locked: boolean) => void }) {
  const [wb, setWb] = useState<WorkBook | null>(null);
  const [sheet, setSheet] = useState(0);
  useEffect(() => {
    // Parsing is synchronous; give the loading state a frame first.
    const t = setTimeout(() => {
      try {
        setWb(read(data, { type: "array", cellFormula: false, cellHTML: false, cellStyles: false, sheetRows: MAX_ROWS + 1, WTF: false }));
      } catch (e) {
        const r = sheetError(e);
        onError(r.message, r.locked);
      }
    }, 16);
    return () => clearTimeout(t);
    // onError is the viewer's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const rows = useMemo(() => {
    const ws = wb?.Sheets[wb.SheetNames[sheet] ?? ""];
    if (!ws) return { rows: [] as string[][], total: 0, cols: 0 };
    const full = utils.decode_range((ws["!fullref"] as string | undefined) ?? ws["!ref"] ?? "A1:A1");
    const list = utils.sheet_to_json<string[]>(ws, { header: 1, raw: false, defval: "", blankrows: true });
    return { rows: list, total: full.e.r - full.s.r + 1, cols: full.e.c - full.s.c + 1 };
  }, [wb, sheet]);

  if (!wb) return <LoadingState className="pad" label="Reading workbook…" />;
  const facts = `${rows.total.toLocaleString("en-US")} ${rows.total === 1 ? "row" : "rows"} × ${rows.cols.toLocaleString("en-US")} ${rows.cols === 1 ? "column" : "columns"}`;
  return (
    <div className="media-view sheet-view">
      <div className="media-bar">
        {wb.SheetNames.length > 1 ? (
          <div className="seg sheet-tabs" role="tablist" aria-label="Sheets" onKeyDown={tablistKeys}>
            {wb.SheetNames.map((s, i) => (
              <button key={s} type="button" role="tab" aria-selected={i === sheet} className={i === sheet ? "active" : ""} onClick={() => setSheet(i)}>
                {s}
              </button>
            ))}
          </div>
        ) : (
          <span className="media-facts">{wb.SheetNames[0]}</span>
        )}
        <span className="media-facts mono">{facts}</span>
      </div>
      {rows.rows.length === 0 ? (
        <p className="grid-note">This sheet is empty.</p>
      ) : (
        <Grid rows={rows.rows} total={rows.total} totalCols={rows.cols} letters label={`${name}, sheet ${wb.SheetNames[sheet]}`} />
      )}
    </div>
  );
}

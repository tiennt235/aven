import { useMemo } from "react";
import { encode } from "uqr";

/** QR modules for value (true = dark), error correction M. Made locally; nothing leaves the machine. */
export function qrMatrix(value: string): boolean[][] {
  return encode(value, { ecc: "M", border: 0 }).data;
}

/** A QR code as an SVG: one path of dark modules inside a 4-module quiet zone. */
export function QrCode({ value, size = 220, label }: { value: string; size?: number; label: string }) {
  const { path, n } = useMemo(() => {
    const m = qrMatrix(value);
    let d = "";
    m.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x + 4} ${y + 4}h1v1h-1z`;
      }),
    );
    return { path: d, n: m.length + 8 };
  }, [value]);
  return (
    <svg className="qr" role="img" aria-label={label} viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

import { useEffect, useState } from "react";
import { formatSize } from "../files.js";

/** Pixel size of a loaded image; null until it loads (or for an SVG without one). */
export type Dims = { w: number; h: number } | null;

export function dimsText(d: Dims): string {
  return d ? `${d.w} × ${d.h} px` : "";
}

/** "512 × 512 px · 48 KB": what the bar under an image says. */
export function imageFacts(d: Dims, size: number | bigint | null | undefined): string {
  return [dimsText(d), size != null ? formatSize(size) : ""].filter(Boolean).join(" · ");
}

/** A blob URL for bytes, revoked when they change or the component goes. */
export function useBlobUrl(data: Uint8Array | string | null, mime: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (data === null) return setUrl(null);
    const u = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [data, mime]);
  return url;
}

/**
 * An image from a blob URL on a checkerboard (transparency shows in both
 * themes), with its pixel size and file size, and Fit / 100% (fit by
 * default: never larger than the pane; 100% scrolls). SVG goes through
 * <img> too, so its scripts never run.
 */
export function ImageView({ url, name, size, onError }: { url: string; name: string; size?: number | bigint | undefined; onError?: (() => void) | undefined }) {
  const [dims, setDims] = useState<Dims>(null);
  const [actual, setActual] = useState(false);
  return (
    <div className="media-view">
      <div className="media-bar">
        <span className="media-facts mono">{imageFacts(dims, size)}</span>
        <span className="grow" />
        <div className="seg" role="group" aria-label="Zoom">
          <button type="button" className={actual ? "" : "active"} aria-pressed={!actual} onClick={() => setActual(false)}>
            Fit
          </button>
          <button type="button" className={actual ? "active" : ""} aria-pressed={actual} onClick={() => setActual(true)}>
            100%
          </button>
        </div>
      </div>
      <div className={`image-stage ${actual ? "actual" : "fit"}`}>
        <img
          className="checker"
          src={url}
          alt={name}
          onLoad={(e) => {
            const i = e.currentTarget;
            setDims(i.naturalWidth > 0 ? { w: i.naturalWidth, h: i.naturalHeight } : null);
          }}
          onError={onError}
        />
      </div>
    </div>
  );
}

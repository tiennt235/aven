import { useEffect, useState } from "react";
import { describeError } from "../errors.js";
import { baseName, formatSize } from "../files.js";
import { LoadingState } from "../primitives/States.js";
import { FileNotice } from "../preview/FileNotice.js";
import { imageFacts, useBlobUrl, type Dims } from "../preview/ImageView.js";
import { MAX_MEDIA_BYTES, typeByName } from "../preview/kind.js";

/** One side of a binary change: how to read its bytes, or null when that side has no file (added, deleted). */
export type SideReader = (() => Promise<Uint8Array>) | null;

type Side = { state: "none" } | { state: "loading" } | { state: "ok"; data: Uint8Array } | { state: "error"; message: string };

function useSide(read: SideReader, key: string): Side {
  const [side, setSide] = useState<Side>(read ? { state: "loading" } : { state: "none" });
  useEffect(() => {
    if (!read) return setSide({ state: "none" });
    let live = true;
    setSide({ state: "loading" });
    read().then(
      (data) => live && setSide({ state: "ok", data }),
      (e: unknown) => live && setSide({ state: "error", message: describeError(e) }),
    );
    return () => {
      live = false;
    };
    // key names the change; read is a new closure each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return side;
}

/**
 * A binary change in the Changes panel. Images show inline: an added one
 * alone, a deleted one alone (its old version from git), a modified one
 * as Before | After side by side (stacked on a narrow pane), each with its
 * pixel size and file size. Other binary files get a notice with their
 * type and size and Open, which opens the file in the file viewer.
 */
export function BinaryDiff({ path, oldSide, newSide, size, onOpenFile, reloadKey }: { path: string; oldSide: SideReader; newSide: SideReader; size?: bigint | number | undefined; onOpenFile?: (() => void) | undefined; reloadKey: string }) {
  const type = typeByName(path);
  if (type?.view !== "image") {
    return (
      <div className="binary-diff">
        <FileNotice name={baseName(path)} type={type} size={size ?? null} message="Git shows no text diff for a binary file.">
          {onOpenFile ? (
            <button type="button" className="btn" onClick={onOpenFile}>
              Open
            </button>
          ) : null}
        </FileNotice>
      </div>
    );
  }
  return <ImageDiff path={path} mime={type.mime} oldSide={oldSide} newSide={newSide} reloadKey={reloadKey} />;
}

function ImageDiff({ path, mime, oldSide, newSide, reloadKey }: { path: string; mime: string; oldSide: SideReader; newSide: SideReader; reloadKey: string }) {
  const before = useSide(oldSide, `old:${reloadKey}`);
  const after = useSide(newSide, `new:${reloadKey}`);
  const both = before.state !== "none" && after.state !== "none";
  const delta = before.state === "ok" && after.state === "ok" ? after.data.length - before.data.length : null;
  return (
    <div className={`image-diff ${both ? "two" : "one"}`}>
      {before.state !== "none" ? <ImageSide side={before} label={both ? "Before" : "Deleted"} name={baseName(path)} mime={mime} tone="del" /> : null}
      {after.state !== "none" ? <ImageSide side={after} label={both ? "After" : "Added"} name={baseName(path)} mime={mime} tone="add" delta={delta} /> : null}
    </div>
  );
}

function ImageSide({ side, label, name, mime, tone, delta }: { side: Side; label: string; name: string; mime: string; tone: "add" | "del"; delta?: number | null | undefined }) {
  const url = useBlobUrl(side.state === "ok" ? side.data : null, mime);
  const [dims, setDims] = useState<Dims>(null);
  const [bad, setBad] = useState(false);
  const facts = side.state === "ok" ? imageFacts(dims, side.data.length) : "";
  return (
    <figure className={`image-side ${tone}`}>
      <figcaption className="image-side-head">
        <span className={`image-side-label ${tone}`}>{label}</span>
        <span className="media-facts mono">{facts}</span>
        {delta ? (
          <span className="media-facts mono" aria-label={`${delta > 0 ? "larger" : "smaller"} by ${formatSize(Math.abs(delta))}`}>
            {delta > 0 ? "+" : "−"}
            {formatSize(Math.abs(delta))}
          </span>
        ) : null}
      </figcaption>
      <div className="image-side-stage">
        {side.state === "loading" ? <LoadingState label="Loading image…" /> : null}
        {side.state === "error" ? <p className="file-notice-msg">This version could not be read: {side.message}</p> : null}
        {side.state === "ok" && bad ? <p className="file-notice-msg">This image could not be decoded here.</p> : null}
        {url && !bad ? (
          <img
            className="checker"
            src={url}
            alt={`${name}, ${label.toLowerCase()}`}
            onLoad={(e) => setDims(e.currentTarget.naturalWidth > 0 ? { w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight } : null)}
            onError={() => setBad(true)}
          />
        ) : null}
      </div>
    </figure>
  );
}

/** Images over this are not drawn in a diff (the file viewer's media limit). */
export const MAX_DIFF_IMAGE = MAX_MEDIA_BYTES;

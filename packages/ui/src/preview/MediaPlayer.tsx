import { formatSize } from "../files.js";

/** Audio or video from a blob URL with the browser's own controls; nothing plays until asked. */
export function MediaPlayer({ url, kind, name, label, size, onError }: { url: string; kind: "audio" | "video"; name: string; label: string; size?: number | bigint | undefined; onError?: (() => void) | undefined }) {
  return (
    <div className="media-view">
      <div className="media-bar">
        <span className="media-facts mono">{[label, size != null ? formatSize(size) : ""].filter(Boolean).join(" · ")}</span>
      </div>
      <div className={`av-stage ${kind}`}>
        {kind === "video" ? (
          <video src={url} controls preload="metadata" aria-label={name} onError={onError} />
        ) : (
          <audio src={url} controls preload="metadata" aria-label={name} onError={onError} />
        )}
      </div>
    </div>
  );
}

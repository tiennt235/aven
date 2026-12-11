import type { ReactNode } from "react";
import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileType2, FileVideo, Lock } from "lucide-react";
import { formatSize } from "../files.js";
import type { BinaryGroup, FileType } from "./kind.js";

const icons: Record<BinaryGroup, typeof File> = {
  font: FileType2,
  archive: FileArchive,
  program: FileCode,
  office: FileText,
  image: FileImage,
  media: FileVideo,
  data: FileSpreadsheet,
  unknown: File,
};

function iconFor(t: FileType | null, locked: boolean): typeof File {
  if (locked) return Lock;
  if (!t) return File;
  if (t.view === "audio") return FileAudio;
  if (t.view === "video") return FileVideo;
  if (t.view === "image") return FileImage;
  if (t.view === "sheet") return FileSpreadsheet;
  return icons[t.group ?? "unknown"] ?? File;
}

/**
 * What the viewer shows for a file it does not draw: its name, type and
 * size, why (when there is a reason beyond "binary"), and the actions that
 * remain (Download; on the desktop, for a host file, Open with the system
 * app and Show in folder).
 */
export function FileNotice({
  name,
  type,
  size,
  message,
  locked = false,
  children,
}: {
  name: string;
  type: FileType | null;
  size: number | bigint | null;
  /** One sentence: why it is not shown. */
  message?: string | undefined;
  locked?: boolean;
  /** The buttons. */
  children?: ReactNode;
}) {
  const Icon = iconFor(type, locked);
  return (
    <div className="file-notice" role="group" aria-label={`${name}: no preview`}>
      <Icon className="file-notice-icon" size={32} strokeWidth={1.5} aria-hidden />
      <p className="file-notice-name mono">{name}</p>
      <p className="file-notice-facts">{[type?.label ?? "Binary data", size != null ? formatSize(size) : ""].filter(Boolean).join(" · ")}</p>
      {message ? <p className="file-notice-msg">{message}</p> : null}
      {children ? <div className="file-notice-actions">{children}</div> : null}
    </div>
  );
}

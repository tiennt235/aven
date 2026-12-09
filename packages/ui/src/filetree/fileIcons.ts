import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileImage,
  FileJson,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  type LucideIcon,
} from "lucide-react";

const byExt: Record<string, LucideIcon> = {};
const add = (icon: LucideIcon, exts: string) => exts.split(" ").forEach((e) => (byExt[e] = icon));
add(FileCode, "ts tsx js jsx mjs cjs go rs py rb java kt swift c h cc cpp hpp cs php lua sql proto html htm css scss vue svelte zig ex exs dart scala");
add(FileJson, "json jsonc json5");
add(FileCog, "yaml yml toml ini conf cfg env xml plist editorconfig");
add(FileText, "md mdx txt rst adoc log");
add(FileImage, "png jpg jpeg gif webp svg ico bmp avif tiff");
add(FileArchive, "zip tar gz tgz bz2 xz 7z rar zst");
add(FileTerminal, "sh bash zsh fish ps1 bat cmd");
add(FileSpreadsheet, "csv tsv xls xlsx");
add(FileVideo, "mp4 mov webm mkv avi");
add(FileAudio, "mp3 wav ogg flac m4a");
add(FileType, "ttf otf woff woff2");
add(FileLock, "lock pem key crt");

const byName: Record<string, LucideIcon> = {
  Dockerfile: FileCog,
  Makefile: FileTerminal,
  ".gitignore": FileCog,
  ".gitattributes": FileCog,
  "go.mod": FileCog,
  "go.sum": FileLock,
  LICENSE: FileText,
};

/** The Lucide file icon for a file name: by name, then by extension. */
export function fileIcon(name: string): LucideIcon {
  if (byName[name]) return byName[name];
  const dot = name.lastIndexOf(".");
  if (dot < 0) return File;
  return byExt[name.slice(dot + 1).toLowerCase()] ?? File;
}

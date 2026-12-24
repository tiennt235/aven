import { baseName, extOf, looksBinary, MAX_VIEW_BYTES } from "../files.js";

/**
 * How the file viewer shows a file. text: Monaco (markdown, svg and csv/tsv
 * also have a rendered preview of the same text); the others render the
 * bytes (blob URLs, pdf.js, mammoth, SheetJS) or, for binary, a notice.
 */
export type ViewKind = "text" | "image" | "pdf" | "audio" | "video" | "docx" | "sheet" | "slides" | "binary";

/** Groups for binary files, for the notice and for what the desktop may open. */
export type BinaryGroup = "font" | "archive" | "program" | "office" | "image" | "media" | "data" | "unknown";

export interface FileType {
  view: ViewKind;
  /** The mime type the blob gets; "" for text. */
  mime: string;
  /** What it is, in words: "PNG image", "ZIP archive", "Word document". */
  label: string;
  group?: BinaryGroup;
  /** Office files with macros (xlsm, docm, pptm): they never run. */
  macros?: boolean;
}

/** Text opens up to MAX_VIEW_BYTES; images, PDFs and office files up to 50 MB; audio and video up to 100 MB. */
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const MAX_AV_BYTES = 100 * 1024 * 1024;

/** The most the viewer reads for a file of this type. Binary needs only its head. */
export function sizeLimit(t: FileType): number {
  if (t.view === "audio" || t.view === "video") return MAX_AV_BYTES;
  if (t.view === "text" || t.view === "binary") return MAX_VIEW_BYTES;
  return MAX_MEDIA_BYTES;
}

const T = (view: ViewKind, mime: string, label: string, extra: Partial<FileType> = {}): FileType => ({ view, mime, label, ...extra });
const bin = (label: string, group: BinaryGroup, mime = "application/octet-stream"): FileType => T("binary", mime, label, { group });

const byExt: Record<string, FileType> = {
  png: T("image", "image/png", "PNG image"),
  apng: T("image", "image/apng", "APNG image"),
  jpg: T("image", "image/jpeg", "JPEG image"),
  jpeg: T("image", "image/jpeg", "JPEG image"),
  jfif: T("image", "image/jpeg", "JPEG image"),
  gif: T("image", "image/gif", "GIF image"),
  webp: T("image", "image/webp", "WebP image"),
  avif: T("image", "image/avif", "AVIF image"),
  bmp: T("image", "image/bmp", "BMP image"),
  ico: T("image", "image/x-icon", "Icon"),
  cur: T("image", "image/x-icon", "Cursor"),
  svg: T("text", "image/svg+xml", "SVG image"),
  pdf: T("pdf", "application/pdf", "PDF document"),
  mp3: T("audio", "audio/mpeg", "MP3 audio"),
  wav: T("audio", "audio/wav", "WAV audio"),
  ogg: T("audio", "audio/ogg", "Ogg audio"),
  oga: T("audio", "audio/ogg", "Ogg audio"),
  opus: T("audio", "audio/ogg", "Opus audio"),
  m4a: T("audio", "audio/mp4", "M4A audio"),
  aac: T("audio", "audio/aac", "AAC audio"),
  flac: T("audio", "audio/flac", "FLAC audio"),
  mp4: T("video", "video/mp4", "MP4 video"),
  m4v: T("video", "video/mp4", "MP4 video"),
  webm: T("video", "video/webm", "WebM video"),
  ogv: T("video", "video/ogg", "Ogg video"),
  mov: T("video", "video/quicktime", "QuickTime video"),
  csv: T("text", "text/csv", "CSV table"),
  tsv: T("text", "text/tab-separated-values", "TSV table"),
  docx: T("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word document"),
  dotx: T("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.template", "Word template"),
  docm: T("docx", "application/vnd.ms-word.document.macroEnabled.12", "Word document with macros", { macros: true }),
  xlsx: T("sheet", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel workbook"),
  xlsm: T("sheet", "application/vnd.ms-excel.sheet.macroEnabled.12", "Excel workbook with macros", { macros: true }),
  xlsb: T("sheet", "application/vnd.ms-excel.sheet.binary.macroEnabled.12", "Excel binary workbook", { macros: true }),
  xls: T("sheet", "application/vnd.ms-excel", "Excel 97-2003 workbook"),
  ods: T("sheet", "application/vnd.oasis.opendocument.spreadsheet", "OpenDocument spreadsheet"),
  pptx: T("slides", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "PowerPoint presentation"),
  pptm: T("slides", "application/vnd.ms-powerpoint.presentation.macroEnabled.12", "PowerPoint presentation with macros", { macros: true }),
  doc: bin("Word 97-2003 document", "office", "application/msword"),
  ppt: bin("PowerPoint 97-2003 presentation", "office", "application/vnd.ms-powerpoint"),
  odt: bin("OpenDocument text", "office", "application/vnd.oasis.opendocument.text"),
  odp: bin("OpenDocument presentation", "office", "application/vnd.oasis.opendocument.presentation"),
  key: bin("Keynote presentation", "office"),
  pages: bin("Pages document", "office"),
  numbers: bin("Numbers spreadsheet", "office"),
  ttf: bin("TrueType font", "font", "font/ttf"),
  otf: bin("OpenType font", "font", "font/otf"),
  woff: bin("WOFF font", "font", "font/woff"),
  woff2: bin("WOFF2 font", "font", "font/woff2"),
  eot: bin("Embedded OpenType font", "font"),
  zip: bin("ZIP archive", "archive", "application/zip"),
  jar: bin("Java archive", "archive"),
  tar: bin("Tar archive", "archive"),
  gz: bin("Gzip archive", "archive", "application/gzip"),
  tgz: bin("Gzip tar archive", "archive", "application/gzip"),
  bz2: bin("Bzip2 archive", "archive"),
  xz: bin("XZ archive", "archive"),
  zst: bin("Zstandard archive", "archive"),
  "7z": bin("7-Zip archive", "archive"),
  rar: bin("RAR archive", "archive"),
  dmg: bin("Disk image", "archive"),
  iso: bin("Disk image", "archive"),
  exe: bin("Windows program", "program"),
  msi: bin("Windows installer", "program"),
  dll: bin("Windows library", "program"),
  so: bin("Shared library", "program"),
  dylib: bin("Shared library", "program"),
  o: bin("Object file", "program"),
  a: bin("Static library", "program"),
  wasm: bin("WebAssembly module", "program", "application/wasm"),
  class: bin("Java class", "program"),
  appimage: bin("AppImage", "program"),
  deb: bin("Debian package", "program"),
  rpm: bin("RPM package", "program"),
  pkg: bin("macOS installer", "program"),
  icns: bin("macOS icon", "image"),
  heic: bin("HEIC image", "image", "image/heic"),
  tif: bin("TIFF image", "image", "image/tiff"),
  tiff: bin("TIFF image", "image", "image/tiff"),
  psd: bin("Photoshop image", "image"),
  sqlite: bin("SQLite database", "data"),
  db: bin("Database", "data"),
  mkv: bin("Matroska video", "media"),
  avi: bin("AVI video", "media"),
};

/** The type a name alone says, or null when it says nothing (no or unknown extension: sniff the bytes). */
export function typeByName(path: string): FileType | null {
  const ext = extOf(path);
  // .ts is TypeScript here, not an MPEG transport stream.
  return byExt[ext] ?? null;
}

const at = (d: Uint8Array, off: number, sig: number[]) => sig.every((b, i) => d[off + i] === b);
const ascii = (d: Uint8Array, off: number, s: string) => at(d, off, [...s].map((c) => c.charCodeAt(0)));

/** The type the first bytes show (magic numbers), or null. */
export function sniff(d: Uint8Array): FileType | null {
  if (at(d, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return byExt.png!;
  if (at(d, 0, [0xff, 0xd8, 0xff])) return byExt.jpg!;
  if (ascii(d, 0, "GIF87a") || ascii(d, 0, "GIF89a")) return byExt.gif!;
  if (ascii(d, 0, "RIFF") && ascii(d, 8, "WEBP")) return byExt.webp!;
  if (ascii(d, 0, "RIFF") && ascii(d, 8, "WAVE")) return byExt.wav!;
  if (ascii(d, 0, "RIFF") && ascii(d, 8, "AVI ")) return byExt.avi!;
  if (ascii(d, 4, "ftyp")) {
    const brand = String.fromCharCode(...d.subarray(8, 12));
    if (/^(avif|avis)$/.test(brand)) return byExt.avif!;
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return byExt.heic!;
    if (brand === "qt  ") return byExt.mov!;
    if (/^M4A/.test(brand)) return byExt.m4a!;
    return byExt.mp4!;
  }
  if (at(d, 0, [0x1a, 0x45, 0xdf, 0xa3])) return byExt.webm!;
  if (ascii(d, 0, "OggS")) return byExt.ogg!;
  if (ascii(d, 0, "fLaC")) return byExt.flac!;
  if (ascii(d, 0, "ID3") || (d[0] === 0xff && ((d[1] ?? 0) & 0xe0) === 0xe0 && d.length > 2 && (d[1]! & 0x06) !== 0)) return byExt.mp3!;
  if (ascii(d, 0, "%PDF-")) return byExt.pdf!;
  if (ascii(d, 0, "BM") && d.length > 14 && d[14] !== undefined && [12, 40, 56, 64, 108, 124].includes(d[14]!)) return byExt.bmp!;
  if (at(d, 0, [0, 0, 1, 0]) && d.length > 6) return byExt.ico!;
  if (ascii(d, 0, "icns")) return byExt.icns!;
  if (ascii(d, 0, "wOFF")) return byExt.woff!;
  if (ascii(d, 0, "wOF2")) return byExt.woff2!;
  if (ascii(d, 0, "OTTO")) return byExt.otf!;
  if (at(d, 0, [0, 1, 0, 0, 0])) return byExt.ttf!;
  if (at(d, 0, [0x50, 0x4b, 0x03, 0x04]) || at(d, 0, [0x50, 0x4b, 0x05, 0x06])) return zipType(d);
  if (at(d, 0, [0x1f, 0x8b])) return byExt.gz!;
  if (at(d, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return byExt["7z"]!;
  if (ascii(d, 0, "Rar!")) return byExt.rar!;
  if (at(d, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return byExt.xz!;
  if (ascii(d, 0, "BZh")) return byExt.bz2!;
  if (at(d, 0, [0x28, 0xb5, 0x2f, 0xfd])) return byExt.zst!;
  if (ascii(d, 257, "ustar")) return byExt.tar!;
  if (at(d, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return bin("Microsoft Office 97-2003 file", "office");
  if (at(d, 0, [0x7f, 0x45, 0x4c, 0x46])) return bin("ELF program", "program");
  if (at(d, 0, [0xcf, 0xfa, 0xed, 0xfe]) || at(d, 0, [0xce, 0xfa, 0xed, 0xfe]) || at(d, 0, [0xfe, 0xed, 0xfa, 0xcf]) || at(d, 0, [0xfe, 0xed, 0xfa, 0xce])) return bin("Mach-O program", "program");
  if (at(d, 0, [0xca, 0xfe, 0xba, 0xbe])) return bin("Universal program or Java class", "program");
  if (ascii(d, 0, "MZ")) return bin("Windows program", "program");
  if (at(d, 0, [0x00, 0x61, 0x73, 0x6d])) return byExt.wasm!;
  if (ascii(d, 0, "SQLite format 3\0")) return byExt.sqlite!;
  return null;
}

/** A zip that is an office file says so in its first entry names. */
function zipType(d: Uint8Array): FileType {
  const head = new TextDecoder("latin1").decode(d.subarray(0, 4096));
  if (head.includes("word/")) return byExt.docx!;
  if (head.includes("xl/")) return byExt.xlsx!;
  if (head.includes("ppt/")) return byExt.pptx!;
  if (head.includes("application/vnd.oasis.opendocument.spreadsheet")) return byExt.ods!;
  if (head.includes("application/vnd.oasis.opendocument.text")) return byExt.odt!;
  return byExt.zip!;
}

const TEXT: FileType = { view: "text", mime: "", label: "Text" };

/**
 * The type of a file from its name and its first bytes: a known extension
 * wins; then bytes that read as text are text (Makefile, LICENSE,
 * .env.example, dotfiles, .lock: a text file that happens to start with
 * "MZ" stays text); then magic numbers name the binary.
 */
export function fileType(path: string, head: Uint8Array): FileType {
  const named = typeByName(path);
  if (named) return named;
  // head is the file's first bytes: it may end inside a character.
  if (!looksBinary(head, true)) return TEXT;
  return sniff(head) ?? bin("Binary data", "unknown");
}

/** Text files with a rendered preview: markdown, SVG (as an image), CSV/TSV (as a table). */
export function previewOf(path: string): "markdown" | "svg" | "table" | null {
  const e = extOf(path);
  if (["md", "markdown", "mdx"].includes(e)) return "markdown";
  if (e === "svg") return "svg";
  if (e === "csv" || e === "tsv") return "table";
  return null;
}

/** Names that are programs or scripts: the desktop never opens them with the system (it would run them). */
export function isProgram(path: string, t: FileType | null): boolean {
  if (t?.group === "program") return true;
  const e = extOf(path);
  return ["exe", "msi", "bat", "cmd", "com", "scr", "ps1", "vbs", "jar", "app", "command", "sh", "bash", "zsh", "py", "rb", "pl", "js", "mjs", "workflow", "terminal", "url", "webloc", "desktop", "lnk"].includes(e) || baseName(path).toLowerCase().endsWith(".appimage");
}

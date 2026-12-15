import { AvenError, ErrorCode, FileKind, type AvenClient, type FileEntry } from "@aven/protocol";

/** Read and write chunk size. */
export const CHUNK = 1 << 20;
/** Larger files are not opened in the viewer. */
export const MAX_VIEW_BYTES = 5 * 1024 * 1024;

/** One chunk of a file: the read_file and read_git_file answers. */
export interface Chunk {
  data: Uint8Array;
  totalSize: bigint;
  eof: boolean;
}

/**
 * Reads from offset 0 to the end in CHUNK-sized calls of read. Stops past
 * limit bytes (the caller checked the size first; a file that grew is cut
 * there) and when signal aborts.
 */
export async function readChunks(
  read: (offset: number, length: number) => Promise<Chunk>,
  onProgress?: (done: number, total: number) => void,
  limit = Infinity,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const c = await read(offset, CHUNK);
    const total = Number(c.totalSize);
    parts.push(c.data);
    offset += c.data.length;
    onProgress?.(offset, total);
    if (c.eof || c.data.length === 0 || offset >= limit) break;
  }
  return concat(parts, offset);
}

/** Reads a whole file in CHUNK-sized calls. */
export function readWhole(client: AvenClient, path: string, onProgress?: (done: number, total: number) => void, limit?: number, signal?: AbortSignal): Promise<Uint8Array> {
  return readChunks((offset, length) => client.readFile({ path, offset: BigInt(offset), length }), onProgress, limit, signal);
}

/** The first bytes of a file (to tell its type), in one call. */
export async function readHead(client: AvenClient, path: string, n = 8192): Promise<Uint8Array> {
  return (await client.readFile({ path, offset: 0n, length: n })).data;
}

/** A path of a worktree at a git revision ("HEAD"), or in the index (rev ""). */
export function readGitWhole(client: AvenClient, worktreeId: string, path: string, rev: string, limit?: number, signal?: AbortSignal): Promise<Uint8Array> {
  return readChunks((offset, length) => client.readGitFile({ worktreeId, path, rev, offset: BigInt(offset), length }), undefined, limit, signal);
}

/**
 * Rewrites a whole file in CHUNK-sized calls. The first call truncates and
 * carries expectedMtime (0 = don't check), so a file changed on disk since
 * it was loaded is refused before anything is written.
 */
export async function writeWhole(
  client: AvenClient,
  path: string,
  data: Uint8Array,
  expectedMtime: bigint,
  onProgress?: (done: number, total: number) => void,
): Promise<FileEntry> {
  let entry: FileEntry | undefined;
  let offset = 0;
  do {
    const chunk = data.subarray(offset, offset + CHUNK);
    entry = await client.writeFile({
      path,
      data: chunk,
      offset: BigInt(offset),
      truncate: offset === 0,
      createParents: true,
      expectedMtimeUnixMs: offset === 0 ? expectedMtime : 0n,
    });
    offset += chunk.length;
    onProgress?.(offset, data.length);
  } while (offset < data.length);
  return entry;
}

/** Uploads a browser File (web/mobile: no host path to transfer from). */
export async function uploadFile(client: AvenClient, file: File, dstPath: string, onProgress?: (done: number, total: number) => void): Promise<FileEntry> {
  let entry: FileEntry | undefined;
  let offset = 0;
  do {
    const chunk = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
    entry = await client.writeFile({ path: dstPath, data: chunk, offset: BigInt(offset), truncate: offset === 0, createParents: true });
    offset += chunk.length;
    onProgress?.(offset, file.size);
  } while (offset < file.size);
  return entry;
}

/** The daemon refused a save because the file changed since it was read. */
export function isConflict(e: unknown): boolean {
  return e instanceof AvenError && e.code === ErrorCode.INVALID_ARGUMENT && /changed on disk/i.test(e.message);
}

// --- paths (daemon paths are POSIX: remotes are Linux/macOS, Windows hosts get "/" from avend too) ---

export function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : `${dir}/${name}`;
}

export function parentPath(p: string): string {
  const i = p.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export function baseName(p: string): string {
  const t = p.replace(/\/+$/, "");
  return t.slice(t.lastIndexOf("/") + 1) || "/";
}

/** "/a/b/c" → [["/", "/"], ["a", "/a"], ["b", "/a/b"], ["c", "/a/b/c"]]. */
export function crumbs(p: string): [string, string][] {
  const out: [string, string][] = [["/", "/"]];
  let cur = "";
  for (const seg of p.split("/").filter(Boolean)) {
    cur += "/" + seg;
    out.push([seg, cur]);
  }
  return out;
}

export function isDir(e: FileEntry): boolean {
  return e.kind === FileKind.DIR || (e.kind === FileKind.SYMLINK && e.linkTargetKind === FileKind.DIR);
}

/** Folders first, then by name (case-insensitive, numbers in order). */
export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

export function formatSize(n: bigint | number): string {
  const v = Number(n);
  if (v < 1024) return `${v} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x < 10 ? x.toFixed(1) : Math.round(x)} ${units[i]}`;
}

export function formatTime(unixMs: bigint): string {
  const d = new Date(Number(unixMs));
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// --- content kinds ---

const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

export function extOf(path: string): string {
  const name = baseName(path).toLowerCase();
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1) : "";
}

export function imageMime(path: string): string | null {
  return images[extOf(path)] ?? null;
}

export function isMarkdown(path: string): boolean {
  return ["md", "markdown", "mdx"].includes(extOf(path));
}

/** NUL bytes or invalid UTF-8 in the first 8 KiB mean binary. */
export function looksBinary(data: Uint8Array, prefix = false): boolean {
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return true;
  try {
    // A prefix of the file (or of data) can end inside a character: drop that cut sequence.
    new TextDecoder("utf-8", { fatal: true }).decode(prefix || head.length < data.length ? trimPartial(head) : head);
    return false;
  } catch {
    return true;
  }
}

/** Drops a UTF-8 sequence cut off at the end of a prefix. */
function trimPartial(b: Uint8Array): Uint8Array {
  let i = b.length - 1;
  let n = 0;
  while (i >= 0 && n < 4 && (b[i]! & 0xc0) === 0x80) {
    i--;
    n++;
  }
  return i >= 0 && b[i]! >= 0xc0 ? b.subarray(0, i) : b;
}

const languages: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", go: "go", rs: "rust", py: "python", rb: "ruby", java: "java", kt: "kotlin",
  swift: "swift", c: "c", h: "cpp", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", php: "php",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell", ps1: "powershell",
  md: "markdown", markdown: "markdown", mdx: "markdown", html: "html", htm: "html", css: "css", scss: "scss", less: "less",
  yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", xml: "xml", svg: "xml", sql: "sql", proto: "proto",
  graphql: "graphql", gql: "graphql", lua: "lua", dart: "dart", ex: "elixir", exs: "elixir", scala: "scala", r: "r",
};

/** Monaco language id from the file name. */
export function languageFor(path: string): string {
  const name = baseName(path).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
  if (name === "makefile") return "plaintext";
  return languages[extOf(path)] ?? "plaintext";
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Saves bytes through the browser (web/mobile, or a host file). */
export function browserDownload(name: string, data: Uint8Array, mime = "application/octet-stream"): void {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

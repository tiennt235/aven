import { create } from "@bufbuild/protobuf";
import { ErrorCode, FileChangeOp, FileEntrySchema, FileKind, type FileEntry } from "@aven/protocol";

/** Thrown with a daemon error code; the fake daemon turns it into an Error frame. */
export class FsError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Node {
  kind: FileKind.FILE | FileKind.DIR;
  data: Uint8Array;
  mtime: number;
}

let clock = Date.now();
/** Strictly increasing mtimes, so two writes in one millisecond still differ. */
function tick(): number {
  clock = Math.max(clock + 1, Date.now());
  return clock;
}

const enc = new TextEncoder();

/**
 * An in-memory POSIX-ish filesystem for the fake daemon: absolute paths,
 * "~/" expands to home, directories are created on demand by mkdirp.
 */
export class FakeFs {
  private nodes = new Map<string, Node>();
  private watchers = new Set<{ path: string; recursive: boolean; cb: (path: string, op: FileChangeOp) => void }>();

  constructor(readonly home = "/home/dev") {
    this.mkdirp(home);
  }

  resolve(path: string): string {
    let p = path.trim();
    if (p === "~" || p.startsWith("~/")) p = this.home + p.slice(1);
    if (!p.startsWith("/")) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${path}: not an absolute path`);
    const parts: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return "/" + parts.join("/");
  }

  // --- setup helpers ---

  mkdirp(path: string): void {
    const p = this.resolve(path);
    let cur = "";
    for (const seg of p.split("/").filter(Boolean)) {
      cur += "/" + seg;
      const n = this.nodes.get(cur);
      if (n && n.kind !== FileKind.DIR) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${cur}: not a directory`);
      if (!n) {
        this.nodes.set(cur, { kind: FileKind.DIR, data: new Uint8Array(), mtime: tick() });
        this.notify(cur, FileChangeOp.CREATED);
      }
    }
    if (!this.nodes.has("/")) this.nodes.set("/", { kind: FileKind.DIR, data: new Uint8Array(), mtime: tick() });
  }

  /** Writes a whole file, creating parents. */
  put(path: string, content: string | Uint8Array): FileEntry {
    const p = this.resolve(path);
    this.mkdirp(parent(p));
    const existed = this.nodes.has(p);
    this.nodes.set(p, { kind: FileKind.FILE, data: typeof content === "string" ? enc.encode(content) : content, mtime: tick() });
    this.notify(p, existed ? FileChangeOp.MODIFIED : FileChangeOp.CREATED);
    return this.stat(p);
  }

  text(path: string): string {
    return new TextDecoder().decode(this.node(path).data);
  }

  exists(path: string): boolean {
    return this.nodes.has(this.resolve(path));
  }

  // --- the daemon calls ---

  stat(path: string): FileEntry {
    const p = this.resolve(path);
    const n = this.node(p);
    return create(FileEntrySchema, {
      name: p === "/" ? "/" : basename(p),
      path: p,
      kind: n.kind,
      size: BigInt(n.kind === FileKind.FILE ? n.data.length : 0),
      mode: n.kind === FileKind.DIR ? 0o755 : 0o644,
      mtimeUnixMs: BigInt(n.mtime),
    });
  }

  list(path: string, showHidden: boolean): { path: string; entries: FileEntry[] } {
    const p = this.resolve(path);
    if (this.node(p).kind !== FileKind.DIR) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${p}: not a directory`);
    const entries = [...this.nodes.keys()]
      .filter((k) => k !== p && parent(k) === p && (showHidden || !basename(k).startsWith(".")))
      .map((k) => this.stat(k));
    return { path: p, entries };
  }

  read(path: string, offset: number, length: number): { data: Uint8Array; total: number } {
    const n = this.node(path);
    if (n.kind !== FileKind.FILE) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${path}: is a directory`);
    const len = Math.min(length || 1 << 20, 4 << 20);
    return { data: n.data.slice(offset, offset + len), total: n.data.length };
  }

  write(path: string, data: Uint8Array, offset: number, truncate: boolean, createParents: boolean, expectedMtime: number): FileEntry {
    const p = this.resolve(path);
    if (createParents) this.mkdirp(parent(p));
    else if (this.nodes.get(parent(p))?.kind !== FileKind.DIR) throw new FsError(ErrorCode.NOT_FOUND, `${parent(p)}: no such directory`);
    const n = this.nodes.get(p);
    if (n && n.kind !== FileKind.FILE) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${p}: is a directory`);
    if (expectedMtime && (!n || n.mtime !== expectedMtime)) throw new FsError(ErrorCode.INVALID_ARGUMENT, "file changed on disk");
    const old = n?.data ?? new Uint8Array();
    const size = truncate ? offset + data.length : Math.max(old.length, offset + data.length);
    const next = new Uint8Array(size);
    next.set(old.subarray(0, Math.min(old.length, size)));
    next.set(data, offset);
    this.nodes.set(p, { kind: FileKind.FILE, data: next, mtime: tick() });
    this.notify(p, n ? FileChangeOp.MODIFIED : FileChangeOp.CREATED);
    return this.stat(p);
  }

  mkdir(path: string, parents: boolean): void {
    const p = this.resolve(path);
    // Like avend: with parents, a folder that is already there is fine.
    if (parents && this.nodes.get(p)?.kind === FileKind.DIR) return;
    if (this.nodes.has(p)) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${p}: already exists`);
    if (!parents && this.nodes.get(parent(p))?.kind !== FileKind.DIR) throw new FsError(ErrorCode.NOT_FOUND, `${parent(p)}: no such directory`);
    this.mkdirp(p);
  }

  rename(from: string, to: string, overwrite: boolean): void {
    const a = this.resolve(from);
    const b = this.resolve(to);
    this.node(a);
    if (this.nodes.has(b) && !overwrite) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${b}: already exists`);
    if (b === a || b.startsWith(a + "/")) throw new FsError(ErrorCode.INVALID_ARGUMENT, "cannot move a directory into itself");
    for (const k of [...this.nodes.keys()]) {
      if (k !== a && !k.startsWith(a + "/")) continue;
      this.nodes.set(b + k.slice(a.length), this.nodes.get(k)!);
      this.nodes.delete(k);
    }
    this.notify(a, FileChangeOp.RENAMED);
    this.notify(b, FileChangeOp.RENAMED);
  }

  remove(path: string, recursive: boolean): void {
    const p = this.resolve(path);
    const n = this.node(p);
    const children = [...this.nodes.keys()].filter((k) => k.startsWith(p + "/"));
    if (n.kind === FileKind.DIR && children.length > 0 && !recursive) throw new FsError(ErrorCode.INVALID_ARGUMENT, `${p}: directory not empty`);
    for (const k of children) this.nodes.delete(k);
    this.nodes.delete(p);
    this.notify(p, FileChangeOp.REMOVED);
  }

  /** Files under path (path itself when it is a file), with their paths relative to path. */
  walk(path: string): { rel: string; kind: FileKind; data: Uint8Array }[] {
    const p = this.resolve(path);
    const n = this.node(p);
    if (n.kind === FileKind.FILE) return [{ rel: "", kind: n.kind, data: n.data }];
    return [...this.nodes.entries()]
      .filter(([k]) => k.startsWith(p + "/"))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => ({ rel: k.slice(p.length), kind: v.kind, data: v.data }));
  }

  watch(path: string, recursive: boolean, cb: (path: string, op: FileChangeOp) => void): () => void {
    const w = { path: this.resolve(path), recursive, cb };
    this.watchers.add(w);
    return () => this.watchers.delete(w);
  }

  private notify(path: string, op: FileChangeOp): void {
    for (const w of this.watchers) {
      const inside = w.recursive ? path.startsWith(w.path + "/") : parent(path) === w.path;
      if (inside || path === w.path) w.cb(path, op);
    }
  }

  private node(path: string): Node {
    const p = this.resolve(path);
    const n = this.nodes.get(p);
    if (!n) throw new FsError(ErrorCode.NOT_FOUND, `${p}: no such file or directory`);
    return n;
  }
}

export function parent(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

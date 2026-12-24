import { FileKind, type AvenClient } from "@aven/protocol";
import { isUnimplemented } from "../errors.js";

/** A path that exists on the agent's machine. */
export interface Hit {
  /** Absolute. */
  path: string;
  dir: boolean;
}

interface Entry {
  hit: Hit | null;
  at: number;
}

/** One resolve_paths call takes at most this many. */
const BATCH = 500;
const BATCH_MS = 20;
/** How long an answer is used before it is asked again: files appear while an agent works, and rarely go. */
const FOUND_MS = 60_000;
const MISSING_MS = 5_000;
const MAX_ENTRIES = 5_000;

/** The forms to ask for: as written, then the other Unicode forms of an accented name (macOS and Linux differ). */
const forms = (p: string) => (/[^\u0000-\u007f]/.test(p) ? [...new Set([p, p.normalize("NFC"), p.normalize("NFD")])] : [p]);

/**
 * Asks a worktree's daemon which paths exist (resolve_paths), for one
 * folder relative paths start from. Requests are batched and answers kept
 * for a while; an answer in use is shown until a newer one replaces it.
 */
export class PathResolver {
  private readonly entries = new Map<string, Entry>();
  private readonly queue = new Map<string, ((h: Hit | null) => void)[]>();
  private readonly inflight = new Map<string, Promise<Hit | null>>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The daemon predates resolve_paths: nothing is a link. */
  private unsupported = false;
  version = 0;

  constructor(
    private readonly client: AvenClient,
    readonly root: string,
    readonly cwd: string,
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The answer held for a path; undefined when it was never asked. */
  peek(path: string): Hit | null | undefined {
    return this.entries.get(path)?.hit;
  }

  private fresh(path: string): boolean {
    const e = this.entries.get(path);
    return Boolean(e && Date.now() - e.at < (e.hit ? FOUND_MS : MISSING_MS));
  }

  /** Asks for the paths whose answer is missing or old; subscribers hear when something changed. */
  want(paths: readonly string[]): void {
    for (const p of paths) if (!this.fresh(p)) void this.ask(p);
  }

  /** The answers for paths, asking for what is missing or old. */
  async resolve(paths: readonly string[]): Promise<Map<string, Hit | null>> {
    const out = new Map<string, Hit | null>();
    await Promise.all(paths.map(async (p) => out.set(p, this.fresh(p) ? this.peek(p)! : await this.ask(p))));
    return out;
  }

  /** Asks again, whatever is held: just before a click opens the file. Rejects when the daemon cannot say. */
  async check(path: string): Promise<Hit | null> {
    const [r] = await this.client.resolvePaths(this.root, this.cwd, [path]);
    const hit = r?.path ? { path: r.path, dir: r.kind === FileKind.DIR } : null;
    if (this.store(path, hit)) this.emit();
    return hit;
  }

  private ask(path: string): Promise<Hit | null> {
    if (this.unsupported) return Promise.resolve(null);
    let p = this.inflight.get(path);
    if (!p) {
      p = new Promise((resolve) => this.queue.set(path, [...(this.queue.get(path) ?? []), resolve]));
      this.inflight.set(path, p);
      this.timer ??= setTimeout(() => void this.flush(), BATCH_MS);
    }
    return p;
  }

  private async flush(): Promise<void> {
    this.timer = null;
    const batch: [string, string[]][] = [];
    let size = 0;
    for (const path of this.queue.keys()) {
      const f = forms(path);
      if (size + f.length > BATCH) break;
      size += f.length;
      batch.push([path, f]);
    }
    const waiting = batch.map(([path]) => {
      const w = this.queue.get(path)!;
      this.queue.delete(path);
      return w;
    });
    if (this.queue.size > 0) this.timer = setTimeout(() => void this.flush(), 0);
    let answers: { path: string; kind: FileKind }[] | null = null;
    try {
      answers = await this.client.resolvePaths(this.root, this.cwd, batch.flatMap(([, f]) => f));
    } catch (e) {
      // Not connected, or the worktree is gone: what was known stays, the rest is asked again later.
      if (isUnimplemented(e)) this.unsupported = true;
    }
    let changed = false;
    let i = 0;
    batch.forEach(([path, f], n) => {
      const r = answers?.slice(i, i + f.length).find((a) => a.path);
      i += f.length;
      const hit = answers ? (r ? { path: r.path, dir: r.kind === FileKind.DIR } : null) : (this.peek(path) ?? null);
      if (answers) changed = this.store(path, hit) || changed;
      this.inflight.delete(path);
      for (const w of waiting[n]!) w(hit);
    });
    if (changed) this.emit();
  }

  /** Keeps an answer; true when it differs from the one held. */
  private store(path: string, hit: Hit | null): boolean {
    const was = this.entries.get(path)?.hit ?? null;
    this.entries.delete(path);
    this.entries.set(path, { hit, at: Date.now() });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    return was?.path !== hit?.path || was?.dir !== hit?.dir;
  }

  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }
}

const resolvers = new WeakMap<AvenClient, Map<string, PathResolver>>();

/** The one resolver of a daemon connection for a worktree and a folder, shared by its chat and terminals. */
export function resolverFor(client: AvenClient, root: string, cwd: string): PathResolver {
  let all = resolvers.get(client);
  if (!all) resolvers.set(client, (all = new Map()));
  const key = `${root}\u0000${cwd}`;
  let r = all.get(key);
  if (!r) all.set(key, (r = new PathResolver(client, root, cwd)));
  return r;
}

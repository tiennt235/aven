import { useSyncExternalStore } from "react";
import { noteTitle } from "./model.js";

/**
 * Knowledge candidates: notes the distill agent proposed, waiting for the
 * user to approve (save to the vault) or reject them. There is no daemon
 * store for drafts, so they live in this client's localStorage, one key
 * per vault: they survive navigation and reloads, but not a change of
 * device.
 */
export type CandidateStatus = "draft" | "approved" | "rejected";

/** What the distill prompt asks the agent to put in each note's frontmatter. */
export const CANDIDATE_KINDS = ["decision", "pattern", "debugging", "convention", "detail"] as const;

/** Where a candidate came from, for its source line and link. */
export interface CandidateSource {
  /** e.g. `transcript "Fix the login loop" (claude-code), terminal selection`. */
  label: string;
  /** Machine id ("" = the host) and worktree the distill was about, when there was one. */
  machine?: string;
  worktreeId?: string;
  worktreePath?: string;
  /** The agent transcript file and the Aven agent that wrote it, when known. */
  transcriptPath?: string;
  agentId?: string;
  /** The terminal session a selection was distilled from. */
  sessionId?: string;
}

/** Where a source link goes: the session when it still exists, else the worktree. */
export interface SourceLink {
  label: string;
  open: () => void;
}

/** Resolves a candidate's source to a link; undefined when neither session nor worktree exists. */
export type ResolveSource = (s: CandidateSource) => SourceLink | undefined;

export interface Candidate {
  id: string;
  vaultId: string;
  path: string;
  markdown: string;
  /** Append to the existing note at path instead of creating one. */
  append: boolean;
  status: CandidateStatus;
  /** From the note's frontmatter (kept in step with edits); "" when absent. */
  title: string;
  kind: string;
  reason: string;
  project: string;
  source: CandidateSource;
  /** The agent's remarks on the distill that proposed it. */
  remarks?: string;
  /** The distill that proposed it; its notes share one kept source. */
  distillId?: string;
  createdAt: number;
  decidedAt?: number;
  commitSha?: string;
  pushed?: boolean;
}

export interface NewCandidate {
  path: string;
  markdown: string;
  append: boolean;
}

const PREFIX = "aven.knowledge.candidates.";
/** Kept sources, one key per vault: distill id → KeptDistillSource. */
const SOURCES_PREFIX = "aven.knowledge.sources.";

/** A distill's material, as the daemon returned it (KeptSource). */
export interface KeptSourceData {
  path: string;
  title: string;
  kind: string;
  project: string;
  created: string;
  url: string;
  body: string;
  truncated: boolean;
}

/** The material of one distill and whether to save it with its notes. */
export interface KeptDistillSource {
  source: KeptSourceData;
  /** The per-distill toggle; undefined follows the vault's "Keep distill sources". */
  keep?: boolean;
}

/** The fields of a KeptSource message, without protobuf bookkeeping. */
export function keptSourceData(s: KeptSourceData): KeptSourceData {
  return { path: s.path, title: s.title, kind: s.kind, project: s.project, created: s.created, url: s.url, body: s.body, truncated: s.truncated };
}

/** Scalar frontmatter keys of a note ("key: value" lines); {} without frontmatter. */
export function frontmatter(markdown: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** title, kind, reason and project of a note, with fallbacks for notes without frontmatter. */
export function candidateMeta(markdown: string, path: string, fallbackProject = ""): Pick<Candidate, "title" | "kind" | "reason" | "project"> {
  const fm = frontmatter(markdown);
  const kind = (fm.kind ?? "").toLowerCase();
  return {
    title: noteTitle(markdown) || (path.split("/").pop() ?? "").replace(/\.md$/i, ""),
    kind,
    reason: fm.reason ?? "",
    project: fm.project && fm.project !== '""' ? fm.project : fallbackProject,
  };
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export class CandidateStore {
  private cache = new Map<string, Candidate[]>();
  private sourceCache = new Map<string, Record<string, KeptDistillSource>>();
  private subs = new Set<() => void>();
  private seq = 0;
  private version = 0;

  constructor(
    private storage: Storage | undefined = globalThis.localStorage,
    private now: () => number = Date.now,
  ) {
    // Another window of this client changed them.
    globalThis.addEventListener?.("storage", (e: StorageEvent) => {
      if (e.key?.startsWith(PREFIX)) {
        this.cache.delete(e.key.slice(PREFIX.length));
        this.changed();
      } else if (e.key?.startsWith(SOURCES_PREFIX)) {
        this.sourceCache.delete(e.key.slice(SOURCES_PREFIX.length));
        this.changed();
      }
    });
  }

  subscribe = (cb: () => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };

  /** Changes on every write, for useSyncExternalStore. */
  getVersion = () => this.version;

  /** The vault's candidates, newest distill first. */
  list(vaultId: string): Candidate[] {
    let c = this.cache.get(vaultId);
    if (!c) {
      try {
        c = JSON.parse(this.storage?.getItem(PREFIX + vaultId) ?? "[]") as Candidate[];
        if (!Array.isArray(c)) c = [];
      } catch {
        c = [];
      }
      this.cache.set(vaultId, c);
    }
    return c;
  }

  /** Vault ids that have stored candidates. */
  vaultIds(): string[] {
    const ids = new Set(this.cache.keys());
    for (let i = 0; i < (this.storage?.length ?? 0); i++) {
      const k = this.storage?.key(i);
      if (k?.startsWith(PREFIX)) ids.add(k.slice(PREFIX.length));
    }
    return [...ids].filter((id) => this.list(id).length > 0);
  }

  /** Drafts awaiting review, over every vault (the Knowledge count). */
  draftCount = (): number => this.vaultIds().reduce((n, id) => n + this.list(id).filter((c) => c.status === "draft").length, 0);

  /** The distill's kept source, when it returned one. */
  keptSource(vaultId: string, distillId: string | undefined): KeptDistillSource | undefined {
    return distillId ? this.sources(vaultId)[distillId] : undefined;
  }

  /** The per-distill "save the source" toggle. */
  setKeepSource(vaultId: string, distillId: string, keep: boolean): void {
    const all = this.sources(vaultId);
    const s = all[distillId];
    if (!s) return;
    this.writeSources(vaultId, { ...all, [distillId]: { ...s, keep } });
    this.changed();
  }

  /** The daemon saved the source at path (reused by later saves of the same distill). */
  sourceSaved(vaultId: string, distillId: string, path: string): void {
    const all = this.sources(vaultId);
    const s = all[distillId];
    if (!s || !path || s.source.path === path) return;
    this.writeSources(vaultId, { ...all, [distillId]: { ...s, source: { ...s.source, path } } });
    this.changed();
  }

  /** Adds a distill's proposed notes as drafts; returns them. */
  add(
    vaultId: string,
    notes: NewCandidate[],
    source: CandidateSource,
    opts: { project?: string; remarks?: string; kept?: KeptSourceData } = {},
  ): Candidate[] {
    const at = this.now();
    const distillId = `d-${at.toString(36)}-${(this.seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (opts.kept && opts.kept.body.trim()) this.writeSources(vaultId, { ...this.sources(vaultId), [distillId]: { source: opts.kept } });
    const added = notes.map(
      (n): Candidate => ({
        id: `${at.toString(36)}-${(this.seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        vaultId,
        path: n.path,
        markdown: n.markdown,
        append: n.append,
        status: "draft",
        ...candidateMeta(n.markdown, n.path, opts.project),
        source,
        ...(opts.remarks ? { remarks: opts.remarks } : {}),
        distillId,
        createdAt: at,
      }),
    );
    this.write(vaultId, [...added, ...this.list(vaultId)]);
    return added;
  }

  /** Edits a draft's path or markdown; title, kind, reason and project follow the markdown. */
  update(vaultId: string, id: string, patch: Partial<Pick<Candidate, "path" | "markdown" | "append">>): void {
    this.write(
      vaultId,
      this.list(vaultId).map((c) => {
        if (c.id !== id) return c;
        const next = { ...c, ...patch };
        return { ...next, ...candidateMeta(next.markdown, next.path, c.project) };
      }),
    );
  }

  /** Marks candidates saved in commitSha. */
  approve(vaultId: string, ids: string[], commitSha: string, pushed: boolean): void {
    const set = new Set(ids);
    const at = this.now();
    this.write(
      vaultId,
      this.list(vaultId).map((c) => (set.has(c.id) ? { ...c, status: "approved" as const, decidedAt: at, commitSha, pushed } : c)),
    );
  }

  reject(vaultId: string, id: string): void {
    this.setStatus(vaultId, id, "rejected");
  }

  /** A rejected candidate back to draft. */
  restore(vaultId: string, id: string): void {
    this.setStatus(vaultId, id, "draft");
  }

  /** Drops candidates of one status (rejected or approved). */
  clear(vaultId: string, status: Exclude<CandidateStatus, "draft">): void {
    this.write(
      vaultId,
      this.list(vaultId).filter((c) => c.status !== status),
    );
  }

  /** A vault was removed: forget its candidates. */
  forgetVault(vaultId: string): void {
    this.write(vaultId, []);
  }

  private setStatus(vaultId: string, id: string, status: CandidateStatus): void {
    const at = this.now();
    this.write(
      vaultId,
      this.list(vaultId).map((c) => {
        if (c.id !== id) return c;
        const { decidedAt: _d, ...rest } = c;
        return status === "draft" ? { ...rest, status } : { ...rest, status, decidedAt: at };
      }),
    );
  }

  private write(vaultId: string, list: Candidate[]): void {
    this.cache.set(vaultId, list);
    try {
      if (list.length) this.storage?.setItem(PREFIX + vaultId, JSON.stringify(list));
      else this.storage?.removeItem(PREFIX + vaultId);
    } catch {
      // Storage full or unavailable: keep them for this run.
    }
    // A source goes when the last candidate of its distill does.
    const all = this.sources(vaultId);
    const live = new Set(list.map((c) => c.distillId));
    const kept = Object.fromEntries(Object.entries(all).filter(([id]) => live.has(id)));
    if (Object.keys(kept).length !== Object.keys(all).length) this.writeSources(vaultId, kept);
    this.changed();
  }

  private sources(vaultId: string): Record<string, KeptDistillSource> {
    let s = this.sourceCache.get(vaultId);
    if (!s) {
      try {
        s = JSON.parse(this.storage?.getItem(SOURCES_PREFIX + vaultId) ?? "{}") as Record<string, KeptDistillSource>;
        if (!s || typeof s !== "object" || Array.isArray(s)) s = {};
      } catch {
        s = {};
      }
      this.sourceCache.set(vaultId, s);
    }
    return s;
  }

  private writeSources(vaultId: string, all: Record<string, KeptDistillSource>): void {
    this.sourceCache.set(vaultId, all);
    try {
      if (Object.keys(all).length) this.storage?.setItem(SOURCES_PREFIX + vaultId, JSON.stringify(all));
      else this.storage?.removeItem(SOURCES_PREFIX + vaultId);
    } catch {
      // Storage full: the source stays for this run only.
    }
  }

  private changed(): void {
    this.version++;
    this.subs.forEach((cb) => cb());
  }
}

/** This client's candidates. */
export const candidates = new CandidateStore();

/** Re-renders on every candidate change. */
export function useCandidates(store: CandidateStore = candidates): CandidateStore {
  useSyncExternalStore(store.subscribe, store.getVersion);
  return store;
}

/** Drafts awaiting review, for the Knowledge destination's count. */
export function useDraftCount(store: CandidateStore = candidates): number {
  useSyncExternalStore(store.subscribe, store.getVersion);
  return store.draftCount();
}

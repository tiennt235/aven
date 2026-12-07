import type {
  Agent,
  AgentKind,
  AvenClient,
  Event,
  GetInfoResponse,
  Project,
  Session,
  Subscription,
  Worktree,
} from "@aven/protocol";
import { describeError, isClosed, isUnimplemented } from "./errors.js";

export type Section = "info" | "projects" | "worktrees" | "sessions" | "agents" | "agentKinds" | "events";

/** Everything the UI shows about one daemon. Replaced, never mutated. */
export interface StoreState {
  client: AvenClient | null;
  info: GetInfoResponse | null;
  projects: ReadonlyMap<string, Project>;
  worktrees: ReadonlyMap<string, Worktree>;
  sessions: ReadonlyMap<string, Session>;
  agents: ReadonlyMap<string, Agent>;
  /** null until listed. */
  agentKinds: AgentKind[] | null;
  /** True once the first full list finished (successfully or not). */
  loaded: boolean;
  /** Last failure per section, cleared when that section loads again. */
  errors: Partial<Record<Section, string>>;
}

/** The sections kept as maps by id, and their item types. */
type Items = { projects: Project; worktrees: Worktree; sessions: Session; agents: Agent };
type Keyed = keyof Items;
type Item<K extends Keyed> = Items[K];

const empty: StoreState = {
  client: null,
  info: null,
  projects: new Map(),
  worktrees: new Map(),
  sessions: new Map(),
  agents: new Map(),
  agentKinds: null,
  loaded: false,
  errors: {},
};

export interface StoreOptions {
  /** Wait before re-listing after the events stream fails. */
  resyncDelayMs?: number;
}

/**
 * Live daemon state: list calls give the initial picture, `watchEvents`
 * keeps it current. When the events stream fails (the daemon drops
 * subscribers that fall behind) or a new client arrives after a reconnect,
 * everything is listed again.
 */
export class Store {
  private state: StoreState = empty;
  private subs = new Set<() => void>();
  /** Bumped whenever a sync starts or the client goes away; stale callbacks compare against it. */
  private gen = 0;
  private events: Subscription | null = null;
  /** Events that arrived while a re-list was in flight; applied after it. */
  private pending: Event[] | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly resyncDelayMs: number;
  /** The daemon answered watchEvents with UNIMPLEMENTED; lists still work. */
  private eventsUnsupported = false;

  constructor(opts: StoreOptions = {}) {
    this.resyncDelayMs = opts.resyncDelayMs ?? 1000;
  }

  getState = (): StoreState => this.state;

  subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };

  /** Points the store at a (new) client; null when disconnected. */
  setClient(client: AvenClient | null): void {
    if (client === this.state.client) return;
    this.stopSync();
    this.eventsUnsupported = false;
    this.set({ client });
    if (client) void this.sync(client);
  }

  /** Lists everything again and re-watches events. */
  resync(): void {
    const c = this.state.client;
    if (!c) return;
    this.stopSync();
    void this.sync(c);
  }

  dispose(): void {
    this.setClient(null);
    this.subs.clear();
  }

  // --- actions: call the daemon, then apply the result without waiting for its event ---

  async addProject(path: string, name = ""): Promise<Project> {
    const p = await this.need().addProject({ path, name });
    this.put("projects", p);
    await this.reload("worktrees", (c) => c.listWorktrees(p.id), (w) => w.projectId === p.id).catch(() => {});
    return p;
  }

  async createWorktree(projectId: string, name: string, baseRef: string): Promise<Worktree> {
    const w = await this.need().createWorktree({ projectId, name, branch: name, baseRef });
    this.put("worktrees", w);
    return w;
  }

  async removeWorktree(worktreeId: string, force: boolean, deleteBranch: boolean): Promise<void> {
    await this.need().removeWorktree({ worktreeId, force, deleteBranch });
    this.drop("worktrees", worktreeId);
  }

  async createSession(worktreeId: string, cols: number, rows: number): Promise<Session> {
    const s = await this.need().createSession({ worktreeId, cols, rows });
    this.put("sessions", s);
    return s;
  }

  /** Signals a running session; with forget, drops an exited one. */
  async killSession(sessionId: string, forget: boolean): Promise<void> {
    await this.need().killSession(sessionId, forget);
    if (forget) this.drop("sessions", sessionId);
  }

  async startAgent(worktreeId: string, kind: string, prompt: string, cols: number, rows: number): Promise<Agent> {
    const a = await this.need().startAgent({ worktreeId, kind, prompt, cols, rows });
    this.put("agents", a);
    // The agent's terminal session was created by the daemon; fetch it.
    await this.reload("sessions", (c) => c.listSessions(worktreeId), (s) => s.worktreeId === worktreeId).catch(() => {});
    return a;
  }

  async stopAgent(agentId: string): Promise<void> {
    await this.need().stopAgent(agentId);
  }

  // --- sync ---

  private async sync(client: AvenClient): Promise<void> {
    const gen = ++this.gen;
    const current = () => gen === this.gen;
    this.pending = [];
    const sub = client.watchEvents((e) => {
      if (!current()) return;
      if (this.pending) this.pending.push(e);
      else this.apply(e);
    });
    this.events = sub;
    sub.done.then(
      () => current() && this.retry(client, "Event stream ended; reloading."),
      (err: unknown) => {
        if (!current() || isClosed(err)) return; // a new client will come with the reconnect
        if (isUnimplemented(err)) {
          this.eventsUnsupported = true;
          return this.setError("events", describeError(err));
        }
        this.retry(client, `${describeError(err)} Reloading.`);
      },
    );

    await this.listAll(client, current);
  }

  private retry(client: AvenClient, why: string): void {
    this.setError("events", why);
    this.events = null;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state.client === client) void this.sync(client);
    }, this.resyncDelayMs);
  }

  private stopSync(): void {
    this.gen++;
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.events?.cancel();
    this.events = null;
  }

  private async listAll(c: AvenClient, current: () => boolean): Promise<void> {
    const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
    const results = await Promise.allSettled([
      c.getInfo(),
      c.listProjects(),
      c.listWorktrees(),
      c.listSessions(),
      c.listAgents(),
      c.listAgentKinds(),
    ]);
    if (!current()) return;
    const [info, projects, worktrees, sessions, agents, kinds] = results;
    const next: Partial<StoreState> = { loaded: true };
    const errors = { ...this.state.errors };
    const take = <T>(section: Section, r: PromiseSettledResult<T>, ok: (v: T) => void) => {
      if (r.status === "fulfilled") {
        ok(r.value);
        delete errors[section];
      } else {
        errors[section] = describeError(r.reason);
      }
    };
    take("info", info, (v) => (next.info = v));
    take("projects", projects, (v) => (next.projects = byId(v)));
    take("worktrees", worktrees, (v) => (next.worktrees = byId(v)));
    take("sessions", sessions, (v) => (next.sessions = byId(v)));
    take("agents", agents, (v) => (next.agents = byId(v)));
    take("agentKinds", kinds, (v) => (next.agentKinds = v));
    // A successful re-list means the event stream is back; keep its error only if it is still unsupported.
    if (!this.eventsUnsupported) delete errors.events;
    this.set({ ...next, errors });
    // Events queued during the lists are newer than what the lists returned.
    const queued = this.pending ?? [];
    this.pending = null;
    for (const e of queued) this.apply(e);
  }

  /** Replaces the items of one section that match `mine` with a fresh list. */
  private async reload<K extends Keyed>(key: K, list: (c: AvenClient) => Promise<Item<K>[]>, mine: (v: Item<K>) => boolean): Promise<void> {
    const fresh = await list(this.need());
    const m = new Map(this.state[key] as ReadonlyMap<string, Item<K>>);
    for (const [id, v] of m) if (mine(v)) m.delete(id);
    for (const v of fresh) m.set(v.id, v);
    this.set({ [key]: m });
  }

  private apply(e: Event): void {
    const k = e.kind;
    switch (k.case) {
      case "projectUpserted":
        return this.put("projects", k.value);
      case "projectRemoved":
        return this.drop("projects", k.value);
      case "worktreeUpserted":
        return this.put("worktrees", k.value);
      case "worktreeRemoved":
        return this.drop("worktrees", k.value);
      case "sessionUpserted":
        return this.put("sessions", k.value);
      case "sessionRemoved":
        return this.drop("sessions", k.value);
      case "agentUpserted":
        return this.put("agents", k.value);
      case "agentRemoved":
        return this.drop("agents", k.value);
    }
  }

  // --- state helpers ---

  private need(): AvenClient {
    const c = this.state.client;
    if (!c) throw new Error("Not connected to the daemon.");
    return c;
  }

  private put<K extends Keyed>(key: K, v: Item<K>): void {
    const m = new Map(this.state[key] as ReadonlyMap<string, Item<K>>);
    m.set(v.id, v);
    this.set({ [key]: m });
  }

  private drop(key: Keyed, id: string): void {
    if (!this.state[key].has(id)) return;
    const m = new Map(this.state[key] as ReadonlyMap<string, unknown>);
    m.delete(id);
    this.set({ [key]: m });
  }

  private setError(section: Section, msg: string): void {
    this.set({ errors: { ...this.state.errors, [section]: msg } });
  }

  private set(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch };
    this.subs.forEach((cb) => cb());
  }
}

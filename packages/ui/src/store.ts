import type {
  BrowserInstance,
  CloneFailure,
  CloneProgress,
  CoderStatus,
  CoderWorkspace,
  ListeningPort,
  PortForward,
  UrlOpenRequested,
  Agent,
  AgentKind,
  AgentSettings,
  AvenClient,
  CheckLog,
  Event,
  GetInfoResponse,
  GitHubStatus,
  Machine,
  Project,
  ProjectSetup,
  PullRequest,
  Session,
  SshConfigHost,
  Subscription,
  Dispatch,
  OrchestrationMessage,
  Interaction,
  Transfer,
  UsageSnapshot,
  Worktree,
  WorktreePullRequest,
} from "@aven/protocol";
import { describeError, isClosed, isUnimplemented } from "./errors.js";

export type Section =
  | "info"
  | "projects"
  | "worktrees"
  | "sessions"
  | "agents"
  | "agentKinds"
  | "agentSettings"
  | "events"
  | "github"
  | "prs"
  | "machines"
  | "transfers"
  | "ports"
  | "forwards"
  | "browsers"
  | "dispatches"
  | "messages"
  | "interactions";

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
  /** This machine's agent settings; null until fetched, and on a daemon without them. */
  agentSettings: AgentSettings | null;
  /** null until fetched. */
  github: GitHubStatus | null;
  /** PR tracking state by worktree id. */
  prs: ReadonlyMap<string, WorktreePullRequest>;
  /** Remote machines; only the host daemon's store lists them. */
  machines: ReadonlyMap<string, Machine>;
  /** File transfers between machines; host store only. */
  transfers: ReadonlyMap<string, Transfer>;
  /** Listening ports on this machine; null until listed. */
  ports: ListeningPort[] | null;
  /** Port forwards to remote machines; host store only. */
  forwards: ReadonlyMap<string, PortForward>;
  /** Machines whose new ports are forwarded automatically; host store only. */
  autoForward: ReadonlySet<string>;
  /** Headless browsers on this machine. */
  browsers: ReadonlyMap<string, BrowserInstance>;
  /** Chromium found on this machine ("" when none); null until listed. */
  browserExecutable: string | null;
  /** Workers agents started through `aven orchestration worker-start`, by dispatch id. */
  dispatches: ReadonlyMap<string, Dispatch>;
  /** Messages between coordinators and workers (the newest 200), by id. */
  messages: ReadonlyMap<string, OrchestrationMessage>;
  /** Who acted on which terminal, agent or dispatch (the project graph), oldest first, the newest 1,000. */
  interactions: readonly Interaction[];
  /** True once the first full list finished (successfully or not). */
  loaded: boolean;
  /** Last failure per section, cleared when that section loads again. */
  errors: Partial<Record<Section, string>>;
}

/** The sections kept as maps by id, and their item types. */
type Items = {
  projects: Project;
  worktrees: Worktree;
  sessions: Session;
  agents: Agent;
  machines: Machine;
  transfers: Transfer;
  forwards: PortForward;
  browsers: BrowserInstance;
  dispatches: Dispatch;
  messages: OrchestrationMessage;
};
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
  agentSettings: null,
  github: null,
  prs: new Map(),
  machines: new Map(),
  transfers: new Map(),
  ports: null,
  forwards: new Map(),
  autoForward: new Set(),
  browsers: new Map(),
  browserExecutable: null,
  dispatches: new Map(),
  messages: new Map(),
  interactions: [],
  loaded: false,
  errors: {},
};

export interface StoreOptions {
  /** Wait before re-listing after the events stream fails. */
  resyncDelayMs?: number;
  /** This store talks to the host daemon itself: list remote machines too. */
  host?: boolean;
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
  private urlSubs = new Set<(r: UrlOpenRequested) => void>();
  private usageSubs = new Set<(u: UsageSnapshot) => void>();

  constructor(opts: StoreOptions = {}) {
    this.resyncDelayMs = opts.resyncDelayMs ?? 1000;
    this.host = opts.host ?? false;
  }

  readonly host: boolean;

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
    this.urlSubs.clear();
    this.usageSubs.clear();
  }

  /** A session on this machine asked to open a URL (xdg-open, open, $BROWSER). */
  onUrlOpen(cb: (r: UrlOpenRequested) => void): () => void {
    this.urlSubs.add(cb);
    return () => this.urlSubs.delete(cb);
  }

  /** A CLI on this machine reported new subscription usage (the status bar). */
  onUsage(cb: (u: UsageSnapshot) => void): () => void {
    this.usageSubs.add(cb);
    return () => this.usageSubs.delete(cb);
  }

  // --- actions: call the daemon, then apply the result without waiting for its event ---

  /** Adds a folder; with initGit a folder outside any repository becomes one first (git init, empty commit). */
  async addProject(path: string, name = "", initGit = false): Promise<Project> {
    const p = await this.need().addProject({ path, name, initGit });
    return this.added(p);
  }

  /** Creates <parentDir or the projects folder>/<name> as a new repository and adds it (create_project). */
  async createProject(name: string, parentDir = ""): Promise<Project> {
    return this.added(await this.need().createProject({ name, parentDir }));
  }

  private async added(p: Project): Promise<Project> {
    this.put("projects", p);
    await this.reload("worktrees", (c) => c.listWorktrees(p.id), (w) => w.projectId === p.id).catch(() => {});
    return p;
  }

  /**
   * Clones a repository on this machine (clone_project). onProgress gets
   * git's phases; done resolves with the added project or the daemon's
   * failure, and rejects on an error frame. cancel() kills the clone.
   */
  cloneProject(
    req: { url: string; parentDir: string; name: string },
    onProgress: (p: CloneProgress) => void,
  ): { cancel: () => void; done: Promise<{ project: Project } | { failure: CloneFailure } | { cancelled: true }> } {
    const c = this.need();
    let result: { project: Project } | { failure: CloneFailure } | null = null;
    const sub = c.cloneProject(req, (e) => {
      if (e.kind.case === "progress") onProgress(e.kind.value);
      else if (e.kind.case === "project") result = { project: e.kind.value };
      else if (e.kind.case === "failure") result = { failure: e.kind.value };
    });
    const done = sub.done.then(async () => {
      const r = result as { project: Project } | { failure: CloneFailure } | null;
      if (r && "project" in r) {
        const p = r.project;
        this.put("projects", p);
        await this.reload("worktrees", (cl) => cl.listWorktrees(p.id), (w) => w.projectId === p.id).catch(() => {});
      }
      // No last event: the stream was cancelled.
      return r ?? { cancelled: true as const };
    });
    return {
      cancel: () => {
        sub.cancel();
      },
      done,
    };
  }

  /**
   * Creates a worktree and runs the project's setup script in it (the repo's
   * .aven/setup.sh, else the one stored in Aven); nothing runs when there is none.
   */
  async createWorktree(projectId: string, name: string, baseRef: string): Promise<Worktree> {
    const w = await this.need().createWorktree({ projectId, name, branch: name, baseRef, runSetup: true });
    this.put("worktrees", w);
    return w;
  }

  /** Which setup script new worktrees of the project run, and the marker files in its main checkout. */
  getProjectSetup(projectId: string): Promise<ProjectSetup> {
    return this.need().getProjectSetup(projectId);
  }

  /** Stores the project's setup script in Aven; "" removes it. */
  async setProjectSetupScript(projectId: string, script: string): Promise<ProjectSetup> {
    const r = await this.need().setProjectSetupScript(projectId, script);
    const p = this.state.projects.get(projectId);
    if (p) this.put("projects", { ...p, setupScript: r.storedScript });
    return r;
  }

  /** Starts an agent held back by its worktree's setup (running or failed) at once. */
  async startAgentNow(agentId: string): Promise<Agent> {
    const a = await this.need().startAgentNow(agentId);
    this.put("agents", a);
    return a;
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

  /** Restart or resume an ended agent; its new session replaces the ended one. */
  async restartAgent(agentId: string, resume: boolean): Promise<Agent> {
    const a = await this.need().restartAgent(agentId, resume);
    this.put("agents", a);
    const reload = a.worktreeId
      ? this.reload("sessions", (c) => c.listSessions(a.worktreeId), (s) => s.worktreeId === a.worktreeId)
      : this.reload("sessions", (c) => c.listSessions(), () => true);
    await reload.catch(() => {});
    return a;
  }

  /** Stops a worker an agent started; its dispatch becomes STOPPED. */
  async stopDispatch(dispatchId: string): Promise<void> {
    this.put("dispatches", await this.need().stopDispatch(dispatchId));
  }

  async stopAgent(agentId: string): Promise<void> {
    await this.need().stopAgent(agentId);
  }

  async writeSession(sessionId: string, data: Uint8Array): Promise<void> {
    await this.need().writeSession(sessionId, data);
  }

  // --- pull requests ---

  async refreshPullRequests(worktreeId: string): Promise<void> {
    const c = this.need();
    await c.refreshPullRequests({ worktreeId });
    const w = this.state.worktrees.get(worktreeId);
    // Results arrive as events; list too so it works without them.
    const items = await c.listPullRequests(w?.projectId ?? "");
    this.putPrs(items);
  }

  async createPullRequest(worktreeId: string, title: string, body: string, draft: boolean): Promise<PullRequest> {
    const pr = await this.need().createPullRequest({ worktreeId, title, body, draft });
    const w = this.state.worktrees.get(worktreeId);
    const prev = this.state.prs.get(worktreeId);
    this.putPrs([
      {
        ...(prev ?? { $typeName: "aven.v1.WorktreePullRequest", repo: "", error: "", fetchedAtUnixMs: 0n }),
        worktreeId,
        projectId: w?.projectId ?? prev?.projectId ?? "",
        branch: pr.headBranch || (w?.branch ?? ""),
        pullRequest: pr,
        error: "",
      },
    ]);
    return pr;
  }

  getCheckLog(worktreeId: string, checkName: string): Promise<CheckLog> {
    return this.need().getCheckLog({ worktreeId, checkName });
  }

  // --- machines (host store) ---

  async addMachine(name: string, host: string, user: string, port: number, connect: boolean): Promise<Machine> {
    const m = await this.need().addMachine({ name, target: { case: "ssh", value: { host, user, port } }, connect });
    this.put("machines", m);
    return m;
  }

  async connectMachine(id: string): Promise<void> {
    this.put("machines", await this.need().connectMachine(id));
  }

  async disconnectMachine(id: string): Promise<void> {
    await this.need().disconnectMachine(id, false);
  }

  async restartMachineDaemon(id: string): Promise<void> {
    this.put("machines", await this.need().restartMachineDaemon(id));
  }

  async removeMachine(id: string): Promise<void> {
    await this.need().removeMachine(id);
    this.drop("machines", id);
  }

  listSshConfigHosts(): Promise<SshConfigHost[]> {
    return this.need().listSshConfigHosts();
  }

  // --- transfers (host store) ---

  /** Copies srcPath on srcMachine to dstPath (the copy itself) on dstMachine; "" is the host. */
  async startTransfer(srcMachine: string, srcPath: string, dstMachine: string, dstPath: string): Promise<Transfer> {
    const t = await this.need().startTransfer({ srcMachine, srcPath, dstMachine, dstPath });
    // Progress events may already have moved it further; keep the newest.
    const prev = this.state.transfers.get(t.id);
    if (!prev || prev.updatedAtUnixMs <= t.updatedAtUnixMs) this.put("transfers", t);
    return t;
  }

  async cancelTransfer(id: string): Promise<void> {
    await this.need().cancelTransfer(id);
  }

  /** Drops finished transfers from view (the daemon keeps its own list). */
  clearFinishedTransfers(isFinished: (t: Transfer) => boolean): void {
    const m = new Map(this.state.transfers);
    for (const [id, t] of m) if (isFinished(t)) m.delete(id);
    this.set({ transfers: m });
  }

  // --- ports and forwards ---

  /**
   * Host store: forwards remoteHost:remotePort as seen from machineId to the
   * host. Idempotent per machine, host and port. localPort 0 takes the remote
   * port when free, else any; a given local port is used or the call fails
   * ("in use"). For an existing forward a new local port moves it there.
   */
  async startPortForward(machineId: string, remotePort: number, remoteHost = "", localPort = 0): Promise<PortForward> {
    const fw = await this.need().startPortForward({ machineId, remotePort, remoteHost, localPort });
    this.put("forwards", fw);
    return fw;
  }

  /**
   * Host store: a forward for a URL a machine asked to open. It is not saved
   * and listens on any free local port, never the one the machine named; an
   * existing forward of that port is reused. preferRemotePort: the user
   * opened the link (a terminal click), so the local port is the remote
   * port's number when free, else the next free one up.
   */
  async startTemporaryForward(machineId: string, remotePort: number, preferRemotePort = false): Promise<PortForward> {
    const fw = await this.need().startPortForward({ machineId, remotePort, temporary: true, preferRemotePort });
    this.put("forwards", fw);
    return fw;
  }

  async stopPortForward(id: string): Promise<void> {
    await this.need().stopPortForward(id);
    this.drop("forwards", id);
  }

  async setAutoForward(machineId: string, enabled: boolean): Promise<void> {
    await this.need().setAutoForward(machineId, enabled);
    const s = new Set(this.state.autoForward);
    if (enabled) s.add(machineId);
    else s.delete(machineId);
    this.set({ autoForward: s });
  }

  /** The forward of machineId:port to the host, if there is one. */
  forwardOf(machineId: string, port: number): PortForward | undefined {
    return [...this.state.forwards.values()].find(
      (f) => f.machineId === machineId && f.remotePort === port && (f.remoteHost === "" || isLoopback(f.remoteHost)),
    );
  }

  // --- headless browsers ---

  async startBrowser(worktreeId: string): Promise<BrowserInstance> {
    const b = await this.need().startBrowser({ worktreeId });
    this.put("browsers", b);
    return b;
  }

  async stopBrowser(id: string): Promise<void> {
    await this.need().stopBrowser(id);
  }

  // --- Coder (host store) ---

  getCoderStatus(): Promise<CoderStatus> {
    return this.need().getCoderStatus();
  }

  listCoderWorkspaces(): Promise<CoderWorkspace[]> {
    return this.need().listCoderWorkspaces();
  }

  startCoderWorkspace(ref: string): Promise<CoderWorkspace> {
    return this.need().startCoderWorkspace(ref);
  }

  stopCoderWorkspace(ref: string): Promise<CoderWorkspace> {
    return this.need().stopCoderWorkspace(ref);
  }

  /** Adds a Coder workspace ("owner/name") as a machine and connects to it. */
  async addCoderMachine(name: string, workspace: string, agent = ""): Promise<Machine> {
    const m = await this.need().addMachine({ name, target: { case: "coder", value: { workspace, agent } }, connect: true });
    this.put("machines", m);
    return m;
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
      // An older avend has no agent settings: it never skips prompts by itself.
      c.getAgentSettings().catch((e: unknown) => (isUnimplemented(e) ? null : Promise.reject(e))),
      c.getGitHubStatus(),
      c.listPullRequests(),
      this.host ? c.listMachines() : Promise.resolve([]),
      this.host ? c.listTransfers() : Promise.resolve([]),
      c.listPorts(),
      this.host ? c.listPortForwards() : Promise.resolve(null),
      c.listBrowsers(),
      // An older avend has no orchestration: no workers to show.
      orNone(() => c.listDispatches()),
      orNone(() => c.listOrchestrationMessages()),
      // An older avend keeps no interactions: the graph shows structure only.
      orNone(() => c.listInteractions()),
    ]);
    if (!current()) return;
    const [info, projects, worktrees, sessions, agents, kinds, agentSettings, github, prs, machines, transfers, ports, forwards, browsers, dispatches, messages, interactions] = results;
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
    take("agentSettings", agentSettings, (v) => (next.agentSettings = v));
    take("github", github, (v) => (next.github = v));
    take("prs", prs, (v) => (next.prs = new Map(v.map((p) => [p.worktreeId, p]))));
    take("machines", machines, (v) => (next.machines = byId(v)));
    take("transfers", transfers, (v) => (next.transfers = byId(v)));
    take("ports", ports, (v) => (next.ports = v));
    take("forwards", forwards, (v) => {
      next.forwards = byId(v?.forwards ?? []);
      next.autoForward = new Set(v?.autoForwardMachines ?? []);
    });
    take("browsers", browsers, (v) => {
      next.browsers = byId(v.browsers);
      next.browserExecutable = v.executable;
    });
    take("dispatches", dispatches, (v) => (next.dispatches = byId(v)));
    take("messages", messages, (v) => (next.messages = byId(v)));
    take("interactions", interactions, (v) => (next.interactions = v.slice(-MAX_INTERACTIONS)));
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
      case "agentSettingsChanged":
        return this.set({ agentSettings: k.value });
      case "pullRequestUpserted":
        return this.putPrs([k.value]);
      case "machineUpserted":
        return this.put("machines", k.value);
      case "machineRemoved":
        return this.drop("machines", k.value);
      case "transferUpserted":
        return this.put("transfers", k.value);
      case "dispatchUpserted":
        return this.put("dispatches", k.value);
      case "interaction":
        return this.set({ interactions: [...this.state.interactions, k.value].slice(-MAX_INTERACTIONS) });
      case "orchestrationMessageUpserted":
        return this.put("messages", k.value);
      case "portsChanged":
        return this.set({ ports: k.value.ports });
      case "portForwardUpserted":
        return this.put("forwards", k.value);
      case "portForwardRemoved":
        return this.drop("forwards", k.value);
      case "browserUpserted":
        return this.put("browsers", k.value);
      case "urlOpenRequested":
        for (const cb of this.urlSubs) cb(k.value);
        return;
      case "usageUpserted":
        for (const cb of this.usageSubs) cb(k.value);
        return;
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

  private putPrs(items: WorktreePullRequest[]): void {
    if (items.length === 0) return;
    const m = new Map(this.state.prs);
    for (const p of items) m.set(p.worktreeId, p);
    this.set({ prs: m });
  }

  private setError(section: Section, msg: string): void {
    this.set({ errors: { ...this.state.errors, [section]: msg } });
  }

  private set(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch };
    this.subs.forEach((cb) => cb());
  }
}

/** Interactions a store keeps (the daemon keeps 500 per project). */
const MAX_INTERACTIONS = 1000;

/** list(), or an empty list when the daemon (or a test double) has no such call. */
async function orNone<T>(list: () => Promise<T[]>): Promise<T[]> {
  try {
    return await list();
  } catch (e) {
    if (isUnimplemented(e) || e instanceof TypeError) return [];
    throw e;
  }
}

/** Hosts that mean "this machine" in a URL or a bind address. */
export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h === "::" || h.endsWith(".localhost");
}

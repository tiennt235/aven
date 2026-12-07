import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  AgentKindSchema,
  AgentSchema,
  AgentStatus,
  AvenClient,
  ClientFrameSchema,
  ErrorCode,
  ProjectSchema,
  ServerFrameSchema,
  SessionSchema,
  SessionState,
  WorktreeSchema,
  type Agent,
  type AgentKind,
  type ClientFrame,
  type Event,
  type Project,
  type Session,
  type Transport,
  type Worktree,
} from "@aven/protocol";
import type { Connection, ConnectionStatus } from "../connection.js";

type Reply = MessageInitShape<typeof ServerFrameSchema>;
type EventInit = MessageInitShape<typeof ServerFrameSchema>["body"] & { case: "event" };
type EventKind = NonNullable<EventInit["value"]>["kind"];

class Fail extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Output {
  chunks: { seq: bigint; data: Uint8Array }[];
  exitCode: number | null;
}

/** One client link to the fake daemon. */
class Conn implements Transport {
  readonly msgs = new Set<(d: Uint8Array) => void>();
  readonly closes = new Set<(r: string) => void>();
  /** Open streams on this link, by call id. */
  readonly streams = new Map<bigint, { kind: string; target?: string; stop?: () => void }>();
  closed = false;

  constructor(
    private readonly daemon: FakeDaemon,
    private readonly latencyMs: number,
  ) {}

  send(d: Uint8Array): void {
    if (this.closed) return;
    this.daemon.handle(this, fromBinary(ClientFrameSchema, d));
  }
  onMessage(cb: (d: Uint8Array) => void): () => void {
    this.msgs.add(cb);
    return () => this.msgs.delete(cb);
  }
  onClose(cb: (r: string) => void): () => void {
    this.closes.add(cb);
    return () => this.closes.delete(cb);
  }

  reply(f: Reply): void {
    if (this.closed) return;
    const bytes = toBinary(ServerFrameSchema, create(ServerFrameSchema, f));
    const deliver = () => !this.closed && this.msgs.forEach((cb) => cb(bytes));
    if (this.latencyMs > 0) setTimeout(deliver, this.latencyMs);
    else queueMicrotask(deliver);
  }

  drop(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.streams.clear();
    this.closes.forEach((cb) => cb(reason));
  }
}

export interface FakeDaemonOptions {
  /** Delay of every reply, to make the harness feel like a real link. */
  latencyMs?: number;
  /** Call names (ClientFrame cases, e.g. "listProjects") answered with UNIMPLEMENTED. */
  unimplemented?: Iterable<string>;
}

/**
 * An in-memory daemon behind the Transport interface. Frames are real
 * protobuf bytes in both directions, so the AvenClient and the UI run
 * exactly as they do against avend. Sessions echo what is written to them.
 */
export class FakeDaemon {
  readonly projects = new Map<string, Project>();
  readonly worktrees = new Map<string, Worktree>();
  readonly sessions = new Map<string, Session>();
  readonly agents = new Map<string, Agent>();
  kinds: AgentKind[] = [];
  readonly unimplemented: Set<string>;
  /** Every call received, by ClientFrame case, in order. */
  readonly calls: { call: string; value: unknown }[] = [];

  private readonly conns = new Set<Conn>();
  private readonly output = new Map<string, Output>();
  private nextId = 1;
  private seq = 0n;
  private readonly latencyMs: number;

  constructor(opts: FakeDaemonOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 0;
    this.unimplemented = new Set(opts.unimplemented ?? []);
  }

  /** Opens a new client link. */
  connect(): Conn {
    const c = new Conn(this, this.latencyMs);
    this.conns.add(c);
    return c;
  }

  callsOf(name: string): unknown[] {
    return this.calls.filter((c) => c.call === name).map((c) => c.value);
  }

  // --- state changes, each followed by an event like avend does ---

  addProject(p: MessageInitShape<typeof ProjectSchema> & { path: string }): Project {
    const name = p.name || p.path.split("/").filter(Boolean).pop() || "repo";
    const project = create(ProjectSchema, {
      id: this.id("prj"),
      defaultBaseBranch: "main",
      createdAtUnixMs: BigInt(Date.now()),
      ...p,
      name,
    });
    this.projects.set(project.id, project);
    this.emit({ case: "projectUpserted", value: project });
    this.addWorktree({ projectId: project.id, path: project.path, branch: project.defaultBaseBranch, isMain: true });
    return project;
  }

  addWorktree(w: MessageInitShape<typeof WorktreeSchema> & { projectId: string; path: string }): Worktree {
    const wt = create(WorktreeSchema, {
      id: this.id("wt"),
      headSha: "4c1d9e2a7b3f",
      createdAtUnixMs: BigInt(Date.now()),
      ...w,
    });
    this.worktrees.set(wt.id, wt);
    this.emit({ case: "worktreeUpserted", value: wt });
    return wt;
  }

  addSession(s: MessageInitShape<typeof SessionSchema> & { worktreeId: string }, scrollback = ""): Session {
    const wt = this.worktrees.get(s.worktreeId);
    const session = create(SessionSchema, {
      id: this.id("ses"),
      cwd: wt?.path ?? "/",
      argv: ["/bin/zsh"],
      title: "zsh",
      pid: 4000 + this.nextId,
      state: SessionState.RUNNING,
      cols: 80,
      rows: 24,
      createdAtUnixMs: BigInt(Date.now()),
      ...s,
    });
    this.sessions.set(session.id, session);
    this.output.set(session.id, { chunks: [], exitCode: null });
    if (scrollback) this.appendOutput(session.id, scrollback);
    this.emit({ case: "sessionUpserted", value: session });
    return session;
  }

  addAgent(a: MessageInitShape<typeof AgentSchema> & { worktreeId: string; kind: string }, scrollback = ""): Agent {
    const kind = this.kinds.find((k) => k.id === a.kind);
    const session = this.addSession(
      { worktreeId: a.worktreeId, argv: [kind?.command ?? a.kind], title: kind?.displayName ?? a.kind },
      scrollback,
    );
    const agent = create(AgentSchema, {
      id: this.id("agt"),
      sessionId: session.id,
      status: AgentStatus.STARTING,
      startedAtUnixMs: BigInt(Date.now()),
      updatedAtUnixMs: BigInt(Date.now()),
      ...a,
    });
    session.agentId = agent.id;
    this.agents.set(agent.id, agent);
    this.emit({ case: "sessionUpserted", value: session });
    this.emit({ case: "agentUpserted", value: agent });
    return agent;
  }

  setAgentStatus(id: string, status: AgentStatus, detail = ""): void {
    const a = this.agents.get(id);
    if (!a) return;
    const next = create(AgentSchema, { ...a, status, statusDetail: detail, updatedAtUnixMs: BigInt(Date.now()) });
    this.agents.set(id, next);
    this.emit({ case: "agentUpserted", value: next });
  }

  setKinds(kinds: MessageInitShape<typeof AgentKindSchema>[]): void {
    this.kinds = kinds.map((k) => create(AgentKindSchema, k));
  }

  /** Appends PTY output and sends it to every attached client. */
  appendOutput(sessionId: string, text: string | Uint8Array): void {
    const out = this.output.get(sessionId);
    if (!out) return;
    const data = typeof text === "string" ? new TextEncoder().encode(text) : text;
    const seq = ++this.seq;
    out.chunks.push({ seq, data });
    this.forStreams("attachSession", sessionId, (c, id) =>
      c.reply({ id, body: { case: "sessionOutput", value: { data, seq } } }),
    );
  }

  exitSession(sessionId: string, exitCode: number): void {
    const s = this.sessions.get(sessionId);
    const out = this.output.get(sessionId);
    if (!s || !out) return;
    out.exitCode = exitCode;
    const next = create(SessionSchema, { ...s, state: SessionState.EXITED, exitCode });
    this.sessions.set(sessionId, next);
    this.forStreams("attachSession", sessionId, (c, id) => {
      c.reply({ id, end: true, body: { case: "sessionOutput", value: { seq: this.seq, exited: true, exitCode } } });
      c.streams.delete(id);
    });
    this.emit({ case: "sessionUpserted", value: next });
  }

  /** Ends every watchEvents stream with an error, as avend does for slow subscribers. */
  failEvents(): void {
    this.forStreams("watchEvents", undefined, (c, id) => {
      c.reply({
        id,
        end: true,
        body: { case: "error", value: { code: ErrorCode.INTERNAL, message: "event stream fell behind; re-list and watch again" } },
      });
      c.streams.delete(id);
    });
  }

  /** Changes state without an event, like a missed one. */
  silently(fn: () => void): void {
    const saved = this.emit;
    this.emit = () => {};
    try {
      fn();
    } finally {
      this.emit = saved;
    }
  }

  emit(kind: EventKind): void {
    this.forStreams("watchEvents", undefined, (c, id) =>
      c.reply({ id, body: { case: "event", value: { kind } as Event } }),
    );
  }

  // --- wire ---

  handle(c: Conn, f: ClientFrame): void {
    const call = f.call.case;
    if (!call) return;
    this.calls.push({ call, value: f.call.value });
    if (call === "cancel") {
      const target = f.call.value.targetId;
      const s = c.streams.get(target);
      if (s) {
        c.streams.delete(target);
        c.reply({ id: target, end: true });
      }
      return;
    }
    if (this.unimplemented.has(call)) {
      return c.reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.UNIMPLEMENTED, message: `${call} is not implemented` } } });
    }
    try {
      const body = this.answer(c, f);
      if (body) c.reply({ id: f.id, end: true, body });
    } catch (e) {
      const code = e instanceof Fail ? e.code : ErrorCode.INTERNAL;
      c.reply({ id: f.id, end: true, body: { case: "error", value: { code, message: (e as Error).message } } });
    }
  }

  /** Returns the single reply body, or undefined for streams. */
  private answer(c: Conn, f: ClientFrame): Reply["body"] | undefined {
    const ok = { case: "ok" as const, value: {} };
    const x = f.call;
    switch (x.case) {
      case "getInfo":
        return {
          case: "getInfo",
          value: { version: "0.1.0-fake", protocolVersion: 1, hostname: "devbox", os: "linux", arch: "arm64", pid: 4242, startedAtUnixMs: BigInt(Date.now() - 3_600_000) },
        };
      case "watchHeartbeat":
        c.streams.set(f.id, { kind: "watchHeartbeat" });
        return undefined;
      case "watchEvents":
        c.streams.set(f.id, { kind: "watchEvents" });
        return undefined;
      case "listProjects":
        return { case: "projectList", value: { projects: [...this.projects.values()] } };
      case "addProject": {
        const path = x.value.path.trim();
        if (!path.startsWith("/")) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${path || "path"}: not an absolute path`);
        if ([...this.projects.values()].some((p) => p.path === path)) throw new Fail(ErrorCode.INVALID_ARGUMENT, "project already added");
        return { case: "project", value: this.addProject({ path, name: x.value.name }) };
      }
      case "removeProject":
        this.projects.delete(x.value.projectId);
        this.emit({ case: "projectRemoved", value: x.value.projectId });
        return ok;
      case "listWorktrees": {
        const pid = x.value.projectId;
        return { case: "worktreeList", value: { worktrees: [...this.worktrees.values()].filter((w) => !pid || w.projectId === pid) } };
      }
      case "createWorktree": {
        const p = this.projects.get(x.value.projectId);
        if (!p) throw new Fail(ErrorCode.NOT_FOUND, "project not found");
        const name = x.value.name.trim();
        if (!/^[\w.-]+$/.test(name)) throw new Fail(ErrorCode.INVALID_ARGUMENT, "name must be a plain directory name");
        const branch = x.value.branch || name;
        if ([...this.worktrees.values()].some((w) => w.branch === branch)) throw new Fail(ErrorCode.INVALID_ARGUMENT, `branch ${branch} already exists`);
        return { case: "worktree", value: this.addWorktree({ projectId: p.id, path: `/home/dev/aven/workspaces/${p.name}/${name}`, branch }) };
      }
      case "removeWorktree": {
        const w = this.worktrees.get(x.value.worktreeId);
        if (!w) throw new Fail(ErrorCode.NOT_FOUND, "worktree not found");
        if (w.isMain) throw new Fail(ErrorCode.INVALID_ARGUMENT, "cannot remove the main checkout");
        if (w.dirty && !x.value.force) throw new Fail(ErrorCode.INVALID_ARGUMENT, "worktree has uncommitted changes");
        this.worktrees.delete(w.id);
        this.emit({ case: "worktreeRemoved", value: w.id });
        return ok;
      }
      case "listSessions": {
        const wid = x.value.worktreeId;
        return { case: "sessionList", value: { sessions: [...this.sessions.values()].filter((s) => !wid || s.worktreeId === wid) } };
      }
      case "createSession": {
        const s = this.addSession({ worktreeId: x.value.worktreeId, cols: x.value.cols, rows: x.value.rows }, "$ ");
        return { case: "session", value: s };
      }
      case "attachSession": {
        const out = this.output.get(x.value.sessionId);
        if (!out) throw new Fail(ErrorCode.NOT_FOUND, "session not found");
        const after = x.value.afterSeq;
        const chunks = out.chunks.filter((ch) => ch.seq > after);
        const data = concat(chunks.map((ch) => ch.data));
        const seq = chunks.at(-1)?.seq ?? after;
        if (out.exitCode !== null) {
          c.reply({ id: f.id, end: true, body: { case: "sessionOutput", value: { data, seq, exited: true, exitCode: out.exitCode } } });
          return undefined;
        }
        c.streams.set(f.id, { kind: "attachSession", target: x.value.sessionId });
        c.reply({ id: f.id, body: { case: "sessionOutput", value: { data, seq } } });
        return undefined;
      }
      case "writeSession": {
        if (!this.output.has(x.value.sessionId)) throw new Fail(ErrorCode.NOT_FOUND, "session not found");
        // Echo like a cooked tty, with a prompt after each line.
        const text = new TextDecoder().decode(x.value.data).replace(/\r/g, "\r\n$ ");
        this.appendOutput(x.value.sessionId, text);
        return ok;
      }
      case "resizeSession": {
        const s = this.sessions.get(x.value.sessionId);
        if (!s) throw new Fail(ErrorCode.NOT_FOUND, "session not found");
        this.sessions.set(s.id, create(SessionSchema, { ...s, cols: x.value.cols, rows: x.value.rows }));
        return ok;
      }
      case "killSession": {
        const s = this.sessions.get(x.value.sessionId);
        if (!s) throw new Fail(ErrorCode.NOT_FOUND, "session not found");
        if (x.value.forget) {
          if (s.state !== SessionState.EXITED) throw new Fail(ErrorCode.INVALID_ARGUMENT, "session is still running");
          this.sessions.delete(s.id);
          this.output.delete(s.id);
          this.emit({ case: "sessionRemoved", value: s.id });
        } else {
          this.exitSession(s.id, 143);
        }
        return ok;
      }
      case "listAgentKinds":
        return { case: "agentKindList", value: { kinds: this.kinds } };
      case "listAgents": {
        const wid = x.value.worktreeId;
        return { case: "agentList", value: { agents: [...this.agents.values()].filter((a) => !wid || a.worktreeId === wid) } };
      }
      case "startAgent": {
        const kind = this.kinds.find((k) => k.id === x.value.kind);
        if (!kind) throw new Fail(ErrorCode.INVALID_ARGUMENT, `unknown agent kind ${x.value.kind}`);
        if (!kind.installed) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${kind.command} is not installed`);
        const a = this.addAgent({ worktreeId: x.value.worktreeId, kind: kind.id, prompt: x.value.prompt }, `${kind.displayName} starting…\r\n`);
        return { case: "agent", value: a };
      }
      case "stopAgent": {
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        this.exitSession(a.sessionId, 0);
        this.setAgentStatus(a.id, AgentStatus.DONE);
        return ok;
      }
      default:
        throw new Fail(ErrorCode.UNIMPLEMENTED, `${x.case} is not implemented`);
    }
  }

  private forStreams(kind: string, target: string | undefined, fn: (c: Conn, id: bigint) => void): void {
    for (const c of this.conns) {
      if (c.closed) continue;
      for (const [id, s] of [...c.streams]) {
        if (s.kind === kind && (target === undefined || s.target === target)) fn(c, id);
      }
    }
  }

  private id(prefix: string): string {
    return `${prefix}_${(this.nextId++).toString().padStart(4, "0")}`;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * A Connection to the fake daemon, like the desktop's bridge connection:
 * a fresh AvenClient on every (re)connect.
 */
export function fakeConnection(daemon: FakeDaemon) {
  let status: ConnectionStatus = { state: "connecting" };
  let link: Conn | null = null;
  const subs = new Set<(s: ConnectionStatus) => void>();
  const set = (s: ConnectionStatus) => {
    status = s;
    subs.forEach((cb) => cb(s));
  };
  const conn: Connection & { connect(): AvenClient; disconnect(reason?: string): void } = {
    current: () => status,
    subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)),
    connect() {
      link?.drop("reconnecting");
      link = daemon.connect();
      const client = new AvenClient(link);
      set({ state: "connected", client });
      return client;
    },
    disconnect(reason = "daemon went away") {
      link?.drop(reason);
      link = null;
      set({ state: "disconnected", reason });
    },
  };
  return conn;
}

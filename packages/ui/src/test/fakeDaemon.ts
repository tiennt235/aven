import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  BoardClosedBy,
  BoardItemKind,
  BoardItemSchema,
  BoardMergedSchema,
  BoardPriority,
  BoardSchema,
  type Board,
  type BoardItem,
  AgentPermission,
  AgentChatStateSchema,
  ChatMessageSchema,
  type AgentChatState,
  type ChatMessage,
  SkillSource,
  AgentKindSchema,
  AgentSettingsSchema,
  AgentSchema,
  AgentSetupWait,
  ProjectSetupSchema,
  SetupSource,
  WorktreeSetupSchema,
  WorktreeSetupState,
  AgentStatus,
  AvenClient,
  ClientFrameSchema,
  ErrorCode,
  ProjectSchema,
  ServerFrameSchema,
  SessionSchema,
  SessionState,
  SessionEndReason,
  WorktreeSchema,
  type Agent,
  type AgentKind,
  type ClientFrame,
  type Event,
  type Project,
  type Session,
  type Transport,
  type Worktree,
  ChecksState,
  GitHubStatusSchema,
  GitChangesSchema,
  WorktreeInfoSchema,
  MachineKind,
  MachineSchema,
  RemoteDaemonUpdateSchema,
  RemoteDaemonUpdateState,
  MachineState,
  PullRequestSchema,
  PullRequestState,
  WorktreePullRequestSchema,
  type GitHubStatus,
  type Machine,
  type PullRequest,
  type SshConfigHost,
  type WorktreePullRequest,
  FileKind,
  TransferSchema,
  TransferState,
  type Transfer,
  BrowserInstanceSchema,
  BrowserState,
  CoderStatusSchema,
  CoderWorkspaceSchema,
  CoderWorkspaceStatus,
  ListeningPortSchema,
  PortForwardSchema,
  PortForwardState,
  type BrowserInstance,
  type CoderStatus,
  type CoderWorkspace,
  type ListeningPort,
  type PortForward,
  AgentProfileSchema,
  RemoteAccessSchema,
  TelegramState,
  TelegramStatusSchema,
  TelegramUserSchema,
  type TelegramStatus,
  type AgentProfile,
  type Device,
  type RemoteAccess,
  VaultSchema,
  GraphNoteSchema,
  type DistillRequest,
  type GraphNote,
  type TranscriptMessage,
  type TranscriptSummary,
  type Vault,
  CloneFailureKind,
  type CloneEvent,
  type CloneFailure,
  type CloneEventSchema,
  MachineStatsSchema,
  UsageSettingsSchema,
  ChatCommandInfoSchema,
  ChatPanelSchema,
  TakenBackInput,
  type ChatPanel,
  UsageSnapshotSchema,
  type MachineStats,
  type UsageSnapshot,
  DispatchSchema,
  DispatchStatus,
  OrchestrationMessageSchema,
  InteractionSchema,
  type Interaction,
  OrchestrationSettingsSchema,
  AgentSkillTarget,
  AgentSkillsSchema,
  type Dispatch,
  type OrchestrationMessage,
  type OrchestrationSettings,
  type AgentSkills,
} from "@aven/protocol";
import { FakeFs, FsError, parent } from "./fakeFs.js";
import { AssistantFail, FakeAssistant, type Write } from "./fakeAssistant.js";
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

/** AgentKind.skip_permissions_flag per kind, as avend names them. */
const SKIP_FLAGS: Record<string, string> = { "claude-code": "--dangerously-skip-permissions", codex: "--dangerously-bypass-approvals-and-sandbox" };

/** One client link to the fake daemon. */
class Conn implements Transport {
  readonly msgs = new Set<(d: Uint8Array) => void>();
  readonly closes = new Set<(r: string) => void>();
  /** Open streams on this link, by call id. */
  readonly streams = new Map<bigint, { owner: FakeDaemon; kind: string; target?: string; stop?: () => void }>();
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
    for (const st of this.streams.values()) st.stop?.();
    this.streams.clear();
    this.closes.forEach((cb) => cb(reason));
  }
}

export interface FakeDaemonOptions {
  /** Delay of every reply, to make the harness feel like a real link. */
  latencyMs?: number;
  /** Call names (ClientFrame cases, e.g. "listProjects") answered with UNIMPLEMENTED. */
  unimplemented?: Iterable<string>;
  hostname?: string;
}

/**
 * An in-memory daemon behind the Transport interface. Frames are real
 * protobuf bytes in both directions, so the AvenClient and the UI run
 * exactly as they do against avend. Sessions echo what is written to them.
 */
export class FakeDaemon {
  readonly projects = new Map<string, Project>();
  /** list_branches per project id; default ["main"]. */
  readonly branches = new Map<string, string[]>();
  readonly worktrees = new Map<string, Worktree>();
  readonly sessions = new Map<string, Session>();
  readonly agents = new Map<string, Agent>();
  kinds: AgentKind[] = [];
  /** The machine's agent setting (get/set_agent_settings); the daemon's default is on. */
  skipPermissions = true;
  /** agent_settings.board_points; undefined answers as a daemon from before it. */
  boardPoints: boolean | undefined = true;
  boardAfterMinutes = 15;
  readonly unimplemented: Set<string>;
  /** Call names answered with INTERNAL, like a busy daemon's transient failure; delete one to let it succeed. */
  readonly failing = new Set<string>();
  /** Worker dispatches and orchestration messages (orchestration.proto). */
  readonly dispatches = new Map<string, Dispatch>();
  readonly messages = new Map<string, OrchestrationMessage>();
  orchestration: OrchestrationSettings = create(OrchestrationSettingsSchema, { allowAgentActions: true, minFreeMemoryBytes: BigInt(2 * 1024 ** 3), maxDepth: 2 });
  agentSkills: AgentSkills = create(AgentSkillsSchema, {
    targets: [
      { target: AgentSkillTarget.CLAUDE_CODE, paths: ["/home/dev/.claude/skills/aven/SKILL.md"] },
      { target: AgentSkillTarget.CODEX, paths: ["/home/dev/.codex/AGENTS.md"] },
    ],
  });
  /** Subscription usage per CLI (get_usage); set with setUsage. */
  readonly usage = new Map<string, UsageSnapshot>();
  /** Live usage settings (get/set_usage_settings). */
  readonly usageSettings = { liveClaude: false, liveCodex: false };
  /** What watch_machine_stats sends; null sends nothing. Set with setStats. */
  stats: MachineStats | null = create(MachineStatsSchema, {
    cpuPercent: 23,
    cpuCount: 8,
    loadAverage: [1.2, 0.9, 0.7],
    memUsedBytes: 6_550_000_000n,
    memTotalBytes: 17_179_869_184n,
    swapUsedBytes: 0n,
    swapTotalBytes: 2_147_483_648n,
    disks: [{ path: "/home/dev", usedBytes: 390_000_000_000n, totalBytes: 500_000_000_000n }],
    netRxBytesPerSec: 1_258_291,
    netTxBytesPerSec: 314_572,
  });
  /** Every call received, by ClientFrame case, in order. */
  readonly calls: { call: string; value: unknown }[] = [];
  /** git_path_status per root: relative path → porcelain code. Roots not set are not repositories. */
  readonly gitStatus = new Map<string, Record<string, string>>();
  /** git_changes per worktree id; unset: no changes. */
  readonly gitChanges = new Map<string, MessageInitShape<typeof GitChangesSchema>>();
  /** git_diff text by `${worktreeId}:${staged ? "staged" : "work"}:${path}`; unset: empty diff. */
  readonly gitDiffs = new Map<string, string>();
  /** read_git_file: `${worktreeId}:${rev}:${path}` → bytes (rev "" is the index). */
  readonly gitFiles = new Map<string, Uint8Array>();
  /** git_commit: set to fail the next commits with FAILED_PRECONDITION and this text (a hook's output). */
  commitError: string | null = null;
  /** Messages committed with git_commit, in order. */
  readonly commits: string[] = [];
  /** worktree_info per worktree id; unset: the worktree's branch and head, no upstream or remote. */
  readonly worktreeInfo = new Map<string, MessageInitShape<typeof WorktreeInfoSchema>>();
  /** get_project_setup: marker files per project id; unset: none. */
  readonly setupMarkers = new Map<string, string[]>();
  /** A committed .aven/setup.sh per project id (its contents); unset: none. */
  readonly repoSetup = new Map<string, string>();

  readonly conns = new Set<Conn>();
  private readonly output = new Map<string, Output>();
  private nextId = 1;
  private seq = 0n;
  private readonly latencyMs: number;
  readonly hostname: string;
  /** Where sessions without a worktree or cwd start, like avend's home directory. */
  homeDir = "/home/dev";

  // --- GitHub (M2) ---
  github: GitHubStatus = create(GitHubStatusSchema, { authenticated: true, login: "dev", source: "gh", logins: ["dev"] });
  /** PR tracking state by worktree id. */
  readonly prs = new Map<string, WorktreePullRequest>();
  /** Failed-check logs by check name. */
  readonly checkLogs = new Map<string, string>();

  // --- remote machines (M3), host daemon only ---
  readonly machines = new Map<string, Machine>();
  /** Machines whose avend restart_machine_daemon was asked for, in order. */
  readonly restarts: string[] = [];
  /** The daemon running on each machine, reached by frames with `machine` set. */
  readonly remotes = new Map<string, FakeDaemon>();
  sshHosts: SshConfigHost[] = [];
  /** Wait between CONNECTING and CONNECTED, so progress is visible. */
  connectDelayMs = 0;

  // --- files and transfers (M5) ---
  readonly fs = new FakeFs();
  /** Where openFilePreview serves pages, and which run of the daemon this is (a restart changes the URLs). */
  previewOrigin = "http://127.0.0.1:40999";
  previewRun = 1;
  readonly transfers = new Map<string, Transfer>();
  /** Bytes copied per transfer step, and the wait between steps. */
  transferChunk = 64 * 1024;
  transferStepMs = 0;

  // --- ports, forwards, URLs, browsers (M6) ---
  ports: ListeningPort[] = [];
  /** Host only: forwards to machines, and machines with auto-forward on. */
  readonly forwards = new Map<string, PortForward>();
  readonly autoForward = new Set<string>();
  private nextLocalPort = 41000;
  readonly browsers = new Map<string, BrowserInstance>();
  /** Chromium found on the machine; "" makes startBrowser fail like avend. */
  browserExecutable = "/usr/bin/chromium";
  private nextCdpPort = 9222;

  // --- Coder (M4), host only ---
  coder: CoderStatus = create(CoderStatusSchema, { authenticated: false, error: "not logged in: run `coder login <url>`" });
  readonly coderWorkspaces = new Map<string, CoderWorkspace>();

  // --- agent profiles (M7) and remote access (M9) ---
  readonly profiles = new Map<string, AgentProfile>();
  /** Agent memory files by agent name (get_agent_memory, set_agent_memory). */
  readonly memories = new Map<string, string>();
  /** ~/.aven/skills and ~/.claude/skills on this machine (list_skill_choices). */
  librarySkills: { name: string; description: string }[] = [];
  claudeSkills: { name: string; description: string }[] = [];
  /** What list_profile_templates answers; like the daemon's, never written. */
  profileTemplates: AgentProfile[] = [
    create(AgentProfileSchema, {
      name: "reviewer",
      kind: "claude-code",
      description: "Reviews the current branch's changes without editing files",
      permissionMode: "plan",
      systemPrompt: "You are a code reviewer.",
      initialPrompt: "Review the changes on this branch.",
    }),
    create(AgentProfileSchema, { name: "ci-fixer", kind: "claude-code", description: "Fixes a failing CI job from its log", systemPrompt: "You fix failing CI jobs." }),
  ];
  /** Settings › Telegram: no bot until a token is set (any well-formed one works). */
  telegram: TelegramStatus = create(TelegramStatusSchema, { state: TelegramState.OFF });
  /** How long a Telegram pairing code lasts (the harness shortens it to show an expired code). */
  telegramPairingMs = 5 * 60_000;
  private setTelegram(t: TelegramStatus) {
    this.telegram = t;
    this.emit({ case: "telegramUpdated", value: t });
  }
  /** What /start <code> in Telegram does: the user pairs. */
  telegramPair(name = "Tien", username = "tien") {
    this.setTelegram(create(TelegramStatusSchema, { ...this.telegram, privateChat: true, user: create(TelegramUserSchema, { id: 42n, name, username, pairedAtUnixMs: BigInt(Date.now()) }) }));
  }
  remoteAccess: RemoteAccess = create(RemoteAccessSchema, {
    interfaces: [
      { name: "en0", addresses: ["192.168.1.20"] },
      { name: "tailscale0", addresses: ["100.101.102.103"], isTailscale: true, tailscaleAddresses: ["100.101.102.103"] },
    ],
  });
  readonly devices = new Map<string, Device>();

  // --- knowledge (M8), host only ---
  readonly vaults = new Map<string, Vault>();
  readonly transcripts: { summary: TranscriptSummary; messages: TranscriptMessage[] }[] = [];
  /** get_vault_graph per vault id; get_vault_index answers from it too. */
  readonly vaultGraphs = new Map<string, GraphNote[]>();
  /** Answers distill; default: one note quoting the first text source. */
  distillDraft: (req: DistillRequest) => { notes: { path: string; markdown: string; appendToExisting?: boolean }[]; remarks: string } = (req) => {
    const text = req.sources.map((s) => (s.kind.case === "text" ? s.kind.value.text : "")).join("\n").trim();
    return { notes: [{ path: "inbox/terminal-notes.md", markdown: `# Terminal notes\n\n\`\`\`\n${text}\n\`\`\`\n` }], remarks: "" };
  };

  // --- add project: clone_project and the projects folder ---
  /** projects_dir as set; "" is the default (~/aven/projects). */
  projectsDir = "";
  /** Progress steps a clone reports, one per cloneStepMs, before it finishes. */
  cloneSteps: { phase: string; percent: number }[] = [
    { phase: "Receiving objects", percent: 0 },
    { phase: "Receiving objects", percent: 45 },
    { phase: "Receiving objects", percent: 100 },
    { phase: "Resolving deltas", percent: 100 },
  ];
  cloneStepMs = 0;
  /** Makes clones of a URL fail like avend: by URL substring. */
  cloneFailures = new Map<string, { kind: CloneFailureKind; message: string }>();
  /** Destination of the clone in progress, for tests. */
  cloning: string | null = null;

  // --- assistant (docs/specs/assistant.md), host only ---
  readonly assistant = new FakeAssistant();

  constructor(opts: FakeDaemonOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 0;
    this.hostname = opts.hostname ?? "devbox";
    this.unimplemented = new Set(opts.unimplemented ?? []);
    this.assistant.publish = (kind) => this.emit(kind);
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

  /** parentSessionId: the terminal that started it through `aven agent start` (Session.parent_session_id). */
  addAgent(a: MessageInitShape<typeof AgentSchema> & { worktreeId: string; kind: string }, scrollback = "", parentSessionId = ""): Agent {
    const kind = this.kinds.find((k) => k.id === a.kind);
    const session = this.addSession(
      {
        worktreeId: a.worktreeId,
        argv: [kind?.command ?? a.kind],
        title: kind?.displayName ?? a.kind,
        instant: a.instant ?? false,
        parentSessionId,
        ...(a.cwd ? { cwd: a.cwd } : {}),
      },
      scrollback,
    );
    const agent = create(AgentSchema, {
      id: this.id("agt"),
      sessionId: session.id,
      status: AgentStatus.STARTING,
      startedAtUnixMs: BigInt(Date.now()),
      updatedAtUnixMs: BigInt(Date.now()),
      // As avend says: Claude Code and Codex can resume a conversation.
      resumable: a.kind === "claude-code" || a.kind === "codex",
      ...a,
    });
    session.agentId = agent.id;
    this.agents.set(agent.id, agent);
    this.emit({ case: "sessionUpserted", value: session });
    this.emit({ case: "agentUpserted", value: agent });
    return agent;
  }

  /** As avend's create_worktree with run_setup: the repo's .aven/setup.sh, else the stored script, in a "setup" session. */
  startSetup(wt: Worktree): Worktree {
    const p = this.projects.get(wt.projectId);
    const repo = this.repoSetup.has(wt.projectId);
    const source = repo ? SetupSource.REPO : p?.setupScript ? SetupSource.STORED : SetupSource.NONE;
    let setup: MessageInitShape<typeof WorktreeSetupSchema> = { state: WorktreeSetupState.NONE, source };
    if (source !== SetupSource.NONE) {
      const s = this.addSession({ worktreeId: wt.id, argv: ["/bin/sh", repo ? `${wt.path}/.aven/setup.sh` : "-c"], title: "setup" }, "Installing dependencies…\r\n");
      setup = { state: WorktreeSetupState.RUNNING, source, sessionId: s.id };
    }
    const next = create(WorktreeSchema, { ...wt, setup: create(WorktreeSetupSchema, setup) });
    this.worktrees.set(wt.id, next);
    this.emit({ case: "worktreeUpserted", value: next });
    return next;
  }

  /** Ends a worktree's running setup: agents waiting for it start (exit 0) or fail. */
  finishSetup(worktreeId: string, exitCode: number): void {
    const wt = this.worktrees.get(worktreeId);
    if (!wt?.setup) return;
    this.exitSession(wt.setup.sessionId, exitCode);
    const next = create(WorktreeSchema, {
      ...wt,
      setup: create(WorktreeSetupSchema, { ...wt.setup, state: exitCode === 0 ? WorktreeSetupState.SUCCEEDED : WorktreeSetupState.FAILED, exitCode }),
    });
    this.worktrees.set(wt.id, next);
    this.emit({ case: "worktreeUpserted", value: next });
    for (const a of [...this.agents.values()]) {
      if (a.worktreeId !== worktreeId || a.setupWait !== AgentSetupWait.WAITING) continue;
      if (exitCode === 0) this.launchWaiting(a);
      else {
        const failed = create(AgentSchema, { ...a, setupWait: AgentSetupWait.FAILED, status: AgentStatus.ERROR, statusDetail: `Setup failed (exit code ${exitCode}); not started` });
        this.agents.set(a.id, failed);
        this.emit({ case: "agentUpserted", value: failed });
      }
    }
  }

  private launchWaiting(a: Agent): Agent {
    const kind = this.kinds.find((k) => k.id === a.kind);
    const session = this.addSession({ worktreeId: a.worktreeId, argv: [kind?.command ?? a.kind], title: kind?.displayName ?? a.kind, agentId: a.id }, `${kind?.displayName ?? a.kind} starting…\r\n`);
    const next = create(AgentSchema, { ...a, sessionId: session.id, setupWait: AgentSetupWait.UNSPECIFIED, status: AgentStatus.STARTING, statusDetail: "" });
    this.agents.set(a.id, next);
    this.emit({ case: "agentUpserted", value: next });
    return next;
  }

  private projectSetup(projectId: string): MessageInitShape<typeof ProjectSetupSchema> {
    const p = this.projects.get(projectId);
    if (!p) throw new Fail(ErrorCode.NOT_FOUND, `project "${projectId}" not found`);
    const repo = this.repoSetup.get(projectId);
    return {
      projectId,
      source: repo !== undefined ? SetupSource.REPO : p.setupScript ? SetupSource.STORED : SetupSource.NONE,
      repoScript: repo ?? "",
      storedScript: p.setupScript,
      markers: this.setupMarkers.get(projectId) ?? [],
    };
  }

  setAgentStatus(id: string, status: AgentStatus, detail = "", more: Partial<Pick<Agent, "runningSubagents" | "title" | "lastMessage" | "endedOnPurpose">> = {}): void {
    const a = this.agents.get(id);
    if (!a) return;
    const next = create(AgentSchema, { ...a, status, statusDetail: detail, ...more, updatedAtUnixMs: BigInt(Date.now()) });
    this.agents.set(id, next);
    this.emit({ case: "agentUpserted", value: next });
  }

  /**
   * Claude Code and Codex name their skip-permissions flag, as avend does, unless the kind says otherwise; the
   * agent CLIs list the permissions avend's kindPermissions gives them (auto only for an installed Claude Code).
   */
  setKinds(kinds: MessageInitShape<typeof AgentKindSchema>[]): void {
    const perms = (id: string, installed: boolean) =>
      id === "shell" ? [] : [AgentPermission.ASK, AgentPermission.ACCEPT_EDITS, ...(id === "claude-code" && installed ? [AgentPermission.AUTO] : []), AgentPermission.FULL];
    this.kinds = kinds.map((k) => create(AgentKindSchema, { skipPermissionsFlag: SKIP_FLAGS[k.id ?? ""] ?? "", permissions: perms(k.id ?? "", k.installed ?? false), ...k }));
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

  /** Ends a session the way a deliberate close or stop does (`aven terminal close`, the app's Stop): ended_by CLOSED, then forgotten. */
  closeSession(sessionId: string, exitCode = 129): void {
    this.exitSession(sessionId, exitCode, SessionEndReason.CLOSED);
  }

  /** Another agent stops this one (`aven agent stop`): who and when is recorded and the ended session stays. */
  stopAgentBy(agentId: string, byAgentId: string): void {
    const a = this.agents.get(agentId)!;
    this.agents.set(a.id, create(AgentSchema, { ...a, stoppedByAgentId: byAgentId, stoppedAtUnixMs: BigInt(Date.now()) }));
    this.exitSession(a.sessionId, 129, SessionEndReason.CLOSED, true);
    this.setAgentStatus(a.id, AgentStatus.DONE, "stopped", { endedOnPurpose: true });
  }

  exitSession(sessionId: string, exitCode: number, endedBy = SessionEndReason.EXITED, kept = false): void {
    const s = this.sessions.get(sessionId);
    const out = this.output.get(sessionId);
    if (!s || !out) return;
    out.exitCode = exitCode;
    const next = create(SessionSchema, { ...s, state: SessionState.EXITED, exitCode, endedBy });
    this.sessions.set(sessionId, next);
    this.forStreams("attachSession", sessionId, (c, id) => {
      c.reply({ id, end: true, body: { case: "sessionOutput", value: { seq: this.seq, exited: true, exitCode } } });
      c.streams.delete(id);
    });
    this.emit({ case: "sessionUpserted", value: next });
    // Like avend: a session closed on purpose, or one that closes by itself after a clean exit, is forgotten.
    if (kept) return;
    if (endedBy === SessionEndReason.CLOSED || (next.autoClose && exitCode === 0)) setTimeout(() => this.forgetSession(sessionId), 0);
  }

  /** Drops a session, as avend does when it forgets one (session_removed). */
  forgetSession(sessionId: string): void {
    if (!this.sessions.delete(sessionId)) return;
    this.output.delete(sessionId);
    this.emit({ case: "sessionRemoved", value: sessionId });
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

  /** Records a CLI's usage on this machine and announces it (usage_upserted). */
  setUsage(init: MessageInitShape<typeof UsageSnapshotSchema>): UsageSnapshot {
    const snap = create(UsageSnapshotSchema, init);
    this.usage.set(snap.cli, snap);
    this.emit({ case: "usageUpserted", value: snap });
    return snap;
  }

  /** Agent chats (watch_agent_chat) by agent id: what the daemon would read from each transcript. */
  readonly chats = new Map<string, { messages: ChatMessage[]; state: AgentChatState }>();
  /** Chat image bytes by "agentId/index/part" (readChatImage). */
  readonly chatImages = new Map<string, Uint8Array>();
  attachSeq = 0;
  /** When set, sendAgentChat and setAgentChatMode fail with it. */
  chatFail = "";
  /** read_agent_shell: each background shell's output, by shell id. */
  readonly shellOutputs = new Map<string, string>();
  /** When set, stop_agent_shell fails with it. */
  shellFail = "";
  /** The slash commands list_chat_commands answers, for every agent. */
  chatCommands: MessageInitShape<typeof ChatCommandInfoSchema>[] = [];
  /** run_agent_chat_panel: the text each command's panel copies ("/usage" → text); a missing one gets a stand-in. */
  panelTexts: Record<string, string> = {};
  /** When set, run_agent_chat_panel fails with it. */
  panelFail = "";
  /** When set, run_agent_chat_panel answers once it resolves (to see the "Reading…" row). */
  panelGate: Promise<void> | null = null;
  /** Panels copied per agent, sent with watch_agent_chat. */
  readonly chatPanels = new Map<string, ChatPanel[]>();

  /**
   * Sets an agent's chat and sends the change to every watch_agent_chat stream of it: the messages given (merged by
   * index) and the state when given. `replace` starts a new transcript.
   */
  setChat(agentId: string, upd: { messages?: MessageInitShape<typeof ChatMessageSchema>[]; state?: MessageInitShape<typeof AgentChatStateSchema>; replace?: boolean }): void {
    const cur = this.chats.get(agentId) ?? { messages: [], state: create(AgentChatStateSchema, { agentId }) };
    const msgs = (upd.messages ?? []).map((m) => create(ChatMessageSchema, m));
    const byIndex = new Map((upd.replace ? [] : cur.messages).map((m) => [m.index, m]));
    for (const m of msgs) byIndex.set(m.index, m);
    const next = { messages: [...byIndex.values()].sort((a, b) => a.index - b.index), state: upd.state ? create(AgentChatStateSchema, { agentId, ...upd.state }) : cur.state };
    this.chats.set(agentId, next);
    const frame = { messages: upd.replace ? next.messages : msgs, replace: upd.replace ?? false, total: next.messages.length, state: upd.state ? next.state : undefined };
    this.forStreams("watchAgentChat", agentId, (c, id) => c.reply({ id, body: { case: "agentChat", value: frame } }));
  }

  /** Replaces the machine's stats and sends them to every watch_machine_stats stream. */
  setStats(init: MessageInitShape<typeof MachineStatsSchema> | null): void {
    this.stats = init ? create(MachineStatsSchema, init) : null;
    const stats = this.stats;
    if (!stats) return;
    this.forStreams("watchMachineStats", undefined, (c, id) => c.reply({ id, body: { case: "machineStats", value: stats } }));
  }

  addDispatch(d: MessageInitShape<typeof DispatchSchema>): Dispatch {
    const v = create(DispatchSchema, { id: `dsp_${this.dispatches.size + 1}`, status: DispatchStatus.RUNNING, depth: 1, ...d });
    this.dispatches.set(v.id, v);
    this.emit({ case: "dispatchUpserted", value: v });
    return v;
  }

  /** Interactions for the project graph, oldest first (list_interactions). */
  readonly interactions: Interaction[] = [];

  addInteraction(i: MessageInitShape<typeof InteractionSchema>): Interaction {
    const v = create(InteractionSchema, { id: `int_${this.interactions.length + 1}`, atUnixMs: BigInt(Date.now()), ...i });
    this.interactions.push(v);
    this.emit({ case: "interaction", value: v });
    return v;
  }

  addMessage(m: MessageInitShape<typeof OrchestrationMessageSchema>): OrchestrationMessage {
    const v = create(OrchestrationMessageSchema, { id: `msg_${this.messages.size + 1}`, createdAtUnixMs: BigInt(Date.now()), ...m });
    this.messages.set(v.id, v);
    this.emit({ case: "orchestrationMessageUpserted", value: v });
    return v;
  }

  // --- boards (board/) ---
  readonly boardColumns = new Map<string, { id: string; name: string }[]>();
  readonly boardItems = new Map<string, BoardItem>();

  /** One project's board as the daemon answers it. */
  board(projectId: string): Board {
    const done = [...this.boardItems.values()].filter((i) => i.projectId === projectId && i.closedAtUnixMs > 0n).length;
    return create(BoardSchema, { projectId, columns: this.boardColumns.get(projectId) ?? [], doneCount: done });
  }

  addBoardItem(i: MessageInitShape<typeof BoardItemSchema> & { title: string }): BoardItem {
    const now = BigInt(Date.now());
    return this.putBoardItem(
      create(BoardItemSchema, { id: `itm_${++this.nextBoardId}`, kind: BoardItemKind.ACTION, priority: BoardPriority.P2, createdAtUnixMs: now, updatedAtUnixMs: now, ...i }),
    );
  }
  private nextBoardId = 0;

  private putBoardItem(i: BoardItem): BoardItem {
    this.boardItems.set(i.id, i);
    this.emit({ case: "boardItemUpserted", value: i });
    if (i.closedAtUnixMs > 0n) this.emit({ case: "boardUpserted", value: this.board(i.projectId) });
    return i;
  }

  private boardItem(id: string): BoardItem {
    const i = this.boardItems.get(id);
    if (!i) throw new Fail(ErrorCode.NOT_FOUND, "no such board item");
    return i;
  }

  private closeBoard(i: BoardItem, resolution: string): BoardItem {
    return this.putBoardItem(create(BoardItemSchema, { ...i, closedAtUnixMs: BigInt(Date.now()), closedBy: BoardClosedBy.USER, resolution: resolution || i.answer }));
  }

  private saveColumns(projectId: string, columns: { id: string; name: string }[]): Board {
    this.boardColumns.set(projectId, columns);
    const b = this.board(projectId);
    this.emit({ case: "boardUpserted", value: b });
    return b;
  }

  emit(kind: EventKind): void {
    this.forStreams("watchEvents", undefined, (c, id) =>
      c.reply({ id, body: { case: "event", value: { kind } as Event } }),
    );
  }

  /** Sets (or clears, with null) the PR of a worktree's branch and announces it. */
  setPr(worktreeId: string, pr: MessageInitShape<typeof PullRequestSchema> | null, error = ""): PullRequest {
    const w = this.worktrees.get(worktreeId);
    const project = w ? this.projects.get(w.projectId) : undefined;
    const value = pr ? create(PullRequestSchema, { updatedAtUnixMs: BigInt(Date.now()), ...pr }) : undefined;
    const entry = create(WorktreePullRequestSchema, {
      worktreeId,
      projectId: w?.projectId ?? "",
      repo: `dev/${project?.name ?? "repo"}`,
      branch: w?.branch ?? "",
      pullRequest: value,
      error,
      fetchedAtUnixMs: BigInt(Date.now()),
    });
    this.prs.set(worktreeId, entry);
    this.emit({ case: "pullRequestUpserted", value: entry });
    return value ?? create(PullRequestSchema);
  }

  /** Registers a machine; its daemon is `remote` (a fresh empty one by default). */
  addMachine(m: MessageInitShape<typeof MachineSchema> & { name: string }, remote?: FakeDaemon): Machine {
    const machine = create(MachineSchema, {
      id: this.id("mch"),
      kind: MachineKind.SSH,
      state: MachineState.DISCONNECTED,
      createdAtUnixMs: BigInt(Date.now()),
      ...m,
    });
    this.machines.set(machine.id, machine);
    this.remotes.set(machine.id, remote ?? new FakeDaemon({ latencyMs: this.latencyMs, hostname: machine.name }));
    this.emit({ case: "machineUpserted", value: machine });
    return machine;
  }

  setMachineState(id: string, state: MachineState, detail = ""): void {
    const m = this.machines.get(id);
    if (!m) return;
    const remote = this.remotes.get(id);
    const connected = state === MachineState.CONNECTED;
    const next = create(MachineSchema, {
      ...m,
      state,
      stateDetail: detail,
      os: connected ? "linux" : m.os,
      arch: connected ? "amd64" : m.arch,
      daemonVersion: connected ? m.daemonVersion || "0.1.0-fake" : m.daemonVersion,
      daemonUpdate: connected ? m.daemonUpdate : undefined,
    });
    this.machines.set(id, next);
    if (!connected && remote) remote.dropForwarded("machine disconnected");
    this.emit({ case: "machineUpserted", value: next });
  }

  /** Sets the machine's avend version and how it moves to the host's (undefined: nothing to say). */
  setMachineUpdate(id: string, daemonVersion: string, update?: MessageInitShape<typeof RemoteDaemonUpdateSchema>): void {
    const m = this.machines.get(id);
    if (!m) return;
    const next = create(MachineSchema, { ...m, daemonVersion, daemonUpdate: update ? create(RemoteDaemonUpdateSchema, update) : undefined });
    this.machines.set(id, next);
    this.emit({ case: "machineUpserted", value: next });
  }

  connectMachine(id: string): void {
    this.setMachineState(id, MachineState.CONNECTING, "uploading avend");
    const done = () => this.machines.get(id)?.state === MachineState.CONNECTING && this.setMachineState(id, MachineState.CONNECTED);
    if (this.connectDelayMs > 0) setTimeout(done, this.connectDelayMs);
    else done();
  }

  disconnectMachine(id: string): void {
    this.setMachineState(id, MachineState.DISCONNECTED);
  }

  /** Ends every stream this (remote) daemon serves, as when the host loses it. */
  dropForwarded(reason: string): void {
    for (const c of this.conns) {
      for (const [id, s] of [...c.streams]) {
        if (s.owner !== this) continue;
        s.stop?.();
        c.streams.delete(id);
        c.reply({ id, end: true, body: { case: "error", value: { code: ErrorCode.INTERNAL, message: reason } } });
      }
    }
  }

  /** The daemon of a machine id ("" is this one); throws when it is not reachable. */
  daemonFor(machine: string): FakeDaemon {
    if (!machine) return this;
    const m = this.machines.get(machine);
    const d = this.remotes.get(machine);
    if (!m || !d) throw new Fail(ErrorCode.NOT_FOUND, `machine ${machine} not found`);
    if (m.state !== MachineState.CONNECTED) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${m.name} is not connected`);
    return d;
  }

  updateTransfer(id: string, patch: Partial<Transfer>): Transfer {
    const t = create(TransferSchema, { ...this.transfers.get(id)!, ...patch, updatedAtUnixMs: BigInt(Date.now()) });
    this.transfers.set(id, t);
    this.emit({ case: "transferUpserted", value: t });
    return t;
  }

  /** Copies in steps of transferChunk bytes, announcing progress like avend does. */
  startTransfer(req: { srcMachine: string; srcPath: string; dstMachine: string; dstPath: string; overwrite: boolean }): Transfer {
    const src = this.daemonFor(req.srcMachine);
    const dst = this.daemonFor(req.dstMachine);
    const id = this.id("xfr");
    const now = BigInt(Date.now());
    const t = create(TransferSchema, { id, ...req, state: TransferState.QUEUED, startedAtUnixMs: now, updatedAtUnixMs: now });
    this.transfers.set(id, t);
    this.emit({ case: "transferUpserted", value: t });

    const live = () => this.transfers.get(id)?.state === TransferState.RUNNING;
    setTimeout(() => {
      if (this.transfers.get(id)?.state !== TransferState.QUEUED) return;
      let items: ReturnType<FakeFs["walk"]>;
      try {
        items = src.fs.walk(req.srcPath);
        if (dst.fs.exists(req.dstPath) && !req.overwrite) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${req.dstPath}: already exists`);
      } catch (e) {
        this.updateTransfer(id, { state: TransferState.FAILED, error: (e as Error).message });
        return;
      }
      const files = items.filter((i) => i.kind === FileKind.FILE);
      const total = files.reduce((n, f) => n + f.data.length, 0);
      let done = 0;
      let filesDone = 0;
      let fileIdx = 0;
      let inFile = 0;
      this.updateTransfer(id, { state: TransferState.RUNNING, bytesTotal: BigInt(total), filesTotal: files.length });
      const step = () => {
        if (!live()) return;
        let budget = this.transferChunk;
        while (budget > 0 && fileIdx < files.length) {
          const f = files[fileIdx]!;
          const n = Math.min(budget, f.data.length - inFile);
          inFile += n;
          done += n;
          budget -= n;
          if (inFile >= f.data.length) {
            fileIdx++;
            filesDone++;
            inFile = 0;
          }
        }
        if (fileIdx < files.length) {
          this.updateTransfer(id, { bytesDone: BigInt(done), filesDone });
          setTimeout(step, this.transferStepMs);
          return;
        }
        try {
          dst.fs.mkdirp(parent(dst.fs.resolve(req.dstPath)));
          if (items.length === 1 && items[0]!.rel === "") dst.fs.put(req.dstPath, items[0]!.data);
          else {
            dst.fs.mkdirp(req.dstPath);
            for (const i of items) {
              if (i.kind === FileKind.DIR) dst.fs.mkdirp(req.dstPath + i.rel);
              else dst.fs.put(req.dstPath + i.rel, i.data);
            }
          }
          this.updateTransfer(id, { state: TransferState.DONE, bytesDone: BigInt(done), filesDone });
        } catch (e) {
          this.updateTransfer(id, { state: TransferState.FAILED, error: (e as Error).message });
        }
      };
      setTimeout(step, this.transferStepMs);
    }, 0);
    return t;
  }

  /** Replaces this machine's listening ports and announces the full list. */
  setPorts(ports: MessageInitShape<typeof ListeningPortSchema>[]): void {
    this.ports = ports.map((p) => create(ListeningPortSchema, p));
    this.emit({ case: "portsChanged", value: { ports: this.ports } });
  }

  /** Local ports something else holds: a forward asking for one fails "in use". */
  readonly busyLocalPorts = new Set<number>();

  /**
   * Host: forwards machine:port to a local port (idempotent per machine, host
   * and port). Like avend: a given local port is used or fails "in use", and
   * a new local port for an existing forward moves it (same id).
   */
  startPortForward(machineId: string, remotePort: number, remoteHost = "127.0.0.1", auto = false, localPort = 0): PortForward {
    if (!machineId) throw new Fail(ErrorCode.INVALID_ARGUMENT, "machine_id is required (the host needs no forward)");
    if (!remotePort || remotePort > 65535 || localPort > 65535) throw new Fail(ErrorCode.INVALID_ARGUMENT, "invalid port");
    const host = remoteHost.trim() || "127.0.0.1";
    if (/:\/\/|\s|[/?#@]/.test(host)) throw new Fail(ErrorCode.INVALID_ARGUMENT, `remote_host "${host}" is not a hostname: give a hostname or IP address, such as 127.0.0.1 or db.internal`);
    this.daemonFor(machineId);
    const prev = [...this.forwards.values()].find((f) => f.machineId === machineId && f.remotePort === remotePort && f.remoteHost === host);
    if (prev && (!localPort || localPort === prev.localPort)) return prev;
    const taken = (p: number) => this.busyLocalPorts.has(p) || [...this.forwards.values()].some((f) => f.localPort === p);
    if (localPort && taken(localPort)) throw new Fail(ErrorCode.ALREADY_EXISTS, `local port ${localPort} is in use`);
    if (!localPort) {
      localPort = this.nextLocalPort++;
      while (taken(localPort)) localPort = this.nextLocalPort++;
    }
    const fw = create(PortForwardSchema, {
      id: prev?.id ?? this.id("fwd"),
      machineId,
      remoteHost: host,
      remotePort,
      localPort,
      state: PortForwardState.ACTIVE,
      auto: prev ? false : auto,
      localUrl: `http://127.0.0.1:${localPort}`,
    });
    this.forwards.set(fw.id, fw);
    this.emit({ case: "portForwardUpserted", value: fw });
    return fw;
  }

  updateForward(id: string, patch: Partial<PortForward>): void {
    const fw = create(PortForwardSchema, { ...this.forwards.get(id)!, ...patch });
    this.forwards.set(id, fw);
    this.emit({ case: "portForwardUpserted", value: fw });
  }

  /** A session ran `xdg-open url` (avend open): announce it like avend does. */
  requestUrl(url: string, sessionId = ""): void {
    this.emit({ case: "urlOpenRequested", value: { url, sessionId, atUnixMs: BigInt(Date.now()) } });
  }

  startBrowser(worktreeId: string): BrowserInstance {
    if (!this.browserExecutable) throw new Fail(ErrorCode.INVALID_ARGUMENT, "no Chrome or Chromium found on this machine");
    const port = this.nextCdpPort++;
    const id = this.id("brw");
    const b = create(BrowserInstanceSchema, {
      id,
      state: BrowserState.RUNNING,
      cdpPort: port,
      browserWsUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}`,
      executable: this.browserExecutable,
      worktreeId,
    });
    this.browsers.set(id, b);
    this.emit({ case: "browserUpserted", value: b });
    return b;
  }

  addCoderWorkspace(w: MessageInitShape<typeof CoderWorkspaceSchema> & { name: string }): CoderWorkspace {
    const ws = create(CoderWorkspaceSchema, { id: this.id("cws"), owner: "dev", agents: ["main"], ...w });
    this.coderWorkspaces.set(ws.id, ws);
    return ws;
  }

  private coderWorkspace(ref: string): CoderWorkspace {
    const ws = [...this.coderWorkspaces.values()].find((w) => w.name === ref || `${w.owner}/${w.name}` === ref);
    if (!ws) throw new Fail(ErrorCode.NOT_FOUND, `workspace ${ref} not found`);
    return ws;
  }

  private needCoder(): void {
    if (!this.coder.authenticated) throw new Fail(ErrorCode.INVALID_ARGUMENT, "not logged in to Coder: run `coder login <url>`");
  }

  addProfile(p: MessageInitShape<typeof AgentProfileSchema> & { name: string }): AgentProfile {
    const prof = create(AgentProfileSchema, { kind: "claude-code", path: `/home/dev/.aven/profiles/${p.name}.yaml`, memoryPath: `/home/dev/.aven/profiles/memory/${p.name}/MEMORY.md`, ...p });
    this.profiles.set(prof.name, prof);
    this.fs.put(prof.path, `name: ${prof.name}\nkind: ${prof.kind}\n${prof.model ? `model: ${prof.model}\n` : ""}${prof.description ? `description: ${prof.description}\n` : ""}`);
    return prof;
  }

  addVault(v: MessageInitShape<typeof VaultSchema> & { name: string }): Vault {
    const vault = create(VaultSchema, { id: this.id("vlt"), path: `/home/dev/.aven/vaults/${v.name}`, inboxFolder: "inbox", ...v });
    this.vaults.set(vault.id, vault);
    this.emit({ case: "vaultUpserted", value: vault });
    return vault;
  }

  /** Sets a vault's notes and links (get_vault_graph and get_vault_index) and its note count. */
  setVaultGraph(vaultId: string, notes: MessageInitShape<typeof GraphNoteSchema>[]): void {
    const graph = notes.map((n) => create(GraphNoteSchema, n));
    this.vaultGraphs.set(vaultId, graph);
    const v = this.vaults.get(vaultId);
    if (v) this.vaults.set(vaultId, create(VaultSchema, { ...v, noteCount: graph.length }));
  }

  /** get_github_avatar answers: lowercased owner → image bytes; others are not found. */
  avatars = new Map<string, Uint8Array>();

  projectSettings() {
    const dir = this.projectsDir || "~/aven/projects";
    return { projectsDir: dir, projectsDirPath: this.fs.resolve(dir), defaultProjectsDir: "~/aven/projects" };
  }

  /** clone_project like avend: Starting, git's phases, then a project or a failure; cancel removes the clone. */
  private clone(c: Conn, id: bigint, req: { url: string; parentDir: string; name: string }): void {
    const url = req.url.trim();
    const m = /([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url);
    if (!url || /\s/.test(url) || !m) throw new Fail(ErrorCode.INVALID_ARGUMENT, `"${req.url}" is not a repository URL`);
    const name = req.name || m[1]!;
    const parentDir = this.fs.resolve(req.parentDir || this.projectsDir || "~/aven/projects");
    const dest = `${parentDir}/${name}`;
    const send = (e: MessageInitShape<typeof CloneEventSchema>["kind"]) => {
      if (c.streams.has(id)) c.reply({ id, body: { case: "cloneEvent", value: { kind: e } as CloneEvent } });
    };
    const end = () => {
      if (!c.streams.has(id)) return;
      c.streams.delete(id);
      c.reply({ id, end: true });
    };
    const fail = (f: Partial<CloneFailure>) => {
      send({ case: "failure", value: { destination: dest, ...f } as CloneFailure });
      end();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    c.streams.set(id, {
      owner: this,
      kind: "cloneProject",
      stop: () => {
        clearTimeout(timer);
        if (this.cloning === dest) {
          if (this.fs.exists(dest)) this.fs.remove(dest, true);
          this.cloning = null;
        }
      },
    });
    const ghUrl = /^[\w-]+\/[\w.-]+$/.test(url) ? `https://github.com/${url.replace(/\.git$/, "")}.git` : url;
    if (this.fs.exists(dest) && this.fs.list(dest, true).entries.length > 0) {
      const same = this.fs.exists(`${dest}/.git/origin`) && this.fs.text(`${dest}/.git/origin`) === ghUrl;
      return queueMicrotask(() =>
        fail({ kind: CloneFailureKind.DESTINATION_EXISTS, message: `${dest} already exists${same ? " and is a clone of this repository" : ""}`, sameRepository: same }),
      );
    }
    const failure = [...this.cloneFailures].find(([k]) => url.includes(k))?.[1];
    const steps = [{ phase: "Starting", percent: -1 }, ...this.cloneSteps];
    let i = 0;
    const step = () => {
      if (!c.streams.has(id)) return;
      if (i === 0) {
        this.fs.mkdirp(`${dest}/.git`);
        this.cloning = dest;
      }
      if (i < steps.length) {
        send({ case: "progress", value: { ...steps[i++]!, destination: dest, url: ghUrl } as never });
        timer = setTimeout(step, this.cloneStepMs);
        return;
      }
      this.cloning = null;
      if (failure) {
        if (this.fs.exists(dest)) this.fs.remove(dest, true);
        return fail({ kind: failure.kind, message: failure.message });
      }
      this.fs.put(`${dest}/.git/origin`, ghUrl);
      this.fs.put(`${dest}/README.md`, "hello\n");
      const p = this.addProject({ path: dest, name });
      send({ case: "project", value: p });
      end();
    };
    timer = setTimeout(step, 0);
  }

  /** A frame for a remote machine: its daemon answers on the same link. */
  private forward(c: Conn, f: ClientFrame): void {
    const m = this.machines.get(f.machine);
    const remote = this.remotes.get(f.machine);
    if (!m || !remote) {
      return c.reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.NOT_FOUND, message: `machine ${f.machine} not found` } } });
    }
    if (m.state !== MachineState.CONNECTED) {
      return c.reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.NOT_FOUND, message: `machine ${m.name} is not connected` } } });
    }
    remote.conns.add(c);
    remote.handle(c, create(ClientFrameSchema, { ...f, machine: "" }));
  }

  /** Files under root for find_files and search_content: no .git, and no git-ignored paths unless asked. */
  private searchable(root: string, ignored: boolean) {
    const st = this.gitStatus.get(root) ?? {};
    const ign = Object.entries(st).filter(([, c]) => c === "!!").map(([p]) => p.replace(/\/$/, ""));
    return this.fs
      .walk(root)
      .filter((f) => f.kind === FileKind.FILE)
      .map((f) => ({ ...f, rel: f.rel.replace(/^\//, "") }))
      .filter((f) => !f.rel.split("/").includes(".git"))
      .filter((f) => ignored || !ign.some((p) => f.rel === p || f.rel.startsWith(p + "/")));
  }

  // --- wire ---

  handle(c: Conn, f: ClientFrame): void {
    const call = f.call.case;
    if (!call) return;
    if (f.machine) return this.forward(c, f);
    this.calls.push({ call, value: f.call.value });
    if (call === "cancel") {
      const target = f.call.value.targetId;
      const s = c.streams.get(target);
      if (s) {
        s.stop?.();
        c.streams.delete(target);
        c.reply({ id: target, end: true });
      }
      return;
    }
    if (this.failing.has(call)) {
      return c.reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.INTERNAL, message: `${call}: daemon busy` } } });
    }
    if (this.unimplemented.has(call)) {
      return c.reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.UNIMPLEMENTED, message: `${call} is not implemented` } } });
    }
    try {
      const body = this.answer(c, f);
      if (body) c.reply({ id: f.id, end: true, body });
    } catch (e) {
      const code = e instanceof Fail || e instanceof FsError || e instanceof AssistantFail ? e.code : ErrorCode.INTERNAL;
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
          value: { version: "0.1.0-fake", protocolVersion: 1, hostname: this.hostname, os: "linux", arch: "arm64", homeDir: this.homeDir, pid: 4242, startedAtUnixMs: BigInt(Date.now() - 3_600_000) },
        };
      case "watchHeartbeat":
        c.streams.set(f.id, { owner: this, kind: "watchHeartbeat" });
        return undefined;
      case "watchEvents":
        c.streams.set(f.id, { owner: this, kind: "watchEvents" });
        return undefined;
      case "getUsage":
        return { case: "usageList", value: { snapshots: [...this.usage.values()] } };
      case "refreshUsage":
        return { case: "usageList", value: { snapshots: [...this.usage.values()] } };
      case "getUsageSettings":
        return { case: "usageSettings", value: create(UsageSettingsSchema, this.usageSettings) };
      case "setUsageSettings": {
        const r = x.value;
        if (r.liveClaude !== undefined) this.usageSettings.liveClaude = r.liveClaude;
        if (r.liveCodex !== undefined) this.usageSettings.liveCodex = r.liveCodex;
        const out = create(UsageSettingsSchema, this.usageSettings);
        this.emit({ case: "usageSettingsChanged", value: out });
        return { case: "usageSettings", value: out };
      }
      case "reportUsage":
        return ok;
      case "watchAgentChat": {
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        if (a.kind !== "claude-code" && a.kind !== "codex") throw new Fail(ErrorCode.FAILED_PRECONDITION, `${a.kind} agents have no chat view; use the terminal`);
        const chat = this.chats.get(a.id) ?? { messages: [], state: create(AgentChatStateSchema, { agentId: a.id, kind: a.kind, status: a.status, sessionId: a.sessionId }) };
        const limit = x.value.limit || 200;
        const id = f.id;
        c.streams.set(id, { owner: this, kind: "watchAgentChat", target: a.id });
        const panels = this.chatPanels.get(a.id) ?? [];
        setTimeout(() => c.streams.has(id) && c.reply({ id, body: { case: "agentChat", value: { messages: chat.messages.slice(-limit), total: chat.messages.length, state: chat.state, panels } } }), 0);
        return undefined;
      }
      case "readAgentChat": {
        const chat = this.chats.get(x.value.agentId);
        const before = chat?.messages.filter((m) => m.index < x.value.beforeIndex) ?? [];
        return { case: "agentChat", value: { messages: before.slice(-(x.value.limit || 200)), total: chat?.messages.length ?? 0 } };
      }
      case "readChatImage": {
        const img = this.chatImages.get(`${x.value.agentId}/${x.value.index}/${x.value.part}`);
        if (!img) throw new Fail(ErrorCode.NOT_FOUND, "no such image");
        return { case: "chatImageData", value: { mediaType: "image/png", data: img } };
      }
      case "attachChatImage": {
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        return { case: "chatAttachment", value: { path: `/home/u/.aven/attachments/${a.sessionId}/${++this.attachSeq}.png`, mediaType: "image/png" } };
      }
      case "listChatCommands":
        if (!this.agents.has(x.value.agentId)) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        return { case: "chatCommands", value: { commands: this.chatCommands.map((c) => create(ChatCommandInfoSchema, c)) } };
      case "runAgentChatPanel": {
        const agentId = x.value.agentId;
        if (!this.agents.has(agentId)) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        const command = x.value.command;
        const id = f.id;
        void (async () => {
          if (this.panelGate) await this.panelGate;
          if (this.panelFail) return c.reply({ id, end: true, body: { case: "error", value: { code: ErrorCode.FAILED_PRECONDITION, message: this.panelFail } } });
          const p = create(ChatPanelSchema, { command, text: this.panelTexts[command] ?? `${command} panel`, atUnixMs: BigInt(Date.now()) });
          const all = [...(this.chatPanels.get(agentId) ?? []), p];
          this.chatPanels.set(agentId, all);
          this.forStreams("watchAgentChat", agentId, (cc, sid) => cc.reply({ id: sid, body: { case: "agentChat", value: { messages: [], total: this.chats.get(agentId)?.messages.length ?? 0, panels: all } } }));
          c.reply({ id, end: true, body: { case: "chatPanel", value: p } });
        })();
        return undefined;
      }
      case "takeBackAgentChat": {
        const chat = this.chats.get(x.value.agentId);
        if (this.chatFail || !chat || chat.state.takenBackInput !== TakenBackInput.TEXT) throw new Fail(ErrorCode.FAILED_PRECONDITION, this.chatFail || "nothing taken back");
        const text = chat.messages.find((m) => m.index === chat.state.takenBackIndex)?.text ?? "";
        this.setChat(x.value.agentId, { state: { ...chat.state, draft: false, takenBackInput: TakenBackInput.UNSPECIFIED } });
        return { case: "chatTakenBack", value: { text } };
      }
      case "readAgentShell": {
        const text = this.shellOutputs.get(x.value.shellId);
        if (text === undefined) throw new Fail(ErrorCode.NOT_FOUND, "the output is gone");
        const max = x.value.maxBytes || 65536;
        return { case: "chatShellOutput", value: { text: text.slice(-max), size: BigInt(text.length), cut: text.length > max } };
      }
      case "stopAgentShell": {
        if (this.shellFail) throw new Fail(ErrorCode.FAILED_PRECONDITION, this.shellFail);
        const { agentId, shellId } = x.value;
        const state = this.chats.get(agentId)?.state;
        if (!state) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        this.setChat(agentId, { state: { ...state, runningShells: state.runningShells - 1, shells: state.shells.filter((s) => s.id !== shellId) } });
        return ok;
      }
      case "sendAgentChat":
      case "setAgentChatMode":
        if (this.chatFail) throw new Fail(ErrorCode.FAILED_PRECONDITION, this.chatFail);
        return ok;
      case "watchMachineStats": {
        c.streams.set(f.id, { owner: this, kind: "watchMachineStats" });
        const stats = this.stats;
        const id = f.id;
        if (stats) setTimeout(() => c.streams.has(id) && c.reply({ id, body: { case: "machineStats", value: stats } }), 0);
        return undefined;
      }
      case "listProjects":
        return { case: "projectList", value: { projects: [...this.projects.values()] } };
      case "addProject": {
        const path = x.value.path.trim();
        if (!path.startsWith("/")) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${path || "path"}: not an absolute path`);
        // Folders the fake filesystem knows must hold .git, like avend's check.
        if (this.fs.exists(path) && !this.fs.exists(`${path}/.git`)) {
          if (!x.value.initGit) {
            throw new Fail(ErrorCode.FAILED_PRECONDITION, `${path} is not inside a git repository (fatal: not a git repository (or any of the parent directories): .git)`);
          }
          this.fs.mkdir(`${path}/.git`, true);
        }
        if ([...this.projects.values()].some((p) => p.path === path)) throw new Fail(ErrorCode.INVALID_ARGUMENT, "project already added");
        return { case: "project", value: this.addProject({ path, name: x.value.name }) };
      }
      case "createProject": {
        const name = x.value.name;
        if (!name || name !== name.trim() || name === "." || name === ".." || /[/\\]/.test(name)) throw new Fail(ErrorCode.INVALID_ARGUMENT, "the name cannot contain / or \\");
        const parentDir = this.fs.resolve(x.value.parentDir.trim() || this.projectsDir || "~/aven/projects");
        const path = `${parentDir.replace(/\/+$/, "")}/${name}`;
        if (this.fs.exists(path)) throw new Fail(ErrorCode.ALREADY_EXISTS, `${path} already exists`);
        this.fs.mkdir(`${path}/.git`, true);
        return { case: "project", value: this.addProject({ path, name }) };
      }
      case "getGithubAvatar": {
        const data = this.avatars.get(x.value.owner.toLowerCase());
        if (!data) throw new Fail(ErrorCode.NOT_FOUND, `no avatar for ${x.value.owner}`);
        const svg = new TextDecoder().decode(data.subarray(0, 4)) === "<svg";
        return { case: "githubAvatar", value: { owner: x.value.owner, data, contentType: svg ? "image/svg+xml" : "image/png" } };
      }
      case "getProjectSettings":
        return { case: "projectSettings", value: this.projectSettings() };
      case "setProjectSettings": {
        const d = x.value.projectsDir.trim().replace(/(.)\/+$/, "$1");
        if (d && !d.startsWith("/") && d !== "~" && !d.startsWith("~/")) throw new Fail(ErrorCode.INVALID_ARGUMENT, `"${d}" must be an absolute path or start with ~`);
        this.projectsDir = d === "~/aven/projects" ? "" : d;
        return { case: "projectSettings", value: this.projectSettings() };
      }
      case "cloneProject":
        this.clone(c, f.id, x.value);
        return undefined;
      case "removeProject": {
        if (!this.projects.has(x.value.projectId)) throw new Fail(ErrorCode.NOT_FOUND, `project "${x.value.projectId}" not found`);
        // Like the daemon: the worktree records go too; nothing on disk is touched.
        for (const w of [...this.worktrees.values()]) {
          if (w.projectId !== x.value.projectId) continue;
          this.worktrees.delete(w.id);
          this.emit({ case: "worktreeRemoved", value: w.id });
        }
        this.projects.delete(x.value.projectId);
        this.emit({ case: "projectRemoved", value: x.value.projectId });
        return ok;
      }
      case "getProjectSetup":
        return { case: "projectSetup", value: this.projectSetup(x.value.projectId) };
      case "updateProject": {
        const r = x.value;
        const p = this.projects.get(r.projectId);
        if (!p) throw new Fail(ErrorCode.NOT_FOUND, `project "${r.projectId}" not found`);
        const name = r.name?.trim();
        if (r.name !== undefined && !name) throw new Fail(ErrorCode.INVALID_ARGUMENT, "project name is empty");
        if (name && name.length > 100) throw new Fail(ErrorCode.INVALID_ARGUMENT, "project name is longer than 100 characters");
        const branches = this.branches.get(p.id) ?? ["main"];
        if (r.defaultBaseBranch !== undefined && !branches.includes(r.defaultBaseBranch)) {
          throw new Fail(ErrorCode.INVALID_ARGUMENT, `"${r.defaultBaseBranch}" is not a branch of ${p.path}`);
        }
        const next = create(ProjectSchema, {
          ...p,
          ...(name !== undefined ? { name } : {}),
          ...(r.defaultBaseBranch !== undefined ? { defaultBaseBranch: r.defaultBaseBranch } : {}),
          ...(r.logo !== undefined ? { logo: r.logo } : {}),
          ...(r.iconColor !== undefined ? { iconColor: r.iconColor } : {}),
        });
        this.projects.set(p.id, next);
        this.emit({ case: "projectUpserted", value: next });
        return { case: "project", value: next };
      }
      case "listBranches": {
        if (!this.projects.has(x.value.projectId)) throw new Fail(ErrorCode.NOT_FOUND, `project "${x.value.projectId}" not found`);
        return { case: "branchList", value: { branches: this.branches.get(x.value.projectId) ?? ["main"] } };
      }
      case "setProjectSetupScript": {
        const p = this.projects.get(x.value.projectId);
        if (!p) throw new Fail(ErrorCode.NOT_FOUND, `project "${x.value.projectId}" not found`);
        const next = create(ProjectSchema, { ...p, setupScript: x.value.script.trim() ? x.value.script : "" });
        this.projects.set(p.id, next);
        this.emit({ case: "projectUpserted", value: next });
        return { case: "projectSetup", value: this.projectSetup(p.id) };
      }
      case "reorderProjects": {
        const ids = x.value.projectIds;
        if (new Set(ids).size !== ids.length) throw new Fail(ErrorCode.INVALID_ARGUMENT, "a project is listed twice");
        for (const id of ids) if (!this.projects.has(id)) throw new Fail(ErrorCode.NOT_FOUND, `project "${id}" not found`);
        ids.forEach((id, i) => {
          const p = this.projects.get(id)!;
          if (p.sortOrder === BigInt(i + 1)) return;
          const next = create(ProjectSchema, { ...p, sortOrder: BigInt(i + 1) });
          this.projects.set(id, next);
          this.emit({ case: "projectUpserted", value: next });
        });
        return ok;
      }
      case "reorderWorktrees": {
        const { projectId, worktreeIds: ids } = x.value;
        if (!this.projects.has(projectId)) throw new Fail(ErrorCode.NOT_FOUND, `project "${projectId}" not found`);
        if (new Set(ids).size !== ids.length) throw new Fail(ErrorCode.INVALID_ARGUMENT, "a worktree is listed twice");
        for (const id of ids) {
          const w = this.worktrees.get(id);
          if (!w) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${id}" not found`);
          if (w.projectId !== projectId) throw new Fail(ErrorCode.INVALID_ARGUMENT, `worktree "${id}" is not in project "${projectId}"`);
        }
        ids.forEach((id, i) => {
          const w = this.worktrees.get(id)!;
          if (w.sortOrder === BigInt(i + 1)) return;
          const next = create(WorktreeSchema, { ...w, sortOrder: BigInt(i + 1) });
          this.worktrees.set(id, next);
          this.emit({ case: "worktreeUpserted", value: next });
        });
        return ok;
      }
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
        const wt = this.addWorktree({ projectId: p.id, path: `/home/dev/aven/workspaces/${p.name}/${name}`, branch });
        return { case: "worktree", value: x.value.runSetup ? this.startSetup(wt) : wt };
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
        const { worktreeId: wid, instant } = x.value;
        const sessions = [...this.sessions.values()].filter((s) => (!wid || s.worktreeId === wid) && (!instant || s.instant));
        return { case: "sessionList", value: { sessions } };
      }
      case "createSession": {
        const { worktreeId, instant, cwd } = x.value;
        if (instant && worktreeId) throw new Fail(ErrorCode.INVALID_ARGUMENT, "an instant session cannot have a worktree");
        const s = this.addSession(
          { worktreeId, instant, cols: x.value.cols, rows: x.value.rows, ...(cwd || !worktreeId ? { cwd: cwd || this.homeDir } : {}) },
          "$ ",
        );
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
        c.streams.set(f.id, { owner: this, kind: "attachSession", target: x.value.sessionId });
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
          this.closeSession(s.id, 143);
        }
        return ok;
      }
      case "listAgentKinds":
        return { case: "agentKindList", value: { kinds: this.kinds } };
      case "getAgentSettings":
        return { case: "agentSettings", value: { skipPermissions: this.skipPermissions, boardPoints: this.boardPoints, ...(this.boardPoints === undefined ? {} : { boardAfterMinutes: this.boardAfterMinutes }) } };
      case "setAgentSettings":
        if (x.value.boardPoints !== undefined) this.boardPoints = x.value.boardPoints;
        if (x.value.boardAfterMinutes !== undefined) this.boardAfterMinutes = x.value.boardAfterMinutes;
        if (x.value.skipPermissions !== undefined) {
          this.skipPermissions = x.value.skipPermissions;
          this.emit({ case: "agentSettingsChanged", value: create(AgentSettingsSchema, { skipPermissions: this.skipPermissions, boardPoints: this.boardPoints, ...(this.boardPoints === undefined ? {} : { boardAfterMinutes: this.boardAfterMinutes }) }) });
        }
        return { case: "agentSettings", value: { skipPermissions: this.skipPermissions, boardPoints: this.boardPoints, ...(this.boardPoints === undefined ? {} : { boardAfterMinutes: this.boardAfterMinutes }) } };
      case "listDispatches":
        return { case: "dispatchList", value: { dispatches: [...this.dispatches.values()] } };
      case "stopDispatch": {
        const d = this.dispatches.get(x.value.dispatchId);
        if (!d) throw new Fail(ErrorCode.NOT_FOUND, "dispatch not found");
        const next = create(DispatchSchema, { ...d, status: DispatchStatus.STOPPED, summary: "Stopped from Aven" });
        this.dispatches.set(d.id, next);
        if (this.agents.has(d.workerAgentId)) this.setAgentStatus(d.workerAgentId, AgentStatus.DONE);
        this.emit({ case: "dispatchUpserted", value: next });
        return { case: "dispatch", value: next };
      }
      case "readSessionTail": {
        // As avend: the buffered tail; with screen, the text without escapes (a stand-in for the rendered screen).
        const out = this.output.get(x.value.sessionId);
        if (!out) throw new Fail(ErrorCode.NOT_FOUND, "no such session");
        const bytes = out.chunks.flatMap((c) => [...c.data]);
        const data = new Uint8Array(bytes);
        const seq = BigInt(out.chunks.at(-1)?.seq ?? 0);
        if (!x.value.screen) return { case: "sessionOutput", value: { data, seq } };
        const text = new TextDecoder().decode(data).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
        return { case: "sessionOutput", value: { seq, rendered: true, text } };
      }
      case "listBoard": {
        const { projectId, doneLimit } = x.value;
        const of = (p: string) => projectId === undefined || projectId === p;
        const items = [...this.boardItems.values()].filter((i) => of(i.projectId));
        const ids = new Set([...this.boardColumns.keys(), ...items.map((i) => i.projectId)].filter(of));
        const closed = items.filter((i) => i.closedAtUnixMs > 0n).sort((a, b) => Number(b.closedAtUnixMs - a.closedAtUnixMs));
        const newest = [...ids].flatMap((p) => closed.filter((i) => i.projectId === p).slice(0, doneLimit || 20));
        return { case: "boardList", value: { boards: [...ids].map((p) => this.board(p)), items: [...items.filter((i) => i.closedAtUnixMs === 0n), ...newest] } };
      }
      case "addBoardItem": {
        const { $typeName: _, blocksCaller: _b, noProject: _n, ...rest } = x.value;
        return { case: "boardItem", value: this.addBoardItem({ ...rest, prioritySetByUser: true, source: { kind: 1 } }) };
      }
      case "updateBoardItem": {
        const { itemId, $typeName: _, ...patch } = x.value;
        const reopened = patch.columnId === undefined ? {} : { closedAtUnixMs: 0n, resolution: "", mergedInto: "", dismissed: false, answer: "", answeredAtUnixMs: 0n, answerSent: false, answerToAgentId: "", answerToLabel: "" };
        const into = patch.columnId === undefined ? undefined : this.boardItems.get(this.boardItem(itemId).mergedInto);
        if (into) this.putBoardItem(create(BoardItemSchema, { ...into, merged: into.merged.filter((m) => m.itemId !== itemId) }));
        const value = this.putBoardItem(create(BoardItemSchema, { ...this.boardItem(itemId), ...reopened, ...patch, ...(patch.priority ? { prioritySetByUser: true } : {}) } as BoardItem));
        return { case: "boardItem", value };
      }
      case "closeBoardItem":
        return { case: "boardItem", value: this.closeBoard(this.boardItem(x.value.itemId), x.value.resolution) };
      case "dismissBoardItem": {
        const i = this.boardItem(x.value.itemId);
        const to = this.agents.get(i.blocksAgentId);
        const told = to && to.status !== AgentStatus.DONE ? { answer: "The user dismissed this", answeredAtUnixMs: BigInt(Date.now()), answerToAgentId: to.id, answerToLabel: i.blocks } : {};
        return { case: "boardItem", value: this.closeBoard(create(BoardItemSchema, { ...i, ...told, dismissed: true }), "Dismissed") };
      }
      case "mergeBoardItem": {
        const dup = this.boardItem(x.value.itemId);
        const into = this.boardItem(dup.duplicateOf);
        this.closeBoard(create(BoardItemSchema, { ...dup, mergedInto: into.id }), `Merged into “${into.title}”`);
        return { case: "boardItem", value: this.putBoardItem(create(BoardItemSchema, { ...into, merged: [...into.merged, create(BoardMergedSchema, { itemId: dup.id, title: dup.title, ...(dup.source ? { source: dup.source } : {}) })] })) };
      }
      case "deleteBoardItem":
        this.boardItem(x.value.itemId);
        this.boardItems.delete(x.value.itemId);
        this.emit({ case: "boardItemRemoved", value: x.value.itemId });
        return ok;
      case "answerBoardItem": {
        const i = this.boardItem(x.value.itemId);
        const to = this.agents.get(i.source?.agentId ?? "");
        if (!to || to.status === AgentStatus.DONE || to.status === AgentStatus.ERROR) return { case: "boardItem", value: this.closeBoard(i, x.value.text) };
        const sent = to.status === AgentStatus.IDLE || to.status === AgentStatus.WORKING;
        const value = this.putBoardItem(
          create(BoardItemSchema, { ...i, answer: x.value.text, answeredAtUnixMs: BigInt(Date.now()), answerSent: sent, answerToAgentId: to.id, answerToLabel: i.source!.label }),
        );
        return { case: "boardItem", value };
      }
      case "handOffBoardItem": {
        const i = this.boardItem(x.value.itemId);
        const a = x.value.agentId ? this.agents.get(x.value.agentId) : undefined;
        if (a?.status === AgentStatus.NEEDS_INPUT) throw new Fail(ErrorCode.FAILED_PRECONDITION, `${a.title || a.kind} cannot take it now: it is waiting for an answer in its chat`);
        return { case: "boardItem", value: this.putBoardItem(create(BoardItemSchema, { ...i, handedToAgentId: a?.id ?? "agt_worker", handedToLabel: a ? a.title || a.profile || a.kind : "a new worker" })) };
      }
      case "saveBoardColumn": {
        const { projectId, columnId, name } = x.value;
        const cols = this.boardColumns.get(projectId) ?? [];
        if (cols.some((c) => c.id !== columnId && c.name.toLowerCase() === name.toLowerCase())) throw new Fail(ErrorCode.ALREADY_EXISTS, `there is already a column named ${name}`);
        const next = columnId ? cols.map((c) => (c.id === columnId ? { id: c.id, name } : c)) : [...cols, { id: `col_${++this.nextBoardId}`, name }];
        return { case: "board", value: this.saveColumns(projectId, next) };
      }
      case "removeBoardColumn": {
        const { columnId } = x.value;
        const [projectId, cols] = [...this.boardColumns].find(([, cs]) => cs.some((c) => c.id === columnId))!;
        for (const i of this.boardItems.values()) if (i.columnId === columnId) this.putBoardItem(create(BoardItemSchema, { ...i, columnId: "" }));
        return { case: "board", value: this.saveColumns(projectId, cols.filter((c) => c.id !== columnId)) };
      }
      case "clearBoardHistory": {
        const { projectId } = x.value;
        for (const i of [...this.boardItems.values()]) if (i.projectId === projectId && i.closedAtUnixMs > 0n) this.boardItems.delete(i.id);
        const b = this.board(projectId);
        this.emit({ case: "boardUpserted", value: b });
        return { case: "board", value: b };
      }
      case "listInteractions": {
        const wts = new Set([...this.worktrees.values()].filter((w) => w.projectId === x.value.projectId).map((w) => w.id));
        const list = x.value.projectId ? this.interactions.filter((i) => wts.has(i.targetWorktreeId) || wts.has(i.callerWorktreeId) || i.projectId === x.value.projectId) : this.interactions;
        return { case: "interactionList", value: { interactions: x.value.limit ? list.slice(-x.value.limit) : list } };
      }
      case "listOrchestrationMessages":
        return { case: "orchestrationMessageList", value: { messages: [...this.messages.values()].reverse() } };
      case "getOrchestrationSettings":
        return { case: "orchestrationSettings", value: this.orchestration };
      case "setOrchestrationSettings": {
        const r = x.value;
        this.orchestration = create(OrchestrationSettingsSchema, {
          ...this.orchestration,
          ...(r.allowAgentActions !== undefined ? { allowAgentActions: r.allowAgentActions } : {}),
          ...(r.maxWorkers !== undefined ? { maxWorkers: r.maxWorkers } : {}),
          ...(r.minFreeMemoryBytes !== undefined ? { minFreeMemoryBytes: r.minFreeMemoryBytes } : {}),
        });
        return { case: "orchestrationSettings", value: this.orchestration };
      }
      case "getAgentSkills":
        return { case: "agentSkills", value: this.agentSkills };
      case "installAgentSkill": {
        const { target, remove } = x.value;
        this.agentSkills = create(AgentSkillsSchema, {
          targets: this.agentSkills.targets.map((t) => (t.target === target ? { ...t, installed: !remove, outdated: false } : t)),
        });
        return { case: "agentSkills", value: this.agentSkills };
      }
      case "listAgents": {
        const { worktreeId: wid, instant } = x.value;
        return { case: "agentList", value: { agents: [...this.agents.values()].filter((a) => (!wid || a.worktreeId === wid) && (!instant || a.instant)) } };
      }
      case "startAgent": {
        const prof = x.value.profile ? this.profiles.get(x.value.profile) : undefined;
        if (x.value.profile && !prof) throw new Fail(ErrorCode.NOT_FOUND, `profile "${x.value.profile}" not found`);
        const kind = this.kinds.find((k) => k.id === (prof?.kind || x.value.kind));
        if (!kind) throw new Fail(ErrorCode.INVALID_ARGUMENT, `unknown agent kind ${x.value.kind}`);
        if (!kind.installed) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${kind.command} is not installed`);
        const { instant, worktreeId } = x.value;
        if (instant ? worktreeId : !worktreeId) throw new Fail(ErrorCode.INVALID_ARGUMENT, instant ? "an instant agent cannot have a worktree" : "worktree_id is required (or set instant)");
        const cwd = instant ? x.value.cwd || this.homeDir : "";
        // As avend: one bot (a profile run machine-wide) per profile while it runs.
        const bot = instant && prof ? [...this.agents.values()].find((o) => o.instant && o.profile === prof.name && o.status !== AgentStatus.DONE && o.status !== AgentStatus.ERROR) : undefined;
        if (bot) throw new Fail(ErrorCode.ALREADY_EXISTS, `template ${prof!.name} already runs on this machine as bot ${bot.id}; open it, or stop it before starting another`);
        // As avend decides it: the request, else the profile, else the machine setting.
        const flag = kind.skipPermissionsFlag;
        const skipPermissions =
          Boolean(flag) &&
          ((x.value.skipPermissions ?? prof?.skipPermissions ?? (prof?.permissionMode ? false : this.skipPermissions)) ||
            [...x.value.argv, ...(prof?.extraArgs ?? [])].includes(flag));
        if (!instant && this.worktrees.get(worktreeId)?.setup?.state === WorktreeSetupState.RUNNING) {
          // As avend does: no session until the worktree's setup exits 0.
          const a = create(AgentSchema, {
            id: this.id("agt"), kind: kind.id, worktreeId, prompt: x.value.prompt, profile: prof?.name ?? "", skipPermissions,
            status: AgentStatus.STARTING, statusDetail: "Waiting for setup…", setupWait: AgentSetupWait.WAITING,
            startedAtUnixMs: BigInt(Date.now()), updatedAtUnixMs: BigInt(Date.now()), resumable: kind.id === "claude-code" || kind.id === "codex",
          });
          this.agents.set(a.id, a);
          this.emit({ case: "agentUpserted", value: a });
          return { case: "agent", value: a };
        }
        const a = this.addAgent({ worktreeId, kind: kind.id, prompt: x.value.prompt, profile: prof?.name ?? "", instant, cwd, skipPermissions }, `${kind.displayName} starting…\r\n`);
        return { case: "agent", value: a };
      }
      case "startAgentNow": {
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        if (a.setupWait === AgentSetupWait.UNSPECIFIED) throw new Fail(ErrorCode.FAILED_PRECONDITION, `agent ${a.id} is not waiting for setup`);
        return { case: "agent", value: this.launchWaiting(a) };
      }
      case "restartAgent": {
        // As avend does: refuse a live agent; a new session of the same agent replaces the ended one.
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        if (a.status !== AgentStatus.DONE && a.status !== AgentStatus.ERROR) throw new Fail(ErrorCode.INVALID_ARGUMENT, `agent ${a.id} is still running; stop it before restarting it`);
        if (x.value.resume && !a.resumable) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${a.kind} cannot resume a conversation`);
        const kind = this.kinds.find((k) => k.id === a.kind);
        const session = this.addSession({ worktreeId: a.worktreeId, argv: [kind?.command ?? a.kind], title: kind?.displayName ?? a.kind, agentId: a.id, instant: a.instant, ...(a.cwd ? { cwd: a.cwd } : {}) });
        const old = this.sessions.get(a.sessionId);
        if (old && old.state === SessionState.EXITED) {
          this.sessions.delete(old.id);
          this.output.delete(old.id);
          this.emit({ case: "sessionRemoved", value: old.id });
        }
        const next = create(AgentSchema, { ...a, sessionId: session.id, status: AgentStatus.STARTING, statusDetail: "", endedByRestart: false, stoppedByAgentId: "", stoppedAtUnixMs: 0n, startedAtUnixMs: BigInt(Date.now()), updatedAtUnixMs: BigInt(Date.now()) });
        this.agents.set(a.id, next);
        this.emit({ case: "agentUpserted", value: next });
        return { case: "agent", value: next };
      }
      case "stopAgent": {
        const a = this.agents.get(x.value.agentId);
        if (!a) throw new Fail(ErrorCode.NOT_FOUND, "agent not found");
        this.setAgentStatus(a.id, AgentStatus.DONE, "stopped", { endedOnPurpose: true });
        this.closeSession(a.sessionId, 129);
        return ok;
      }
      case "getGithubStatus":
        return { case: "githubStatus", value: this.github };
      case "listPullRequests": {
        const pid = x.value.projectId;
        return { case: "worktreePullRequestList", value: { items: [...this.prs.values()].filter((p) => !pid || p.projectId === pid) } };
      }
      case "refreshPullRequests": {
        for (const p of this.prs.values()) {
          if (x.value.worktreeId && p.worktreeId !== x.value.worktreeId) continue;
          if (x.value.projectId && p.projectId !== x.value.projectId) continue;
          this.setPr(p.worktreeId, p.pullRequest ?? null);
        }
        return ok;
      }
      case "createPullRequest": {
        if (!this.github.authenticated) throw new Fail(ErrorCode.INVALID_ARGUMENT, this.github.error || "not authenticated to GitHub");
        const w = this.worktrees.get(x.value.worktreeId);
        if (!w) throw new Fail(ErrorCode.NOT_FOUND, "worktree not found");
        if (!x.value.title.trim()) throw new Fail(ErrorCode.INVALID_ARGUMENT, "title is required");
        const number = 100 + this.prs.size + this.nextId++;
        const pr = this.setPr(w.id, {
          number,
          title: x.value.title,
          url: `https://github.com/dev/${this.projects.get(w.projectId)?.name ?? "repo"}/pull/${number}`,
          state: PullRequestState.OPEN,
          isDraft: x.value.draft,
          headBranch: w.branch,
          baseBranch: x.value.base || this.projects.get(w.projectId)?.defaultBaseBranch || "main",
          author: this.github.login,
          checksState: ChecksState.PENDING,
          checksTotal: 1,
          checksPending: 1,
          unfinishedOrFailedChecks: [{ name: "ci / test", state: "queued", url: `https://github.com/dev/actions/runs/${number}` }],
        });
        return { case: "pullRequest", value: pr };
      }
      case "getCheckLog": {
        const entry = this.prs.get(x.value.worktreeId);
        const runs = entry?.pullRequest?.unfinishedOrFailedChecks ?? [];
        const run = x.value.checkName ? runs.find((r) => r.name === x.value.checkName) : runs.find((r) => r.state === "failure");
        if (!run) throw new Fail(ErrorCode.NOT_FOUND, "no failed check");
        const text = this.checkLogs.get(run.name) ?? `${run.name}: exit status 1`;
        return { case: "checkLog", value: { checkName: run.name, url: run.url, text } };
      }
      case "listMachines":
        return { case: "machineList", value: { machines: [...this.machines.values()] } };
      case "listSshConfigHosts":
        return { case: "sshConfigHostList", value: { hosts: this.sshHosts } };
      case "addMachine": {
        if (x.value.target.case === "coder") {
          const ws = this.coderWorkspace(x.value.target.value.workspace);
          const m = this.addMachine({ name: x.value.name || ws.name, kind: MachineKind.CODER, target: { case: "coder", value: x.value.target.value } });
          this.coderWorkspaces.set(ws.id, create(CoderWorkspaceSchema, { ...ws, machineId: m.id }));
          if (x.value.connect) this.connectMachine(m.id);
          return { case: "machine", value: this.machines.get(m.id)! };
        }
        if (x.value.target.case !== "ssh" || !x.value.target.value.host.trim()) throw new Fail(ErrorCode.INVALID_ARGUMENT, "ssh host is required");
        const t = x.value.target.value;
        const m = this.addMachine({ name: x.value.name || t.host, target: { case: "ssh", value: t } });
        if (x.value.connect) this.connectMachine(m.id);
        return { case: "machine", value: this.machines.get(m.id)! };
      }
      case "removeMachine": {
        if (!this.machines.has(x.value.machineId)) throw new Fail(ErrorCode.NOT_FOUND, "machine not found");
        this.disconnectMachine(x.value.machineId);
        this.machines.delete(x.value.machineId);
        this.emit({ case: "machineRemoved", value: x.value.machineId });
        return ok;
      }
      case "connectMachine": {
        if (!this.machines.has(x.value.machineId)) throw new Fail(ErrorCode.NOT_FOUND, "machine not found");
        this.connectMachine(x.value.machineId);
        return { case: "machine", value: this.machines.get(x.value.machineId)! };
      }
      case "restartMachineDaemon": {
        const m = this.machines.get(x.value.machineId);
        if (m?.state !== MachineState.CONNECTED) throw new Fail(ErrorCode.NOT_FOUND, "machine is not connected");
        const u = m.daemonUpdate;
        if (u?.state !== RemoteDaemonUpdateState.WAITING && u?.state !== RemoteDaemonUpdateState.FAILED) {
          throw new Fail(ErrorCode.FAILED_PRECONDITION, `avend on ${m.name} already runs this version`);
        }
        this.restarts.push(m.id);
        this.setMachineUpdate(m.id, u.toVersion);
        return { case: "machine", value: this.machines.get(m.id)! };
      }
      case "disconnectMachine": {
        if (!this.machines.has(x.value.machineId)) throw new Fail(ErrorCode.NOT_FOUND, "machine not found");
        this.disconnectMachine(x.value.machineId);
        return ok;
      }
      case "listDir": {
        const l = this.fs.list(x.value.path, x.value.showHidden);
        const limit = x.value.limit || 10000;
        return { case: "dirListing", value: { path: l.path, entries: l.entries.slice(0, limit), truncated: l.entries.length > limit } };
      }
      case "statPath":
        return { case: "fileEntry", value: this.fs.stat(x.value.path) };
      case "readFile": {
        const offset = Number(x.value.offset);
        const r = this.fs.read(x.value.path, offset, x.value.length);
        return { case: "fileChunk", value: { data: r.data, offset: x.value.offset, totalSize: BigInt(r.total), eof: offset + r.data.length >= r.total } };
      }
      case "writeFile": {
        const v = x.value;
        return { case: "fileEntry", value: this.fs.write(v.path, v.data, Number(v.offset), v.truncate, v.createParents, Number(v.expectedMtimeUnixMs)) };
      }
      case "makeDir":
        this.fs.mkdir(x.value.path, x.value.parents);
        return ok;
      case "renamePath":
        this.fs.rename(x.value.from, x.value.to, x.value.overwrite);
        return ok;
      case "deletePath":
        this.fs.remove(x.value.path, x.value.recursive);
        return ok;
      case "watchPath": {
        const id = f.id;
        const stop = this.fs.watch(x.value.path, x.value.recursive, (path, op) => {
          if (c.streams.has(id)) c.reply({ id, body: { case: "fileChange", value: { path, op } } });
        });
        c.streams.set(id, { owner: this, kind: "watchPath", stop });
        return undefined;
      }
      case "gitChanges": {
        if (!this.worktrees.has(x.value.worktreeId)) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${x.value.worktreeId}" not found`);
        return { case: "gitChanges", value: create(GitChangesSchema, this.gitChanges.get(x.value.worktreeId) ?? {}) };
      }
      case "gitDiff": {
        const v = x.value;
        if (!this.worktrees.has(v.worktreeId)) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${v.worktreeId}" not found`);
        const text = this.gitDiffs.get(`${v.worktreeId}:${v.staged ? "staged" : "work"}:${v.path}`) ?? "";
        return { case: "gitDiff", value: { path: v.path, text, binary: text.startsWith("Binary files") || text.includes("\nBinary files ") } };
      }
      case "readGitFile": {
        const v = x.value;
        if (!this.worktrees.has(v.worktreeId)) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${v.worktreeId}" not found`);
        const data = this.gitFiles.get(`${v.worktreeId}:${v.rev}:${v.path}`);
        if (!data) throw new Fail(ErrorCode.NOT_FOUND, `${v.path} is not in ${v.rev || "the index"}`);
        const off = Math.min(Number(v.offset), data.length);
        const end = Math.min(off + (v.length || 1 << 20), data.length);
        return { case: "fileChunk", value: { data: data.slice(off, end), offset: BigInt(off), totalSize: BigInt(data.length), eof: end >= data.length } };
      }
      case "gitStage":
      case "gitUnstage":
      case "gitDiscard": {
        const v = x.value;
        if (!this.worktrees.has(v.worktreeId)) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${v.worktreeId}" not found`);
        for (const p of v.paths) if (p.startsWith("/") || p.split("/").includes("..")) throw new Fail(ErrorCode.INVALID_ARGUMENT, `path "${p}" must be relative to the worktree`);
        const g = create(GitChangesSchema, this.gitChanges.get(v.worktreeId) ?? {});
        const hit = (c: { path: string }) => v.all || v.paths.includes(c.path);
        if (x.case === "gitStage") {
          const moved = [...g.conflicted, ...g.unstaged, ...g.untracked].filter(hit);
          g.conflicted = g.conflicted.filter((c) => !hit(c));
          g.unstaged = g.unstaged.filter((c) => !hit(c));
          g.untracked = g.untracked.filter((c) => !hit(c));
          for (const c of moved) {
            if (g.staged.some((s) => s.path === c.path)) continue;
            g.staged.push({ ...c, status: c.status === "?" ? "A" : c.status === "U" ? "M" : c.status });
          }
        } else if (x.case === "gitUnstage") {
          const moved = g.staged.filter(hit);
          g.staged = g.staged.filter((c) => !hit(c));
          for (const c of moved) {
            if (c.status === "A") g.untracked.push({ ...c, status: "?", code: "??" });
            else if (!g.unstaged.some((u) => u.path === c.path)) g.unstaged.push(c);
          }
        } else {
          const untracked = g.untracked.filter(hit);
          if (untracked.length > 0 && !x.value.deleteUntracked && !v.all) throw new Fail(ErrorCode.INVALID_ARGUMENT, `${untracked[0]!.path} is untracked`);
          g.unstaged = g.unstaged.filter((c) => !hit(c));
          if (x.value.deleteUntracked) g.untracked = g.untracked.filter((c) => !hit(c));
        }
        this.gitChanges.set(v.worktreeId, g);
        return ok;
      }
      case "gitCommit": {
        const v = x.value;
        if (!this.worktrees.has(v.worktreeId)) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${v.worktreeId}" not found`);
        if (!v.message.trim()) throw new Fail(ErrorCode.INVALID_ARGUMENT, "the commit message is empty");
        if (this.commitError) throw new Fail(ErrorCode.FAILED_PRECONDITION, this.commitError);
        const g = create(GitChangesSchema, this.gitChanges.get(v.worktreeId) ?? {});
        if (g.staged.length === 0) throw new Fail(ErrorCode.FAILED_PRECONDITION, "nothing added to commit");
        g.staged = [];
        this.gitChanges.set(v.worktreeId, g);
        this.commits.push(v.message);
        const sha = (this.commits.length * 0x1111111).toString(16).padStart(7, "0") + "0".repeat(33);
        return { case: "gitCommitResult", value: { sha, shortSha: sha.slice(0, 7), subject: v.message.split("\n")[0]! } };
      }
      case "worktreeInfo": {
        const w = this.worktrees.get(x.value.worktreeId);
        if (!w) throw new Fail(ErrorCode.NOT_FOUND, `worktree "${x.value.worktreeId}" not found`);
        return { case: "worktreeInfo", value: create(WorktreeInfoSchema, this.worktreeInfo.get(w.id) ?? { branch: w.branch, headSha: w.headSha }) };
      }
      case "gitPathStatus": {
        const st = this.gitStatus.get(x.value.root);
        return { case: "gitPathStatusList", value: { isRepo: Boolean(st), entries: Object.entries(st ?? {}).map(([path, code]) => ({ path, code })) } };
      }
      case "resolvePaths": {
        // Like avend: from cwd, from root, git's a/ and b/, then a bare name only one file has.
        const { root, cwd, paths } = x.value;
        const none = { path: "", kind: FileKind.UNSPECIFIED };
        const at = (p: string) => {
          if (!this.fs.exists(p)) return null;
          const s = this.fs.stat(p);
          return s.kind === FileKind.DIR && !s.path.startsWith(root + "/") ? null : { path: s.path, kind: s.kind };
        };
        const rel = (p: string) => [cwd || root, root].map((d) => this.fs.resolve(`${d}/${p}`)).filter((f) => f.startsWith(root + "/")).map(at).find(Boolean) ?? null;
        const one = (p: string) => {
          if (/^(\/|~\/)/.test(p)) return at(p);
          const hit = rel(p) ?? (/^[ab]\//.test(p) ? rel(p.slice(2)) : null);
          if (hit || p.includes("/")) return hit;
          const named = this.searchable(root, false).filter((f) => f.rel.split("/").pop() === p);
          return named.length === 1 ? at(`${root}/${named[0]!.rel}`) : null;
        };
        return { case: "resolvedPaths", value: { paths: paths.map((p) => one(p) ?? none) } };
      }
      case "findFiles": {
        const v = x.value;
        const files = this.searchable(v.root, v.includeIgnored).map((f) => f.rel);
        const q = v.query.toLowerCase();
        const found = files
          .map((path) => ({ path, ...fuzzy(q, path) }))
          .filter((f) => f.ok)
          .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
          .slice(0, v.limit || 100);
        c.reply({ id: f.id, body: { case: "foundFiles", value: { files: found.map(({ path, score, positions }) => ({ path, score, positions })), scanned: files.length } } });
        return { case: "ok", value: {} };
      }
      case "searchContent": {
        const v = x.value;
        const flags = v.caseSensitive ? "g" : "gi";
        let src = v.regex ? v.query : v.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (v.wholeWord) src = `\\b(?:${src})\\b`;
        const re = new RegExp(src, flags);
        const limit = v.limit || 2000;
        const matches: { path: string; line: number; column: number; preview: string; ranges: { start: number; end: number }[] }[] = [];
        const glob = (g: string, rel: string) => (g.startsWith("*.") ? rel.endsWith(g.slice(1)) : rel === g || rel.startsWith(g.replace(/\/?\*\*$/, "") + "/"));
        const files = this.searchable(v.root, false).filter(
          (f) => (v.include.length === 0 || v.include.some((g) => glob(g, f.rel))) && !v.exclude.some((g) => glob(g, f.rel)),
        );
        for (const file of files) {
          const lines = new TextDecoder().decode(file.data).split("\n");
          lines.forEach((line, i) => {
            const ranges = [...line.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
            if (ranges.length && matches.length < limit) matches.push({ path: file.rel, line: i + 1, column: ranges[0]!.start + 1, preview: line, ranges });
          });
        }
        c.reply({ id: f.id, body: { case: "contentMatches", value: { matches, done: true, engine: "walk", truncated: matches.length >= limit } } });
        return { case: "ok", value: {} };
      }
      case "openFilePreview": {
        // Like avend: the same file keeps its URL until the daemon restarts (previewRun).
        const { machineId, path, root } = x.value;
        const on = machineId ? this.remotes.get(machineId) : this;
        if (!on?.fs.exists(path)) throw new Fail(ErrorCode.NOT_FOUND, `no such file: ${path}`);
        const base = `${this.previewOrigin}/preview/t${this.previewRun}-${encodeURIComponent(machineId || "host")}-${encodeURIComponent(path.replaceAll("/", "_"))}/`;
        const dir = path.startsWith(`${root}/`) ? root : path.slice(0, path.lastIndexOf("/"));
        return { case: "filePreview", value: { url: base + path.slice(dir.length + 1).split("/").map(encodeURIComponent).join("/"), baseUrl: base, root: dir } };
      }
      case "startTransfer":
        return { case: "transfer", value: this.startTransfer(x.value) };
      case "listTransfers":
        return { case: "transferList", value: { transfers: [...this.transfers.values()] } };
      case "cancelTransfer": {
        const t = this.transfers.get(x.value.transferId);
        if (!t) throw new Fail(ErrorCode.NOT_FOUND, "transfer not found");
        if (t.state === TransferState.QUEUED || t.state === TransferState.RUNNING) this.updateTransfer(t.id, { state: TransferState.CANCELLED });
        return ok;
      }
      case "listPorts":
        return { case: "portList", value: { ports: this.ports } };
      case "listPortForwards":
        return { case: "portForwardList", value: { forwards: [...this.forwards.values()], autoForwardMachines: [...this.autoForward] } };
      case "startPortForward":
        if (x.value.temporary && x.value.localPort) throw new Fail(ErrorCode.INVALID_ARGUMENT, "a temporary forward takes any free local port: local_port must be 0");
        return { case: "portForward", value: this.startPortForward(x.value.machineId, x.value.remotePort, x.value.remoteHost, x.value.temporary, x.value.localPort) };
      case "stopPortForward": {
        if (!this.forwards.delete(x.value.forwardId)) throw new Fail(ErrorCode.NOT_FOUND, "forward not found");
        this.emit({ case: "portForwardRemoved", value: x.value.forwardId });
        return ok;
      }
      case "setAutoForward": {
        this.daemonFor(x.value.machineId);
        if (x.value.enabled) this.autoForward.add(x.value.machineId);
        else this.autoForward.delete(x.value.machineId);
        return ok;
      }
      case "openUrl":
        this.requestUrl(x.value.url, x.value.sessionId);
        return ok;
      case "listBrowsers":
        return { case: "browserList", value: { browsers: [...this.browsers.values()], executable: this.browserExecutable } };
      case "startBrowser":
        return { case: "browser", value: this.startBrowser(x.value.worktreeId) };
      case "stopBrowser": {
        const b = this.browsers.get(x.value.browserId);
        if (!b) throw new Fail(ErrorCode.NOT_FOUND, "browser not found");
        const next = create(BrowserInstanceSchema, { ...b, state: BrowserState.EXITED });
        this.browsers.set(b.id, next);
        this.emit({ case: "browserUpserted", value: next });
        return ok;
      }
      case "listAgentProfiles":
        return { case: "agentProfileList", value: { profiles: [...this.profiles.values()].sort((a, b) => a.name.localeCompare(b.name)) } };
      case "listProfileTemplates":
        return { case: "agentProfileList", value: { profiles: this.profileTemplates } };
      case "saveAgentProfile": {
        const p = x.value.profile;
        if (!p?.name) throw new Fail(ErrorCode.INVALID_ARGUMENT, "name is required");
        if (x.value.create && this.profiles.has(p.name)) throw new Fail(ErrorCode.ALREADY_EXISTS, `a profile named ${p.name} already exists`);
        // Like the daemon: the stored file's path, whatever the client sent.
        return { case: "agentProfile", value: this.addProfile({ ...p, name: p.name, path: `/home/dev/.aven/profiles/${p.name}.yaml` }) };
      }
      case "deleteAgentProfile": {
        const p = this.profiles.get(x.value.name);
        if (!p) throw new Fail(ErrorCode.NOT_FOUND, `profile "${x.value.name}" not found`);
        this.profiles.delete(p.name);
        this.memories.delete(p.name);
        return ok;
      }
      case "listSkillChoices": {
        const skills = [
          { name: "aven", description: "Projects, worktrees, terminals, agents and the user's board in Aven, through the aven command.", source: SkillSource.AVEN },
          ...this.librarySkills.map((s) => ({ ...s, source: SkillSource.LIBRARY, path: `/home/dev/.aven/skills/${s.name}` })),
          ...this.claudeSkills.map((s) => ({ ...s, source: SkillSource.CLAUDE_USER, path: `/home/dev/.claude/skills/${s.name}` })),
        ];
        return { case: "skillChoiceList", value: { skills, libraryDir: "/home/dev/.aven/skills" } };
      }
      case "getAgentMemory":
      case "setAgentMemory": {
        const name = x.value.name;
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Fail(ErrorCode.INVALID_ARGUMENT, `invalid profile name "${name}"`);
        if (x.case === "setAgentMemory") {
          if (x.value.content.length > 16384) throw new Fail(ErrorCode.INVALID_ARGUMENT, `memory is ${x.value.content.length} bytes; the limit is 16384`);
          if (x.value.content) this.memories.set(name, x.value.content);
          else this.memories.delete(name);
        }
        return { case: "agentMemory", value: { name, path: `/home/dev/.aven/profiles/memory/${name}/MEMORY.md`, content: this.memories.get(name) ?? "", limitBytes: 16384 } };
      }
      case "previewAgentProfile": {
        const p = this.profiles.get(x.value.name);
        if (!p) throw new Fail(ErrorCode.NOT_FOUND, `profile "${x.value.name}" not found`);
        const cmd = this.kinds.find((k) => k.id === p.kind)?.command ?? p.kind;
        return {
          case: "agentProfilePreview",
          value: { argv: [cmd, ...(p.model ? ["--model", p.model] : []), ...(x.value.prompt ? [x.value.prompt] : [])], env: ["AVEN_AGENT_ID=agt_preview"] },
        };
      }
      case "getTelegram":
        return { case: "telegramStatus", value: this.telegram };
      case "setTelegramToken": {
        const tok = x.value.token.trim();
        if (!tok) {
          this.setTelegram(create(TelegramStatusSchema, { state: TelegramState.OFF }));
          return { case: "telegramStatus", value: this.telegram };
        }
        if (!/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/.test(tok)) throw new Fail(ErrorCode.INVALID_ARGUMENT, "that is not a bot token");
        this.setTelegram(
          create(TelegramStatusSchema, { ...this.telegram, tokenSet: true, botUsername: "devbox_aven_bot", botName: "Dev box", enabled: true, state: TelegramState.RUNNING, error: "", tokenStorage: "keychain" }),
        );
        return { case: "telegramStatus", value: this.telegram };
      }
      case "setTelegramSettings":
        this.setTelegram(
          create(TelegramStatusSchema, {
            ...this.telegram,
            enabled: x.value.enabled,
            notificationsOnly: x.value.notificationsOnly,
            notificationsOff: x.value.notificationsOff ?? this.telegram.notificationsOff,
            repliesOff: x.value.repliesOff ?? this.telegram.repliesOff,
            state: x.value.enabled ? TelegramState.RUNNING : TelegramState.OFF,
            error: "",
          }),
        );
        return { case: "telegramStatus", value: this.telegram };
      case "createTelegramPairing":
        if (!this.telegram.tokenSet) throw new Fail(ErrorCode.FAILED_PRECONDITION, "no bot token yet");
        return {
          case: "telegramPairing",
          value: { code: "K7QM2X9P", link: `https://t.me/${this.telegram.botUsername}?start=K7QM2X9P`, expiresAtUnixMs: BigInt(Date.now() + this.telegramPairingMs), botUsername: this.telegram.botUsername },
        };
      case "cancelTelegramPairing":
        return ok;
      case "unpairTelegram":
        this.setTelegram(create(TelegramStatusSchema, { ...this.telegram, user: undefined, group: undefined, privateChat: false }));
        return ok;
      case "getRemoteAccess":
        return { case: "remoteAccess", value: this.remoteAccess };
      case "setRemoteAccess": {
        const v = x.value;
        // Like avend: a non-Tailscale address needs the opt-in, and the
        // opt-in cannot go off under a listener on such an address.
        const ts = this.remoteAccess.interfaces.some((i) => i.tailscaleAddresses.includes(v.bindAddress));
        if (v.enabled && !ts && !v.allowNonTailscale) {
          const cur = this.remoteAccess;
          if (cur.enabled && cur.allowNonTailscale && cur.bindAddress === v.bindAddress)
            throw new Fail(ErrorCode.INVALID_ARGUMENT, `remote access is on at ${v.bindAddress}, which is not a Tailscale address; pick a Tailscale address or turn remote access off first`);
          throw new Fail(ErrorCode.INVALID_ARGUMENT, `${v.bindAddress} is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it`);
        }
        this.remoteAccess = create(RemoteAccessSchema, {
          ...this.remoteAccess,
          enabled: v.enabled,
          bindAddress: v.bindAddress,
          port: v.port,
          allowNonTailscale: v.allowNonTailscale,
          urls: v.enabled ? [`http://${v.bindAddress}:${v.port || 7420}/`] : [],
        });
        return { case: "remoteAccess", value: this.remoteAccess };
      }
      case "createPairing":
        if (!this.remoteAccess.enabled) throw new Fail(ErrorCode.INVALID_ARGUMENT, "remote access is off");
        return {
          case: "pairing",
          value: { code: "K7QM2X9P", url: `${this.remoteAccess.urls[0]}pair#s3cr3t`, expiresAtUnixMs: BigInt(Date.now() + 5 * 60_000) },
        };
      case "listDevices":
        return { case: "deviceList", value: { devices: [...this.devices.values()] } };
      case "revokeDevice":
        this.devices.delete(x.value.deviceId);
        return ok;
      case "listVaults":
        return { case: "vaultList", value: { vaults: [...this.vaults.values()] } };
      case "connectVault": {
        const v = x.value;
        const src = v.source;
        const vault = this.addVault({
          name: v.name || "notes",
          inboxFolder: v.inboxFolder || "inbox",
          remoteUrl: src.case === "remoteUrl" ? src.value : src.case === "createGithubRepo" ? `https://github.com/dev/${src.value}.git` : "",
          path: src.case === "localPath" ? src.value : `/home/dev/.aven/vaults/${v.name || "notes"}`,
        });
        return { case: "vault", value: vault };
      }
      case "updateVault": {
        const cur = this.vaults.get(x.value.vaultId);
        if (!cur) throw new Fail(ErrorCode.NOT_FOUND, "vault not found");
        const v = create(VaultSchema, { ...cur, name: x.value.name || cur.name, inboxFolder: x.value.inboxFolder || cur.inboxFolder, defaultForProjectIds: x.value.defaultForProjectIds });
        this.vaults.set(v.id, v);
        return { case: "vault", value: v };
      }
      case "removeVault":
        this.vaults.delete(x.value.vaultId);
        this.emit({ case: "vaultRemoved", value: x.value.vaultId });
        return ok;
      case "syncVault": {
        const cur = this.vaults.get(x.value.vaultId);
        if (!cur) throw new Fail(ErrorCode.NOT_FOUND, "vault not found");
        const v = create(VaultSchema, { ...cur, lastSyncedAtUnixMs: BigInt(Date.now()) });
        this.vaults.set(v.id, v);
        return { case: "vault", value: v };
      }
      case "getVaultIndex": {
        const graph = this.vaultGraphs.get(x.value.vaultId) ?? [];
        return { case: "vaultIndex", value: { notes: graph.map(({ path, title, tags }) => ({ path, title, tags })) } };
      }
      case "getVaultGraph":
        if (!this.vaults.has(x.value.vaultId)) throw new Fail(ErrorCode.NOT_FOUND, "vault not found");
        return { case: "vaultGraph", value: { notes: this.vaultGraphs.get(x.value.vaultId) ?? [] } };
      case "listTranscripts": {
        const cwd = x.value.cwd;
        const list = this.transcripts.map((t) => t.summary).filter((t) => !cwd || t.cwd === cwd);
        return { case: "transcriptList", value: { transcripts: x.value.limit ? list.slice(0, x.value.limit) : list } };
      }
      case "getTranscript": {
        const t = this.transcripts.find((t) => t.summary.path === x.value.path);
        if (!t) throw new Fail(ErrorCode.NOT_FOUND, "transcript not found");
        return { case: "transcript", value: { summary: t.summary, messages: t.messages } };
      }
      case "distill":
        if (!this.vaults.has(x.value.vaultId)) throw new Fail(ErrorCode.NOT_FOUND, "vault not found");
        return { case: "distillDraft", value: this.distillDraft(x.value) };
      case "saveNotes":
        return { case: "saveNotesResult", value: { commitSha: "3f2a9c1e", pushed: x.value.push } };
      case "assistantSend":
      case "watchAssistantThread": {
        // Like avend: the run does not belong to this stream; cancel or a
        // dropped link only detaches it.
        const id = f.id;
        const write: Write = (value, end) => {
          if (!c.streams.has(id)) return false;
          if (end) c.streams.delete(id);
          c.reply({ id, end: end ?? false, body: { case: "assistantEvent", value } });
          return true;
        };
        c.streams.set(id, { owner: this, kind: x.case, stop: () => this.assistant.detach(write) });
        try {
          if (x.case === "assistantSend") this.assistant.send(x.value, write);
          else if (!this.assistant.watch(x.value.threadId, write)) {
            // Nothing runs: the stream ends at once.
            c.streams.delete(id);
            c.reply({ id, end: true });
          }
        } catch (e) {
          c.streams.delete(id);
          throw e;
        }
        return undefined;
      }
      case "stopAssistantRun":
        this.assistant.stopRun(x.value.threadId);
        return ok;
      case "resolveAssistantAction": {
        const id = f.id;
        this.assistant.resolve(x.value.actionId, x.value.run, (value) => c.reply({ id, end: true, body: { case: "assistantAction", value } }), x.value.alwaysAllow);
        return undefined;
      }
      case "listAssistantThreads":
        return { case: "assistantThreadList", value: { threads: this.assistant.list() } };
      case "getAssistantThread":
        return { case: "assistantThread", value: this.assistant.get(x.value.threadId) };
      case "deleteAssistantThread":
        this.assistant.delete(x.value.threadId);
        return ok;
      case "getAssistantSettings":
        return { case: "assistantSettings", value: this.assistant.settings };
      case "setAssistantSettings":
        return { case: "assistantSettings", value: this.assistant.setSettings(x.value.cli, x.value.model, x.value) };
      case "getCoderStatus":
        return { case: "coderStatus", value: this.coder };
      case "listCoderWorkspaces":
        this.needCoder();
        return { case: "coderWorkspaceList", value: { workspaces: [...this.coderWorkspaces.values()] } };
      case "startCoderWorkspace":
      case "stopCoderWorkspace": {
        this.needCoder();
        const ws = this.coderWorkspace(x.value.workspace);
        const starting = x.case === "startCoderWorkspace";
        const next = create(CoderWorkspaceSchema, { ...ws, status: starting ? CoderWorkspaceStatus.STARTING : CoderWorkspaceStatus.STOPPING });
        this.coderWorkspaces.set(ws.id, next);
        setTimeout(() => {
          const cur = this.coderWorkspaces.get(ws.id);
          if (cur) this.coderWorkspaces.set(ws.id, create(CoderWorkspaceSchema, { ...cur, status: starting ? CoderWorkspaceStatus.RUNNING : CoderWorkspaceStatus.STOPPED }));
        }, 0);
        return { case: "coderWorkspace", value: next };
      }
      default:
        throw new Fail(ErrorCode.UNIMPLEMENTED, `${x.case} is not implemented`);
    }
  }

  private forStreams(kind: string, target: string | undefined, fn: (c: Conn, id: bigint) => void): void {
    for (const c of this.conns) {
      if (c.closed) continue;
      for (const [id, s] of [...c.streams]) {
        if (s.owner === this && s.kind === kind && (target === undefined || s.target === target)) fn(c, id);
      }
    }
  }

  /** Unique across every fake daemon, like real ids are across machines. */
  private id(prefix: string): string {
    this.nextId++;
    return `${prefix}_${(nextGlobalId++).toString().padStart(4, "0")}`;
  }
}

let nextGlobalId = 1;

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
  const conn: Connection & { connect(): AvenClient; disconnect(reason?: string): void; retries: number } = {
    retries: 0,
    current: () => status,
    subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)),
    retry() {
      conn.retries++;
    },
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

/** A small fuzzy match for the fake find_files: base name first, then the path. */
function fuzzy(q: string, path: string): { ok: boolean; score: number; positions: number[] } {
  const lower = path.toLowerCase();
  const cut = path.lastIndexOf("/") + 1;
  const from = (start: number) => {
    const positions: number[] = [];
    let at = start;
    for (const ch of q) {
      const i = lower.indexOf(ch, at);
      if (i < 0) return null;
      positions.push(i);
      at = i + 1;
    }
    return positions;
  };
  const base = from(cut);
  if (base) return { ok: true, score: 1000 - path.length, positions: base };
  const any = from(0);
  return any ? { ok: true, score: -path.length, positions: any } : { ok: false, score: 0, positions: [] };
}

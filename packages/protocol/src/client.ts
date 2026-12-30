import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type {
  AddAvenViewsRequestSchema,
  ConnectVaultRequestSchema,
  DistillDraft,
  DistillRequestSchema,
  DraftNote,
  DraftNoteSchema,
  ExportGraphCanvasRequestSchema,
  GraphNote,
  SaveNotesRequestSchema,
  SaveNotesResult,
  Transcript,
  TranscriptSummary,
  UpdateVaultRequestSchema,
  Vault,
  VaultNote,
} from "./gen/aven/v1/knowledge_pb.js";
import type {
  AgentProfile,
  AgentProfileList,
  AgentProfilePreview,
  AgentMemory,
  SkillChoiceList,
  AgentProfileSchema,
} from "./gen/aven/v1/profiles_pb.js";
import type {
  AssistantAction,
  AssistantEvent,
  AssistantSendRequestSchema,
  AssistantSettings,
  AssistantThread,
  AssistantThreadDetail,
  AssistantToolCallRequestSchema,
  AssistantToolResult,
  SetAssistantSettingsRequestSchema,
} from "./gen/aven/v1/assistant_pb.js";
import type { Device, Pairing, RemoteAccess, SetRemoteAccessRequestSchema } from "./gen/aven/v1/access_pb.js";
import type {
  AgentSkills,
  AgentSkillTarget,
  Dispatch,
  Interaction,
  OrchestrationMessage,
  OrchestrationSettings,
  SetOrchestrationSettingsRequestSchema,
} from "./gen/aven/v1/orchestration_pb.js";
import type {
  AgentKind,
  AgentSettings,
  SetAgentSettingsRequestSchema,
  Agent,
  ListAgentsRequestSchema,
  StartAgentRequestSchema,
} from "./gen/aven/v1/agents_pb.js";
import type { AddBoardItemRequestSchema, Board, BoardItem, BoardList, UpdateBoardItemRequestSchema } from "./gen/aven/v1/board_pb.js";
import type { AgentChat, ChatAttachment, ChatCommands, ChatImageData, ChatPanel, ChatShellOutput } from "./gen/aven/v1/chat_pb.js";
import {
  ClientFrameSchema,
  ErrorCode,
  ServerFrameSchema,
  type Event,
  type GetInfoResponse,
  type Heartbeat,
  type ServerFrame,
  type UpgradeDaemonResult,
} from "./gen/aven/v1/daemon_pb.js";
import type {
  CheckLog,
  GitHubAvatar,
  CreatePullRequestRequestSchema,
  GetCheckLogRequestSchema,
  GitHubStatus,
  PullRequest,
  RefreshPullRequestsRequestSchema,
  WorktreePullRequest,
} from "./gen/aven/v1/github_pb.js";
import type {
  ContentMatches,
  DirListing,
  FileChange,
  FileChunk,
  FilePreview,
  FileEntry,
  FindFilesRequestSchema,
  FoundFiles,
  GitPathStatusList,
  ResolvedPath,
  ListDirRequestSchema,
  OpenFilePreviewRequestSchema,
  ReadFileRequestSchema,
  RenamePathRequestSchema,
  SearchContentRequestSchema,
  StartTransferRequestSchema,
  Transfer,
  WatchPathRequestSchema,
  WriteFileRequestSchema,
} from "./gen/aven/v1/files_pb.js";
import type {
  BrowserInstance,
  BrowserList,
  ListeningPort,
  PortForward,
  PortForwardList,
  StartBrowserRequestSchema,
  StartPortForwardRequestSchema,
} from "./gen/aven/v1/ports_pb.js";
import type {
  AddMachineRequestSchema,
  CoderStatus,
  CoderWorkspace,
  Machine,
  SshConfigHost,
} from "./gen/aven/v1/machines_pb.js";
import type {
  AddProjectRequestSchema,
  CreateProjectRequestSchema,
  UpdateProjectRequestSchema,
  CloneEvent,
  CloneProjectRequestSchema,
  CreateWorktreeRequestSchema,
  GitChanges,
  GitCommitRequestSchema,
  GitCommitResult,
  GitDiff,
  GitDiffRequestSchema,
  ReadGitFileRequestSchema,
  GitDiscardRequestSchema,
  GitStageRequestSchema,
  GitUnstageRequestSchema,
  Project,
  ProjectSettings,
  ProjectSetup,
  RemoveWorktreeRequestSchema,
  Worktree,
  WorktreeInfo,
} from "./gen/aven/v1/projects_pb.js";
import type {
  CreateSessionRequestSchema,
  ListSessionsRequestSchema,
  Session,
  SessionOutput,
} from "./gen/aven/v1/sessions_pb.js";

import type { SetUsageSettingsRequestSchema, UsageSettings, UsageSnapshot } from "./gen/aven/v1/usage_pb.js";
import type { TelegramPairing, TelegramStatus } from "./gen/aven/v1/telegram_pb.js";
import type { MachineStats } from "./gen/aven/v1/stats_pb.js";

type Init<S extends Parameters<typeof create>[0]> = MessageInitShape<S>;

/** Carries binary frames between a client and one daemon. */
export interface Transport {
  send(data: Uint8Array): void;
  /** Returns an unsubscribe function. */
  onMessage(cb: (data: Uint8Array) => void): () => void;
  /** Fires once when the transport can no longer carry frames. */
  onClose(cb: (reason: string) => void): () => void;
}

/** The daemon answered with an Error frame, or the connection dropped. */
export class AvenError extends Error {
  constructor(
    readonly code: ErrorCode | "closed",
    message: string,
  ) {
    super(message);
    this.name = "AvenError";
  }
}

/** A ClientFrame call, e.g. `{ case: "listProjects", value: {} }`. */
export type Call = NonNullable<MessageInitShape<typeof ClientFrameSchema>["call"]>;
type Body = ServerFrame["body"];
/** Response body types by ServerFrame body case. */
export type Bodies = { [K in NonNullable<Body["case"]>]: Extract<Body, { case: K }>["value"] };

interface Pending {
  onFrame(f: ServerFrame): void;
  onClose(err: AvenError): void;
}

export interface Subscription {
  cancel(): void;
  /** Resolves when the stream ends normally or is cancelled; rejects on error. */
  done: Promise<void>;
}

/** Connection state shared by a client and its machine-scoped views. */
class Core {
  nextId = 1n;
  pending = new Map<bigint, Pending>();
  closed: AvenError | null = null;
  unsubs: Array<() => void>;

  constructor(readonly transport: Transport) {
    this.unsubs = [
      transport.onMessage((data) => this.handle(data)),
      transport.onClose((reason) => this.shutdown(reason)),
    ];
  }

  handle(data: Uint8Array): void {
    let f: ServerFrame;
    try {
      f = fromBinary(ServerFrameSchema, data);
    } catch {
      return; // ignore malformed frames; the daemon never sends them
    }
    const p = this.pending.get(f.id);
    if (!p) return;
    if (f.end || f.body.case === "error") this.pending.delete(f.id);
    p.onFrame(f);
  }

  shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = new AvenError("closed", reason);
    for (const u of this.unsubs) u();
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.onClose(this.closed);
  }
}

export class AvenClient {
  private readonly core: Core;

  /**
   * @param transport the link to the host daemon
   * @param machine target machine id; "" is the host itself. Prefer
   *   `forMachine` to make scoped clients that share one connection.
   */
  constructor(transport: Transport | Core, readonly machine = "") {
    this.core = transport instanceof Core ? transport : new Core(transport);
  }

  /** A client for a remote machine, sharing this client's connection. */
  forMachine(machineId: string): AvenClient {
    return new AvenClient(this.core, machineId);
  }

  // --- daemon ---

  getInfo(): Promise<GetInfoResponse> {
    return this.request({ case: "getInfo", value: {} }, "getInfo");
  }

  /**
   * Replaces the daemon with the avend at binaryPath in place (Linux,
   * macOS): terminals and agents keep running. The connection drops after
   * the answer; reconnect. A daemon that predates the call answers
   * UNIMPLEMENTED.
   */
  upgradeDaemon(binaryPath: string): Promise<UpgradeDaemonResult> {
    return this.request({ case: "upgradeDaemon", value: { binaryPath } }, "upgradeDaemonResult");
  }

  watchHeartbeat(intervalMs: number, onBeat: (hb: Heartbeat) => void): Subscription {
    return this.subscribe({ case: "watchHeartbeat", value: { intervalMs } }, "heartbeat", onBeat);
  }

  /**
   * Every state change on the daemon. List first, then apply events. If the
   * stream ends with an error (client fell behind), list again and re-watch.
   */
  watchEvents(onEvent: (e: Event) => void): Subscription {
    return this.subscribe({ case: "watchEvents", value: {} }, "event", onEvent);
  }

  // --- projects and worktrees ---

  async listProjects(): Promise<Project[]> {
    return (await this.request({ case: "listProjects", value: {} }, "projectList")).projects;
  }

  addProject(req: Init<typeof AddProjectRequestSchema>): Promise<Project> {
    return this.request({ case: "addProject", value: req }, "project");
  }

  /**
   * Creates <parentDir or the projects folder>/<name> on this client's
   * machine as a new git repository (branch main, one empty commit) and
   * adds it as a project.
   */
  createProject(req: Init<typeof CreateProjectRequestSchema>): Promise<Project> {
    return this.request({ case: "createProject", value: req }, "project");
  }

  /**
   * Clones a repository on this client's machine and adds it as a project:
   * progress events, then one project or failure event, then the end.
   * Cancel kills git and removes the partial clone.
   */
  cloneProject(req: Init<typeof CloneProjectRequestSchema>, onEvent: (e: CloneEvent) => void): Subscription {
    return this.subscribe({ case: "cloneProject", value: req }, "cloneEvent", onEvent);
  }

  /** This machine's project settings (projects folder for clones). */
  getProjectSettings(): Promise<ProjectSettings> {
    return this.request({ case: "getProjectSettings", value: {} }, "projectSettings");
  }

  /** An empty projectsDir resets it to the default (~/aven/projects). */
  setProjectSettings(projectsDir: string): Promise<ProjectSettings> {
    return this.request({ case: "setProjectSettings", value: { projectsDir } }, "projectSettings");
  }

  /** The setup script a new worktree of the project runs, and marker files in its main checkout. */
  getProjectSetup(projectId: string): Promise<ProjectSetup> {
    return this.request({ case: "getProjectSetup", value: { projectId } }, "projectSetup");
  }

  /** Stores the project's setup script in Aven (not in the repo); an empty script removes it. */
  setProjectSetupScript(projectId: string, script: string): Promise<ProjectSetup> {
    return this.request({ case: "setProjectSetupScript", value: { projectId, script } }, "projectSetup");
  }

  /** Sets the sidebar order of this machine's projects: projectIds[i] gets sortOrder i+1. */
  async reorderProjects(projectIds: string[]): Promise<void> {
    await this.request({ case: "reorderProjects", value: { projectIds } }, "ok");
  }

  /** Sets the sidebar order of one project's worktrees; every id must be a worktree of projectId. */
  async reorderWorktrees(projectId: string, worktreeIds: string[]): Promise<void> {
    await this.request({ case: "reorderWorktrees", value: { projectId, worktreeIds } }, "ok");
  }

  /**
   * Changes the project's settings: each field given is changed (name, default base branch, logo, icon color),
   * the others kept. An empty logo or iconColor goes back to automatic. Answers the updated project.
   */
  updateProject(req: Init<typeof UpdateProjectRequestSchema>): Promise<Project> {
    return this.request({ case: "updateProject", value: req }, "project");
  }

  /** The local branches of the project's main checkout, sorted. */
  async listBranches(projectId: string): Promise<string[]> {
    return (await this.request({ case: "listBranches", value: { projectId } }, "branchList")).branches;
  }

  async removeProject(projectId: string): Promise<void> {
    await this.request({ case: "removeProject", value: { projectId } }, "ok");
  }

  async listWorktrees(projectId = ""): Promise<Worktree[]> {
    return (await this.request({ case: "listWorktrees", value: { projectId } }, "worktreeList")).worktrees;
  }

  createWorktree(req: Init<typeof CreateWorktreeRequestSchema>): Promise<Worktree> {
    return this.request({ case: "createWorktree", value: req }, "worktree");
  }

  async removeWorktree(req: Init<typeof RemoveWorktreeRequestSchema>): Promise<void> {
    await this.request({ case: "removeWorktree", value: req }, "ok");
  }

  // --- terminal sessions ---

  /** Sessions of one worktree (or all with ""); pass a request to filter, e.g. `{ instant: true }`. */
  async listSessions(filter: string | Init<typeof ListSessionsRequestSchema> = ""): Promise<Session[]> {
    const value = typeof filter === "string" ? { worktreeId: filter } : filter;
    return (await this.request({ case: "listSessions", value }, "sessionList")).sessions;
  }

  createSession(req: Init<typeof CreateSessionRequestSchema>): Promise<Session> {
    return this.request({ case: "createSession", value: req }, "session");
  }

  /**
   * Scrollback after `afterSeq` (0 = all), then live output. Keep the last
   * `seq` seen to resume without duplicates after a reconnect.
   */
  attachSession(sessionId: string, afterSeq: bigint, onOutput: (o: SessionOutput) => void): Subscription {
    return this.subscribe({ case: "attachSession", value: { sessionId, afterSeq } }, "sessionOutput", onOutput);
  }

  /**
   * Input for a terminal. With `submit`, data is text then Enter (a final
   * "\r"): the daemon that owns the terminal writes the Enter on its own
   * after a pause, so an agent TUI does not fold it into a paste.
   */
  async writeSession(sessionId: string, data: Uint8Array, opts: { submit?: boolean } = {}): Promise<void> {
    await this.request({ case: "writeSession", value: { sessionId, data, submit: opts.submit ?? false } }, "ok");
  }

  async resizeSession(sessionId: string, cols: number, rows: number): Promise<void> {
    await this.request({ case: "resizeSession", value: { sessionId, cols, rows } }, "ok");
  }

  /** The newest buffered output (at most maxBytes, default and cap 256 KiB), without attaching. */
  readSessionTail(sessionId: string, maxBytes = 0, opts: { screen?: boolean; scrollbackLines?: number } = {}): Promise<SessionOutput> {
    return this.request({ case: "readSessionTail", value: { sessionId, maxBytes, screen: opts.screen ?? false, scrollbackLines: opts.scrollbackLines ?? 0 } }, "sessionOutput");
  }

  /** Signals a running session; with forget, drops an exited one. */
  async killSession(sessionId: string, forget = false): Promise<void> {
    await this.request({ case: "killSession", value: { sessionId, forget } }, "ok");
  }

  // --- agents ---

  async listAgentKinds(): Promise<AgentKind[]> {
    return (await this.request({ case: "listAgentKinds", value: {} }, "agentKindList")).kinds;
  }

  async listAgents(req: Init<typeof ListAgentsRequestSchema> = {}): Promise<Agent[]> {
    return (await this.request({ case: "listAgents", value: req }, "agentList")).agents;
  }

  startAgent(req: Init<typeof StartAgentRequestSchema>): Promise<Agent> {
    return this.request({ case: "startAgent", value: req }, "agent");
  }

  /** This machine's agent settings (skip permission prompts, default on). */
  getAgentSettings(): Promise<AgentSettings> {
    return this.request({ case: "getAgentSettings", value: {} }, "agentSettings");
  }

  /** Changes the fields set in req; the rest stay as they are. */
  setAgentSettings(req: Init<typeof SetAgentSettingsRequestSchema>): Promise<AgentSettings> {
    return this.request({ case: "setAgentSettings", value: req }, "agentSettings");
  }

  /**
   * Starts an ended agent again as a new session of the same agent (same
   * worktree, profile, argv and skip mode, no prompt); with resume it
   * continues the CLI's conversation. Refused while the agent runs.
   */
  /** Starts an agent waiting for its worktree's setup, or whose setup failed, without waiting. */
  startAgentNow(agentId: string, cols = 120, rows = 32): Promise<Agent> {
    return this.request({ case: "startAgentNow", value: { agentId, cols, rows } }, "agent");
  }

  restartAgent(agentId: string, resume: boolean, cols = 120, rows = 32): Promise<Agent> {
    return this.request({ case: "restartAgent", value: { agentId, resume, cols, rows } }, "agent");
  }

  /** Worker dispatches agents started through `aven orchestration`; coordinator (agent or session id) filters. */
  async listDispatches(coordinator = ""): Promise<Dispatch[]> {
    return (await this.request({ case: "listDispatches", value: { coordinator } }, "dispatchList")).dispatches;
  }

  /** Stops a dispatch's worker agent; the dispatch becomes STOPPED. */
  stopDispatch(dispatchId: string): Promise<Dispatch> {
    return this.request({ case: "stopDispatch", value: { dispatchId } }, "dispatch");
  }

  /** Orchestration messages, newest first; party (agent or session id) filters. */
  async listOrchestrationMessages(party = "", limit = 0): Promise<OrchestrationMessage[]> {
    return (await this.request({ case: "listOrchestrationMessages", value: { party, limit } }, "orchestrationMessageList")).messages;
  }

  /**
   * Who acted on which terminal, agent or dispatch, oldest first (the
   * project graph): projectId empty lists every project's. An older
   * daemon answers UNIMPLEMENTED.
   */
  async listInteractions(projectId = "", limit = 0): Promise<Interaction[]> {
    return (await this.request({ case: "listInteractions", value: { projectId, limit } }, "interactionList")).interactions;
  }

  async markOrchestrationMessagesRead(messageIds: string[]): Promise<void> {
    await this.request({ case: "markOrchestrationMessagesRead", value: { messageIds } }, "ok");
  }

  getOrchestrationSettings(): Promise<OrchestrationSettings> {
    return this.request({ case: "getOrchestrationSettings", value: {} }, "orchestrationSettings");
  }

  /** Changes the fields set in req; the rest stay as they are. */
  setOrchestrationSettings(req: Init<typeof SetOrchestrationSettingsRequestSchema>): Promise<OrchestrationSettings> {
    return this.request({ case: "setOrchestrationSettings", value: req }, "orchestrationSettings");
  }

  getAgentSkills(): Promise<AgentSkills> {
    return this.request({ case: "getAgentSkills", value: {} }, "agentSkills");
  }

  /** Writes (or removes) the Aven skill for one agent CLI; only on the user's click. */
  installAgentSkill(target: AgentSkillTarget, remove = false): Promise<AgentSkills> {
    return this.request({ case: "installAgentSkill", value: { target, remove } }, "agentSkills");
  }

  async stopAgent(agentId: string): Promise<void> {
    await this.request({ case: "stopAgent", value: { agentId } }, "ok");
  }

  /**
   * An agent's conversation, read from its CLI's transcript on its machine
   * (Claude Code, Codex): the first frame holds the newest `limit` messages
   * and the state, later frames what changed. Merge messages by index; on
   * `replace` drop what you hold first. Other kinds fail FAILED_PRECONDITION.
   */
  watchAgentChat(agentId: string, onChat: (c: AgentChat) => void, limit = 0): Subscription {
    return this.subscribe({ case: "watchAgentChat", value: { agentId, limit } }, "agentChat", onChat);
  }

  /** Older messages of an agent's conversation: up to `limit` before `beforeIndex`. */
  async readAgentChat(agentId: string, beforeIndex: number, limit = 0): Promise<AgentChat> {
    return this.request({ case: "readAgentChat", value: { agentId, beforeIndex, limit } }, "agentChat");
  }

  /** The bytes of a chat message's image (ChatMessage.images[part]), read again from the transcript. */
  readChatImage(agentId: string, index: number, part: number): Promise<ChatImageData> {
    return this.request({ case: "readChatImage", value: { agentId, index, part } }, "chatImageData");
  }

  /** Saves an image on the agent's machine for a message (PNG, JPEG, GIF or WebP, at most 8 MB); returns its path there. */
  attachChatImage(agentId: string, data: Uint8Array): Promise<ChatAttachment> {
    return this.request({ case: "attachChatImage", value: { agentId, data } }, "chatAttachment");
  }

  /** Sends a message with images: each attachment's path is pasted into the agent's terminal, then the text and Enter. */
  async sendAgentChat(agentId: string, text: string, attachments: string[]): Promise<void> {
    await this.request({ case: "sendAgentChat", value: { agentId, text, attachments } }, "ok");
  }

  /** Changes a Claude Code agent's model, effort or permission mode by driving its CLI; empty fields stay. */
  async setAgentChatMode(agentId: string, mode: { model?: string; effort?: string; permissionMode?: string }): Promise<void> {
    await this.request({ case: "setAgentChatMode", value: { agentId, model: mode.model ?? "", effort: mode.effort ?? "", permissionMode: mode.permissionMode ?? "" } }, "ok");
  }

  /**
   * Opens a read-only panel ("/usage", "/status") in a Claude Code agent's terminal, copies its text from the screen
   * and closes it; the daemon keeps it and sends it with watch_agent_chat too.
   */
  async runAgentChatPanel(agentId: string, command: string): Promise<ChatPanel> {
    return this.request({ case: "runAgentChatPanel", value: { agentId, command } }, "chatPanel");
  }

  /** Clears a message taken back (AgentChatState.takenBackIndex) from the terminal's input line and returns its text. */
  async takeBackAgentChat(agentId: string): Promise<string> {
    return (await this.request({ case: "takeBackAgentChat", value: { agentId } }, "chatTakenBack")).text;
  }

  /** The end of a background shell's output (AgentChatState.shells); maxBytes 0: the most the daemon sends (64 KB). */
  readAgentShell(agentId: string, shellId: string, maxBytes = 0): Promise<ChatShellOutput> {
    return this.request({ case: "readAgentShell", value: { agentId, shellId, maxBytes } }, "chatShellOutput");
  }

  /** Stops one background shell through Claude Code's own list of tasks; resolves once the CLI says it stopped. */
  async stopAgentShell(agentId: string, shellId: string): Promise<void> {
    await this.request({ case: "stopAgentShell", value: { agentId, shellId } }, "ok");
  }

  /** The slash commands an agent's CLI offers (built-ins, custom commands, skills), for the composer's "/" menu. */
  async listChatCommands(agentId: string): Promise<ChatCommands> {
    return this.request({ case: "listChatCommands", value: { agentId } }, "chatCommands");
  }

  // --- Boards: what waits on the user ---

  /** Open items and the newest closed ones; projectId unset lists every board, "" the one of no project. An older daemon answers UNIMPLEMENTED. */
  listBoard(projectId?: string, doneLimit = 0): Promise<BoardList> {
    return this.request({ case: "listBoard", value: { ...(projectId === undefined ? {} : { projectId }), doneLimit } }, "boardList");
  }

  addBoardItem(req: Init<typeof AddBoardItemRequestSchema>): Promise<BoardItem> {
    return this.request({ case: "addBoardItem", value: req }, "boardItem");
  }

  /** Changes the fields set; columnId also reopens a closed item. */
  updateBoardItem(req: Init<typeof UpdateBoardItemRequestSchema>): Promise<BoardItem> {
    return this.request({ case: "updateBoardItem", value: req }, "boardItem");
  }

  closeBoardItem(itemId: string, resolution = ""): Promise<BoardItem> {
    return this.request({ case: "closeBoardItem", value: { itemId, resolution } }, "boardItem");
  }

  /** The user does not need it: it closes, and an agent waiting for it is told to decide itself. updateBoardItem's columnId undoes it. */
  dismissBoardItem(itemId: string): Promise<BoardItem> {
    return this.request({ case: "dismissBoardItem", value: { itemId } }, "boardItem");
  }

  /** Merges an item into the one its duplicateOf names, which this answers with; updateBoardItem's columnId undoes it. */
  mergeBoardItem(itemId: string): Promise<BoardItem> {
    return this.request({ case: "mergeBoardItem", value: { itemId } }, "boardItem");
  }

  async deleteBoardItem(itemId: string): Promise<void> {
    await this.request({ case: "deleteBoardItem", value: { itemId } }, "ok");
  }

  /** Sends the answer to the asking agent's chat; with no running agent it closes the item. */
  answerBoardItem(itemId: string, text: string): Promise<BoardItem> {
    return this.request({ case: "answerBoardItem", value: { itemId, text } }, "boardItem");
  }

  /** Hands the item to a running agent; without agentId, to a new one in a new worktree. */
  handOffBoardItem(itemId: string, agentId = ""): Promise<BoardItem> {
    return this.request({ case: "handOffBoardItem", value: { itemId, agentId } }, "boardItem");
  }

  /** Adds a column, or renames columnId. */
  saveBoardColumn(projectId: string, name: string, columnId = ""): Promise<Board> {
    return this.request({ case: "saveBoardColumn", value: { projectId, name, columnId } }, "board");
  }

  /** Its items move to Inbox. */
  removeBoardColumn(columnId: string): Promise<Board> {
    return this.request({ case: "removeBoardColumn", value: { columnId } }, "board");
  }

  /** Deletes the board's closed items. */
  clearBoardHistory(projectId: string): Promise<Board> {
    return this.request({ case: "clearBoardHistory", value: { projectId } }, "board");
  }

  // --- GitHub pull requests ---

  getGitHubStatus(): Promise<GitHubStatus> {
    return this.request({ case: "getGithubStatus", value: {} }, "githubStatus");
  }

  async listPullRequests(projectId = ""): Promise<WorktreePullRequest[]> {
    return (await this.request({ case: "listPullRequests", value: { projectId } }, "worktreePullRequestList")).items;
  }

  async refreshPullRequests(req: Init<typeof RefreshPullRequestsRequestSchema> = {}): Promise<void> {
    await this.request({ case: "refreshPullRequests", value: req }, "ok");
  }

  createPullRequest(req: Init<typeof CreatePullRequestRequestSchema>): Promise<PullRequest> {
    return this.request({ case: "createPullRequest", value: req }, "pullRequest");
  }

  getCheckLog(req: Init<typeof GetCheckLogRequestSchema>): Promise<CheckLog> {
    return this.request({ case: "getCheckLog", value: req }, "checkLog");
  }

  /** A GitHub owner's avatar, cached by the host daemon; NOT_FOUND when it has none or is offline. */
  getGithubAvatar(owner: string): Promise<GitHubAvatar> {
    return this.request({ case: "getGithubAvatar", value: { owner } }, "githubAvatar");
  }

  // --- remote machines (host daemon) ---

  async listMachines(): Promise<Machine[]> {
    return (await this.request({ case: "listMachines", value: {} }, "machineList")).machines;
  }

  addMachine(req: Init<typeof AddMachineRequestSchema>): Promise<Machine> {
    return this.request({ case: "addMachine", value: req }, "machine");
  }

  async removeMachine(machineId: string): Promise<void> {
    await this.request({ case: "removeMachine", value: { machineId } }, "ok");
  }

  connectMachine(machineId: string): Promise<Machine> {
    return this.request({ case: "connectMachine", value: { machineId } }, "machine");
  }

  async disconnectMachine(machineId: string, stopRemoteDaemon = false): Promise<void> {
    await this.request({ case: "disconnectMachine", value: { machineId, stopRemoteDaemon } }, "ok");
  }

  /**
   * Restarts a connected machine's old avend on the host's version now
   * (its update waits or failed), stopping its terminals and agents. The
   * machine reconnects in the background.
   */
  restartMachineDaemon(machineId: string): Promise<Machine> {
    return this.request({ case: "restartMachineDaemon", value: { machineId } }, "machine");
  }

  async listSshConfigHosts(): Promise<SshConfigHost[]> {
    return (await this.request({ case: "listSshConfigHosts", value: {} }, "sshConfigHostList")).hosts;
  }

  getCoderStatus(): Promise<CoderStatus> {
    return this.request({ case: "getCoderStatus", value: {} }, "coderStatus");
  }

  async listCoderWorkspaces(): Promise<CoderWorkspace[]> {
    return (await this.request({ case: "listCoderWorkspaces", value: {} }, "coderWorkspaceList")).workspaces;
  }

  /** Resolves once the start build is queued; follow progress via list or machine events. */
  startCoderWorkspace(workspace: string): Promise<CoderWorkspace> {
    return this.request({ case: "startCoderWorkspace", value: { workspace } }, "coderWorkspace");
  }

  stopCoderWorkspace(workspace: string): Promise<CoderWorkspace> {
    return this.request({ case: "stopCoderWorkspace", value: { workspace } }, "coderWorkspace");
  }

  // --- files (any machine) and transfers (host) ---

  listDir(req: Init<typeof ListDirRequestSchema>): Promise<DirListing> {
    return this.request({ case: "listDir", value: req }, "dirListing");
  }

  statPath(path: string): Promise<FileEntry> {
    return this.request({ case: "statPath", value: { path } }, "fileEntry");
  }

  readFile(req: Init<typeof ReadFileRequestSchema>): Promise<FileChunk> {
    return this.request({ case: "readFile", value: req }, "fileChunk");
  }

  writeFile(req: Init<typeof WriteFileRequestSchema>): Promise<FileEntry> {
    return this.request({ case: "writeFile", value: req }, "fileEntry");
  }

  /** mode: permission bits for the folder this creates (0 = 0755 minus umask); an existing folder keeps its own. */
  async makeDir(path: string, parents = true, mode = 0): Promise<void> {
    await this.request({ case: "makeDir", value: { path, parents, mode } }, "ok");
  }

  async renamePath(req: Init<typeof RenamePathRequestSchema>): Promise<void> {
    await this.request({ case: "renamePath", value: req }, "ok");
  }

  async deletePath(path: string, recursive = false): Promise<void> {
    await this.request({ case: "deletePath", value: { path, recursive } }, "ok");
  }

  watchPath(req: Init<typeof WatchPathRequestSchema>, onChange: (c: FileChange) => void): Subscription {
    return this.subscribe({ case: "watchPath", value: req }, "fileChange", onChange);
  }

  /** Fuzzy file-name search under root; resolves with the ranked list. Abort to cancel. */
  findFiles(req: Init<typeof FindFilesRequestSchema>, signal?: AbortSignal): Promise<FoundFiles> {
    return new Promise((resolve, reject) => {
      let result: FoundFiles | null = null;
      const sub = this.subscribe({ case: "findFiles", value: req }, "foundFiles", (f) => (result = f));
      const abort = () => sub.cancel();
      signal?.addEventListener("abort", abort, { once: true });
      sub.done.then(
        () => (signal?.aborted ? reject(abortReason(signal)) : result ? resolve(result) : reject(new AvenError(ErrorCode.INTERNAL, "find_files ended without results"))),
        reject,
      ).finally(() => signal?.removeEventListener("abort", abort));
    });
  }

  /** Text search under root: batches of matches stream to onBatch; the last has done set. Cancel when the query changes. */
  searchContent(req: Init<typeof SearchContentRequestSchema>, onBatch: (m: ContentMatches) => void): Subscription {
    return this.subscribe({ case: "searchContent", value: req }, "contentMatches", onBatch);
  }

  /** Which of these texts name a file or folder (file links): one answer per path, in order, path "" for none. */
  async resolvePaths(root: string, cwd: string, paths: string[]): Promise<ResolvedPath[]> {
    return (await this.request({ case: "resolvePaths", value: { root, cwd, paths } }, "resolvedPaths")).paths;
  }

  /** Changed, untracked and ignored paths under root (git status), relative to it. */
  gitPathStatus(root: string): Promise<GitPathStatusList> {
    return this.request({ case: "gitPathStatus", value: { root } }, "gitPathStatusList");
  }

  /** A worktree's staged, unstaged, untracked and conflicted files with line counts (read-only). */
  gitChanges(worktreeId: string): Promise<GitChanges> {
    return this.request({ case: "gitChanges", value: { worktreeId } }, "gitChanges");
  }

  /** The unified diff of one path in a worktree: staged, or the work tree against the index. */
  gitDiff(req: Init<typeof GitDiffRequestSchema>): Promise<GitDiff> {
    return this.request({ case: "gitDiff", value: req }, "gitDiff");
  }

  /** A chunk of one path at a revision ("HEAD") or, with rev empty, in the index: the old side of a binary diff. */
  readGitFile(req: Init<typeof ReadGitFileRequestSchema>): Promise<FileChunk> {
    return this.request({ case: "readGitFile", value: req }, "fileChunk");
  }

  /** Stages paths (or all) in a worktree with `git add`; paths are literal, relative to the worktree. */
  async gitStage(req: Init<typeof GitStageRequestSchema>): Promise<void> {
    await this.request({ case: "gitStage", value: req }, "ok");
  }

  /** Takes paths (or all) out of the index; the work tree is untouched. */
  async gitUnstage(req: Init<typeof GitUnstageRequestSchema>): Promise<void> {
    await this.request({ case: "gitUnstage", value: req }, "ok");
  }

  /** Restores tracked paths from the index; deletes untracked ones only with deleteUntracked. */
  async gitDiscard(req: Init<typeof GitDiscardRequestSchema>): Promise<void> {
    await this.request({ case: "gitDiscard", value: req }, "ok");
  }

  /** Commits what is staged with the user's git (hooks, signing). A refusal is FAILED_PRECONDITION with git's output. */
  gitCommit(req: Init<typeof GitCommitRequestSchema>): Promise<GitCommitResult> {
    return this.request({ case: "gitCommit", value: req }, "gitCommitResult");
  }

  /** Branch, upstream with ahead/behind, HEAD and remote URL of a worktree. */
  worktreeInfo(worktreeId: string): Promise<WorktreeInfo> {
    return this.request({ case: "worktreeInfo", value: { worktreeId } }, "worktreeInfo");
  }

  /** Host only: copy between machines ("" = host). Progress via transferUpserted events. */
  startTransfer(req: Init<typeof StartTransferRequestSchema>): Promise<Transfer> {
    return this.request({ case: "startTransfer", value: req }, "transfer");
  }

  /** Host only: serves an HTML file ("" = on the host) over HTTP for a browser; its links reach what is under root. */
  openFilePreview(req: Init<typeof OpenFilePreviewRequestSchema>): Promise<FilePreview> {
    return this.request({ case: "openFilePreview", value: req }, "filePreview");
  }

  async listTransfers(): Promise<Transfer[]> {
    return (await this.request({ case: "listTransfers", value: {} }, "transferList")).transfers;
  }

  async cancelTransfer(transferId: string): Promise<void> {
    await this.request({ case: "cancelTransfer", value: { transferId } }, "ok");
  }

  // --- ports (any machine), forwards (host), URLs, browsers ---

  async listPorts(all = false): Promise<ListeningPort[]> {
    return (await this.request({ case: "listPorts", value: { all } }, "portList")).ports;
  }

  listPortForwards(): Promise<PortForwardList> {
    return this.request({ case: "listPortForwards", value: {} }, "portForwardList");
  }

  /** Host only; idempotent per (machine, host, port). */
  startPortForward(req: Init<typeof StartPortForwardRequestSchema>): Promise<PortForward> {
    return this.request({ case: "startPortForward", value: req }, "portForward");
  }

  async stopPortForward(forwardId: string): Promise<void> {
    await this.request({ case: "stopPortForward", value: { forwardId } }, "ok");
  }

  async setAutoForward(machineId: string, enabled: boolean): Promise<void> {
    await this.request({ case: "setAutoForward", value: { machineId, enabled } }, "ok");
  }

  async openUrl(url: string): Promise<void> {
    await this.request({ case: "openUrl", value: { url } }, "ok");
  }

  listBrowsers(): Promise<BrowserList> {
    return this.request({ case: "listBrowsers", value: {} }, "browserList");
  }

  startBrowser(req: Init<typeof StartBrowserRequestSchema>): Promise<BrowserInstance> {
    return this.request({ case: "startBrowser", value: req }, "browser");
  }

  async stopBrowser(browserId: string): Promise<void> {
    await this.request({ case: "stopBrowser", value: { browserId } }, "ok");
  }

  // --- remote access (host, local socket only) ---

  /** recheckRoutes looks the tailnet peers' routes up again (Settings does on open). */
  getRemoteAccess(opts: { recheckRoutes?: boolean } = {}): Promise<RemoteAccess> {
    return this.request({ case: "getRemoteAccess", value: { recheckRoutes: !!opts.recheckRoutes } }, "remoteAccess");
  }

  setRemoteAccess(req: Init<typeof SetRemoteAccessRequestSchema>): Promise<RemoteAccess> {
    return this.request({ case: "setRemoteAccess", value: req }, "remoteAccess");
  }

  createPairing(deviceNameHint = ""): Promise<Pairing> {
    return this.request({ case: "createPairing", value: { deviceNameHint } }, "pairing");
  }

  async listDevices(): Promise<Device[]> {
    return (await this.request({ case: "listDevices", value: {} }, "deviceList")).devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.request({ case: "revokeDevice", value: { deviceId } }, "ok");
  }

  // --- Telegram bridge (local socket only; per machine) ---

  getTelegram(): Promise<TelegramStatus> {
    return this.request({ case: "getTelegram", value: {} }, "telegramStatus");
  }

  /** Checks the token with Telegram and stores it; "" removes the bot and its pairing. */
  setTelegramToken(token: string): Promise<TelegramStatus> {
    return this.request({ case: "setTelegramToken", value: { token } }, "telegramStatus");
  }

  /** notificationsOff and repliesOff left out keep the daemon's current values. */
  setTelegramSettings(req: { enabled: boolean; notificationsOnly: boolean; notificationsOff?: boolean; repliesOff?: boolean }): Promise<TelegramStatus> {
    return this.request({ case: "setTelegramSettings", value: req }, "telegramStatus");
  }

  createTelegramPairing(): Promise<TelegramPairing> {
    return this.request({ case: "createTelegramPairing", value: {} }, "telegramPairing");
  }

  async cancelTelegramPairing(code: string): Promise<void> {
    await this.request({ case: "cancelTelegramPairing", value: { code } }, "ok");
  }

  async unpairTelegram(userId: bigint): Promise<void> {
    await this.request({ case: "unpairTelegram", value: { userId } }, "ok");
  }

  // --- agent profiles ---

  listAgentProfiles(): Promise<AgentProfileList> {
    return this.request({ case: "listAgentProfiles", value: {} }, "agentProfileList");
  }

  /** Built-in starting points for New; the daemon never writes them. */
  async listProfileTemplates(): Promise<AgentProfile[]> {
    return (await this.request({ case: "listProfileTemplates", value: {} }, "agentProfileList")).profiles;
  }

  /** With create, an existing profile of that name fails with ALREADY_EXISTS. */
  saveAgentProfile(profile: Init<typeof AgentProfileSchema>, opts: { create?: boolean } = {}): Promise<AgentProfile> {
    return this.request({ case: "saveAgentProfile", value: { profile, create: opts.create ?? false } }, "agentProfile");
  }

  async deleteAgentProfile(name: string): Promise<void> {
    await this.request({ case: "deleteAgentProfile", value: { name } }, "ok");
  }

  previewAgentProfile(name: string, prompt = ""): Promise<AgentProfilePreview> {
    return this.request({ case: "previewAgentProfile", value: { name, prompt } }, "agentProfilePreview");
  }

  /** Skills an agent can be given (Aven's, ~/.aven/skills) and those its CLI loads by itself (~/.claude/skills, the projects'). */
  listSkillChoices(projectPaths: string[] = []): Promise<SkillChoiceList> {
    return this.request({ case: "listSkillChoices", value: { projectPaths } }, "skillChoiceList");
  }

  /** An agent's memory file; empty when it has none yet. */
  getAgentMemory(name: string): Promise<AgentMemory> {
    return this.request({ case: "getAgentMemory", value: { name } }, "agentMemory");
  }

  /** Replaces an agent's memory; "" clears it. Over AgentMemory.limitBytes fails with INVALID_ARGUMENT. */
  setAgentMemory(name: string, content: string): Promise<AgentMemory> {
    return this.request({ case: "setAgentMemory", value: { name, content } }, "agentMemory");
  }

  // --- knowledge vaults (host); transcripts (machine where the agent ran) ---

  async listVaults(): Promise<Vault[]> {
    return (await this.request({ case: "listVaults", value: {} }, "vaultList")).vaults;
  }

  connectVault(req: Init<typeof ConnectVaultRequestSchema>): Promise<Vault> {
    return this.request({ case: "connectVault", value: req }, "vault");
  }

  updateVault(req: Init<typeof UpdateVaultRequestSchema>): Promise<Vault> {
    return this.request({ case: "updateVault", value: req }, "vault");
  }

  async removeVault(vaultId: string, deleteClone = false): Promise<void> {
    await this.request({ case: "removeVault", value: { vaultId, deleteClone } }, "ok");
  }

  syncVault(vaultId: string): Promise<Vault> {
    return this.request({ case: "syncVault", value: { vaultId } }, "vault");
  }

  async getVaultIndex(vaultId: string): Promise<VaultNote[]> {
    return (await this.request({ case: "getVaultIndex", value: { vaultId } }, "vaultIndex")).notes;
  }

  /** Every note with its tags, distill frontmatter and resolved wikilinks; read-only. */
  async getVaultGraph(vaultId: string): Promise<GraphNote[]> {
    return (await this.request({ case: "getVaultGraph", value: { vaultId } }, "vaultGraph")).notes;
  }

  async listTranscripts(cwd = "", limit = 0): Promise<TranscriptSummary[]> {
    return (await this.request({ case: "listTranscripts", value: { cwd, limit } }, "transcriptList")).transcripts;
  }

  getTranscript(path: string): Promise<Transcript> {
    return this.request({ case: "getTranscript", value: { path } }, "transcript");
  }

  /**
   * Runs the user's agent CLI headless; can take a minute. Aborting
   * `signal` cancels the call, which stops the CLI on the daemon; the
   * promise then rejects with the signal's reason (an AbortError).
   */
  distill(req: Init<typeof DistillRequestSchema>, opts: { signal?: AbortSignal } = {}): Promise<DistillDraft> {
    const { signal } = opts;
    return new Promise<DistillDraft>((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal));
      let draft: DistillDraft | undefined;
      // A stream with one distill_draft frame, so it can be cancelled.
      const sub = this.subscribe({ case: "distill", value: req }, "distillDraft", (d) => (draft = d));
      const onAbort = () => {
        sub.cancel();
        reject(abortReason(signal!));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      sub.done
        .then(
          () => (draft ? resolve(draft) : reject(new AvenError(ErrorCode.INTERNAL, "distill ended without a draft"))),
          reject,
        )
        .finally(() => signal?.removeEventListener("abort", onAbort));
    });
  }

  saveNotes(req: Init<typeof SaveNotesRequestSchema>): Promise<SaveNotesResult> {
    return this.request({ case: "saveNotes", value: req }, "saveNotesResult");
  }

  /**
   * Lints draft notes against the vault and each other (frontmatter, tags,
   * links, callouts, embeds); returns them in order with lint and
   * fixedMarkdown filled.
   */
  async lintNotes(vaultId: string, notes: Init<typeof DraftNoteSchema>[]): Promise<DraftNote[]> {
    return (await this.request({ case: "lintNotes", value: { vaultId, notes } }, "lintNotesResult")).notes;
  }

  /** Writes and commits Aven/Knowledge.base; ALREADY_EXISTS unless replace when one is there. */
  addAvenViews(req: Init<typeof AddAvenViewsRequestSchema>): Promise<SaveNotesResult> {
    return this.request({ case: "addAvenViews", value: req }, "saveNotesResult");
  }

  /** Writes and commits Aven/Graph <date>.canvas from the graph's positions. */
  exportGraphCanvas(req: Init<typeof ExportGraphCanvasRequestSchema>): Promise<SaveNotesResult> {
    return this.request({ case: "exportGraphCanvas", value: req }, "saveNotesResult");
  }

  // --- assistant (host) ---

  /**
   * Sends a message (an empty threadId starts a thread) and streams the
   * run: started, text deltas, tool activity, action cards, then done,
   * error or stopped. Cancel only detaches: the run goes on (re-attach with
   * watchAssistantThread, stop with stopAssistantRun). A second send to a
   * running thread fails with ALREADY_EXISTS.
   */
  assistantSend(req: Init<typeof AssistantSendRequestSchema>, onEvent: (e: AssistantEvent) => void): Subscription {
    return this.subscribe({ case: "assistantSend", value: req }, "assistantEvent", onEvent);
  }

  /** Most recently updated first. */
  async listAssistantThreads(): Promise<AssistantThread[]> {
    return (await this.request({ case: "listAssistantThreads", value: {} }, "assistantThreadList")).threads;
  }

  getAssistantThread(threadId: string): Promise<AssistantThreadDetail> {
    return this.request({ case: "getAssistantThread", value: { threadId } }, "assistantThread");
  }

  /** Stops the thread's run, if any, then deletes it. */
  async deleteAssistantThread(threadId: string): Promise<void> {
    await this.request({ case: "deleteAssistantThread", value: { threadId } }, "ok");
  }

  /**
   * The thread's live run, from its first event, until it ends; ends at
   * once when nothing runs. A reload or another window re-attaches this way.
   */
  watchAssistantThread(threadId: string, onEvent: (e: AssistantEvent) => void): Subscription {
    return this.subscribe({ case: "watchAssistantThread", value: { threadId } }, "assistantEvent", onEvent);
  }

  /** Stops the thread's run (kills the CLI); what was said is kept. Ok when idle. */
  async stopAssistantRun(threadId: string): Promise<void> {
    await this.request({ case: "stopAssistantRun", value: { threadId } }, "ok");
  }

  /**
   * Runs (the stored parameters, as this client) or dismisses a proposed
   * action, and returns its state after. Not pending: returned as it is.
   */
  /** Run or dismiss a card; on a web_fetch card, allow or deny the page (alwaysAllow: and its host from now on). */
  resolveAssistantAction(actionId: string, run: boolean, alwaysAllow = false): Promise<AssistantAction> {
    return this.request({ case: "resolveAssistantAction", value: { actionId, run, alwaysAllow } }, "assistantAction");
  }

  getAssistantSettings(): Promise<AssistantSettings> {
    return this.request({ case: "getAssistantSettings", value: {} }, "assistantSettings");
  }

  setAssistantSettings(req: Init<typeof SetAssistantSettingsRequestSchema>): Promise<AssistantSettings> {
    return this.request({ case: "setAssistantSettings", value: req }, "assistantSettings");
  }

  /** Internal: what `avend mcp` sends; refused outside a live run. */
  assistantToolCall(req: Init<typeof AssistantToolCallRequestSchema>): Promise<AssistantToolResult> {
    return this.request({ case: "assistantToolCall", value: req }, "assistantToolResult");
  }

  // --- subscription usage and machine stats (any machine) ---

  /** The latest usage each agent CLI reported on this machine. */
  async getUsage(): Promise<UsageSnapshot[]> {
    return (await this.request({ case: "getUsage", value: {} }, "usageList")).snapshots;
  }

  /**
   * Asks the vendors for live usage now, on this machine, for each CLI whose live usage is on (the daemon keeps a
   * few seconds between two such requests), then returns every snapshot.
   */
  async refreshUsage(): Promise<UsageSnapshot[]> {
    return (await this.request({ case: "refreshUsage", value: {} }, "usageList")).snapshots;
  }

  /** This machine's usage settings: live usage per CLI (off by default). */
  getUsageSettings(): Promise<UsageSettings> {
    return this.request({ case: "getUsageSettings", value: {} }, "usageSettings");
  }

  /** Changes the fields given; others stay. */
  setUsageSettings(req: Init<typeof SetUsageSettingsRequestSchema>): Promise<UsageSettings> {
    return this.request({ case: "setUsageSettings", value: req }, "usageSettings");
  }

  /** Internal: what `avend statusline` sends with Claude Code's statusLine input. */
  async reportUsage(cli: string, statuslineJson: Uint8Array): Promise<void> {
    await this.request({ case: "reportUsage", value: { cli, statuslineJson } }, "ok");
  }

  /** Streams CPU, memory, disk and network every intervalMs (at least 1000). */
  watchMachineStats(intervalMs: number, onStats: (s: MachineStats) => void): Subscription {
    return this.subscribe({ case: "watchMachineStats", value: { intervalMs } }, "machineStats", onStats);
  }

  /** Rejects all in-flight calls and detaches from the transport. */
  close(reason = "client closed"): void {
    this.core.shutdown(reason);
  }

  /** Sends any call and resolves with its single response body. */
  request<C extends keyof Bodies>(call: Call, expect: C): Promise<Bodies[C]> {
    return new Promise((resolve, reject) => {
      this.start(call, {
        onFrame: (f) => {
          if (f.body.case === "error") return reject(toError(f));
          if (f.body.case !== expect) {
            return reject(new AvenError(ErrorCode.INTERNAL, `expected ${expect}, got ${f.body.case}`));
          }
          resolve(f.body.value as Bodies[C]);
        },
        onClose: reject,
      }, reject);
    });
  }

  /** Sends a streaming call; onItem gets each `expect` body until it ends. */
  subscribe<C extends keyof Bodies>(
    call: Call,
    expect: C,
    onItem: (v: Bodies[C]) => void,
  ): Subscription {
    let id: bigint | null = null;
    let finished = false;
    const done = new Promise<void>((resolve, reject) => {
      id = this.start(call, {
        onFrame: (f) => {
          if (f.body.case === "error") {
            finished = true;
            return reject(toError(f));
          }
          if (f.body.case === expect) onItem(f.body.value as Bodies[C]);
          if (f.end) {
            finished = true;
            resolve();
          }
        },
        onClose: (err) => {
          finished = true;
          reject(err);
        },
      }, reject);
    });
    return {
      done,
      cancel: () => {
        if (id === null || finished || this.core.closed) return;
        this.sendFrame({ case: "cancel", value: { targetId: id } }, this.allocId());
      },
    };
  }

  /** Registers p under a fresh id and sends the call. Returns the id. */
  private start(call: Call, p: Pending, reject: (e: AvenError) => void): bigint | null {
    if (this.core.closed) {
      reject(this.core.closed);
      return null;
    }
    const id = this.allocId();
    this.core.pending.set(id, p);
    this.sendFrame(call, id);
    return id;
  }

  private allocId(): bigint {
    return this.core.nextId++;
  }

  private sendFrame(call: Call, id: bigint): void {
    this.core.transport.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, { id, machine: this.machine, call })));
  }
}

function toError(f: ServerFrame): AvenError {
  const e = f.body.case === "error" ? f.body.value : undefined;
  return new AvenError(e?.code ?? ErrorCode.UNSPECIFIED, e?.message ?? "unknown error");
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

// Runs the TS client against a real avend binary (built by `pnpm build:daemon`).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AvenClient, AvenError, type Transport } from "./client.js";
import { AgentSetupWait, AgentStatus } from "./gen/aven/v1/agents_pb.js";
import { AgentSkillTarget, InteractionSource, InteractionVerb, type Interaction } from "./gen/aven/v1/orchestration_pb.js";
import { BoardClosedBy, BoardItemKind, BoardPriority, BoardSourceKind } from "./gen/aven/v1/board_pb.js";
import { AssistantActionStatus, type AssistantEvent } from "./gen/aven/v1/assistant_pb.js";
import { ChatCommandKind, ChatRole, TakenBackInput, type AgentChat } from "./gen/aven/v1/chat_pb.js";
import { ErrorCode } from "./gen/aven/v1/daemon_pb.js";
import { FileKind } from "./gen/aven/v1/files_pb.js";
import { AgentPermission, SkillSource } from "./gen/aven/v1/profiles_pb.js";
import { SessionEndReason, SessionState } from "./gen/aven/v1/sessions_pb.js";
import { CloneFailureKind, SetupSource, WorktreeActivityKind, WorktreeSetupState, type CloneEvent, type Project } from "./gen/aven/v1/projects_pb.js";

const win = process.platform === "win32";
const bin = join(import.meta.dirname, "../../../daemon/bin/host", win ? "avend.exe" : "avend");

/** Starts a terminal in worktreeId that prints its AVEN_SESSION_TOKEN, then sleeps; returns it with the token, as the CLI inside it would send. */
async function tokenSession(client: AvenClient, worktreeId: string): Promise<{ id: string; token: string }> {
  const s = await client.createSession({ worktreeId, argv: PRINT_TOKEN });
  return { id: s.id, token: await printedToken(client, s.id) };
}

const PRINT_TOKEN = ["/bin/sh", "-c", 'printf "token=%s\\n" "$AVEN_SESSION_TOKEN"; exec sleep 30'];

async function printedToken(client: AvenClient, sessionId: string): Promise<string> {
  for (let i = 0; i < 250; i++) {
    const out = new TextDecoder().decode((await client.readSessionTail(sessionId)).data);
    const m = /token=([A-Za-z0-9_-]+)/.exec(out);
    if (m) return m[1]!;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`terminal ${sessionId} printed no token`);
}

/** The environment for `avend cli` as sock's user outside any Aven terminal, plus extra: none of the AVEN_* of the terminal the tests run in. */
function cliEnv(sock: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("AVEN_")) env[k] = v;
  return { ...env, AVEN_SOCKET: sock, ...extra };
}

// Unix socket, or on Windows a named pipe (avend serves either from --socket).
function open(endpoint: string): Promise<WebSocket> {
  return new Promise((res, rej) => {
    const ws = new WebSocket("ws://avend/rpc", { createConnection: () => connect(endpoint) });
    ws.once("open", () => res(ws));
    ws.once("error", rej);
  });
}

function wsTransport(ws: WebSocket): Transport {
  return {
    send: (d) => ws.send(d),
    onMessage: (cb) => {
      const h = (d: Buffer) => cb(new Uint8Array(d));
      ws.on("message", h);
      return () => ws.off("message", h);
    },
    onClose: (cb) => {
      const h = () => cb("closed");
      ws.on("close", h);
      return () => ws.off("close", h);
    },
  };
}

describe.skipIf(!existsSync(bin))("avend integration", () => {
  let dir: string;
  let daemon: ChildProcess;
  let ws: WebSocket;
  let client: AvenClient;
  let sock: string;
  /** Stands in for github.com: avatars of owner "octo". */
  let fakeGitHub: HttpServer;
  /** Headers the fake Anthropic usage endpoint received. */
  const usageHeaders: import("node:http").IncomingHttpHeaders[] = [];
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aven-"));
    sock = win ? `\\\\.\\pipe\\aven-it-${randomBytes(6).toString("hex")}` : join(dir, "d.sock");
    // A fake `claude` for distill: answers with a canned draft, or sleeps
    // (recording its pid) when the prompt says SLOW.
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, "claude"),
      `#!/bin/sh
case "$1" in
  --version) echo "2.1.335 (Claude Code)"; exit 0 ;;
  --help) echo "  --tools <tools...>"; echo "  --include-partial-messages"; exit 0 ;;
esac
# An agent started with the prompt PRINT-ARGV prints its arguments and waits.
case " $* " in *" PRINT-ARGV "*) echo "argv: $* :end"; exec sleep 30 ;; esac
# PANEL: a prompt that opens a panel on /usage and closes it on Esc.
case " $* " in *" PANEL "*) exec node "${join(dir, "bin", "panel.mjs")}" ;; esac
# TAKEN-BACK: a prompt holding a message taken back; Esc Esc clears it.
case " $* " in *" TAKEN-BACK "*) exec node "${join(dir, "bin", "taken.mjs")}" ;; esac
# ONE-SHELL: a prompt whose footer counts one background shell; Down, Enter, x stop it.
case " $* " in *" ONE-SHELL "*) exec node "${join(dir, "bin", "shell.mjs")}" ;; esac
# HOOKS: fire hooks as Claude Code would (two sub-agents start, then the
# turn fails on an API error), then wait.
case " $* " in *" HOOKS "*)
  echo '{"agent_id":"a1","agent_type":"Explore"}' | "${bin}" hook SubagentStart
  echo '{"agent_id":"a2","agent_type":"Plan"}' | "${bin}" hook SubagentStart
  echo '{"error":"rate_limit","last_assistant_message":"API Error: Rate limit reached"}' | "${bin}" hook StopFailure
  echo "hooks :end"; exec sleep 30 ;;
esac
prompt=$(cat)
# The assistant: a short stream-json run, or a slow one to cancel, or one
# that proposes a worktree through avend mcp (PROPOSE <project>).
case " $* " in *" stream-json "*)
  case "$prompt" in *SLOW*) echo $$ > "${join(dir, "assistant.pid")}"; exec sleep 30 ;; esac
  case "$prompt" in *PROPOSE*) printf '%s' "$prompt" | node "${join(dir, "bin", "propose.mjs")}" "$@"; exit $? ;; esac
  printf '%s' "$prompt" > "${join(dir, "assistant.prompt")}"
  echo '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
  echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"You have "}}}'
  echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"no projects."}}}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"You have no projects."}'
  exit 0 ;;
esac
case "$prompt" in *SLOW*) echo $$ > "${join(dir, "claude.pid")}"; exec sleep 30 ;; esac
echo '{"type":"result","is_error":false,"result":"{\\"notes\\":[{\\"path\\":\\"\\",\\"markdown\\":\\"# Retry budget\\"}],\\"remarks\\":\\"ok\\"}"}'
`,
    );
    chmodSync(join(fakeBin, "claude"), 0o755);
    // PANEL: Claude Code's prompt, and its /usage panel (a rule of ▔, the
    // tab header, the body, the hints) until Esc.
    writeFileSync(
      join(fakeBin, "panel.mjs"),
      `const rule = (c) => c.repeat(40);
const prompt = () => process.stdout.write("\\x1b[2J\\x1b[H" + rule("─") + "\\r\\n❯ \\r\\n" + rule("─") + "\\r\\n");
const panel = () => process.stdout.write("\\x1b[2J\\x1b[H" + rule("▔") + "\\r\\n  Settings  Status   Usage\\r\\n\\r\\n  Current week (all models)\\r\\n  ███▌      39% used\\r\\n\\r\\n  ←/→ to switch · esc to close\\r\\n");
process.stdin.setRawMode(true);
let line = "";
prompt();
process.stdin.on("data", (b) => {
  for (const ch of b.toString("utf8")) {
    if (ch === "\\x1b") { line = ""; prompt(); }
    else if (ch === "\\r") { if (line === "/usage") panel(); line = ""; }
    else line += ch;
  }
});
`,
    );
    writeFileSync(
      join(fakeBin, "taken.mjs"),
      `const rule = "─".repeat(40);
const prompt = (s) => process.stdout.write("\\x1b[2J\\x1b[H" + rule + "\\r\\n❯ " + s + "\\r\\n" + rule + "\\r\\n");
process.stdin.setRawMode(true);
let escs = 0;
prompt("say QUICKSTOP");
process.stdin.on("data", (b) => { for (const ch of b.toString("utf8")) if (ch === "\\x1b" && ++escs === 2) prompt(""); });
`,
    );
    // ONE-SHELL: Claude Code's footer, the task's page from Down then Enter, and x, which records the stop.
    writeFileSync(
      join(fakeBin, "shell.mjs"),
      `import { appendFileSync } from "node:fs";
const rule = "─".repeat(40);
const draw = (s) => process.stdout.write("\\x1b[2J\\x1b[H" + s.replaceAll("\\n", "\\r\\n"));
const prompt = (foot) => draw(rule + "\\n❯ \\n" + rule + "\\n  ⏵⏵ bypass permissions on" + foot);
let view = "";
prompt(" · 1 shell · ↓ to manage");
process.stdin.setRawMode(true);
process.stdin.on("data", (b) => {
  const k = b.toString("utf8");
  if (view === "" && k === "\\x1b[B") { view = "focus"; prompt(" · 1 shell · enter to view tasks"); }
  else if (view === "focus" && k === "\\r") { view = "page"; draw(rule + "\\n  Wait\\n  shell\\n\\n  Status:   running\\n  Command:  sleep 600\\n\\n  Output\\n  No output yet\\n\\n  ← to go back · x to stop · enter/space to close · esc to close"); }
  else if (view === "page" && k === "x") {
    view = "done";
    appendFileSync("session.jsonl", JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "<task-notification>\\n<task-id>b1</task-id>\\n<status>killed</status>\\n</task-notification>" }) + "\\n");
    prompt(" (shift+tab to cycle)");
  }
});
`,
    );
    // PROPOSE <project>: call create_worktree through the run's avend mcp,
    // as the CLI would, then answer.
    writeFileSync(
      join(fakeBin, "propose.mjs"),
      `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.aven;
const project = /PROPOSE ([\\w-]+)/.exec(readFileSync(0, "utf8"))[1];
const input = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_worktree", arguments: { project, branch: "it-branch" } } },
].map((m) => JSON.stringify(m)).join("\\n") + "\\n";
const out = spawnSync(cfg.command, cfg.args, { input, encoding: "utf8" });
const ok = out.status === 0 && out.stdout.includes("proposed; waiting for the user");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: !ok, result: ok ? "Proposed a worktree." : out.stdout + out.stderr }));
`,
    );
    fakeGitHub = createHttpServer((req, res) => {
      // Also a Bot API for the Telegram bridge (AVEN_TELEGRAM_API).
      const bot = /^\/bot123456789:AAH[A-Za-z0-9_-]+\/(\w+)$/.exec(req.url ?? "");
      if (bot) {
        const result: Record<string, unknown> = { getMe: { id: 123456789, is_bot: true, first_name: "Box", username: "box_bot" }, getUpdates: [] };
        const send = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: result[bot[1]!] ?? true }));
        if (bot[1] === "getUpdates") setTimeout(send, 200);
        else send();
        return;
      }
      if (req.url === "/octo.png?size=64") res.writeHead(200, { "content-type": "image/png" }).end(png);
      // Live usage (AVEN_CLAUDE_USAGE_URL): a fake Anthropic usage endpoint; records the headers it got.
      else if (req.url === "/api/oauth/usage") {
        usageHeaders.push(req.headers);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ five_hour: { utilization: 61, resets_at: "2099-01-01T00:00:00Z" }, seven_day: { utilization: 79, resets_at: null }, extra_usage: null }));
      }
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => fakeGitHub.listen(0, "127.0.0.1", r));
    // Keep the test daemon away from the user's ~/.aven data.
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: {
        ...process.env,
        AVEN_HOME: join(dir, "home"),
        // No usage from the user's own Codex sessions.
        CODEX_HOME: join(dir, "codex"),
        // install_agent_skill writes here, not to the user's ~/.claude.
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
        // The fake CLIs must stay first on PATH.
        AVEN_SKIP_SHELL_PATH: "1",
        AVEN_GITHUB_URL: `http://127.0.0.1:${(fakeGitHub.address() as AddressInfo).port}`,
        AVEN_TELEGRAM_API: `http://127.0.0.1:${(fakeGitHub.address() as AddressInfo).port}`,
        AVEN_CLAUDE_USAGE_URL: `http://127.0.0.1:${(fakeGitHub.address() as AddressInfo).port}/api/oauth/usage`,
        AVEN_TELEGRAM_TOKEN_FILE: join(dir, "telegram-token"),
        // Vault commits (add_aven_views, export_graph_canvas) need an identity.
        GIT_AUTHOR_NAME: "Aven Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Aven Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        PATH: `${fakeBin}${delimiter}${process.env.PATH}`,
      },
    });
    for (let i = 0; ; i++) {
      try {
        ws = await open(sock);
        break;
      } catch (err) {
        if (i >= 150) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    client = new AvenClient(wsTransport(ws));
  });

  afterAll(async () => {
    ws?.close();
    fakeGitHub?.close();
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      // Windows keeps the store's files locked until the process is gone.
      const exited = new Promise((r) => daemon.once("exit", r));
      daemon.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("gets daemon info", async () => {
    const info = await client.getInfo();
    expect(info.protocolVersion).toBe(1);
    expect(info.pid).toBe(daemon.pid);
  });

  it("streams and cancels heartbeats", async () => {
    const seqs: bigint[] = [];
    const sub = client.watchHeartbeat(100, (hb) => {
      seqs.push(hb.seq);
      if (seqs.length === 3) sub.cancel();
    });
    await sub.done;
    expect(seqs).toEqual([1n, 2n, 3n]);
  });

  it("lists profile templates without writing them", async () => {
    const templates = await client.listProfileTemplates();
    expect(templates.map((p) => p.name)).toEqual(["reviewer", "ci-fixer"]);
    expect(templates.every((p) => p.description !== "" && p.systemPrompt !== "" && p.path === "")).toBe(true);
    expect(templates[0]).toMatchObject({ kind: "claude-code", permissionMode: "plan" });
    expect((await client.listAgentProfiles()).profiles).toEqual([]);
  });

  it("saves, previews and deletes an agent profile", async () => {
    const list = await client.listAgentProfiles();
    expect(list.profiles).toEqual([]);
    expect(list.errors).toEqual([]);

    const saved = await client.saveAgentProfile({ name: "gem", kind: "gemini", model: "pro", mcpServers: { fs: { command: "mcp-fs" } } });
    expect(saved.path).toBe(join(dir, "home", "profiles", "gem.yaml"));

    // create refuses an existing name; the stored profile stays as it was.
    const err = await client.saveAgentProfile({ name: "gem", kind: "codex" }, { create: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AvenError);
    expect(err).toMatchObject({ code: ErrorCode.ALREADY_EXISTS, message: "a profile named gem already exists" });
    expect((await client.listAgentProfiles()).profiles.map((p) => [p.name, p.kind])).toEqual([["gem", "gemini"]]);

    const pv = await client.previewAgentProfile("gem", "hello");
    expect(pv.argv).toEqual(["gemini", "--model", "pro", "-i", "hello"]);
    expect(pv.warnings).toHaveLength(1);
    expect(pv.warnings[0]).toContain("mcp_servers are ignored");

    await client.deleteAgentProfile("gem");
    await expect(client.previewAgentProfile("gem")).rejects.toThrow(/not found/);
  });

  it("keeps an agent's soul, permission, skills and memory", async () => {
    const saved = await client.saveAgentProfile(
      { name: "scout", kind: "claude-code", soul: "You are calm.", permission: AgentPermission.ACCEPT_EDITS, skills: ["orchestration"], memory: true },
      { create: true },
    );
    expect(saved).toMatchObject({ soul: "You are calm.", permission: AgentPermission.ACCEPT_EDITS, skills: ["aven"], memory: true });
    expect(saved.memoryPath).toBe(join(dir, "home", "profiles", "memory", "scout", "MEMORY.md"));

    const choices = await client.listSkillChoices();
    expect(choices.skills.filter((s) => s.source === SkillSource.AVEN).map((s) => s.name)).toEqual(["aven"]);
    expect(choices.libraryDir).toBe(join(dir, "home", "skills"));

    expect((await client.getAgentMemory("scout")).content).toBe("");
    const mem = await client.setAgentMemory("scout", "- likes pnpm");
    expect(mem).toMatchObject({ content: "- likes pnpm", limitBytes: 16384, path: saved.memoryPath });
    await expect(client.setAgentMemory("scout", "x".repeat(16385))).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    const pv = await client.previewAgentProfile("scout");
    const sp = pv.argv[pv.argv.indexOf("--append-system-prompt") + 1]!;
    expect(sp.startsWith("You are calm.")).toBe(true);
    expect(sp).toContain("- likes pnpm");
    expect(pv.argv).toContain("--plugin-dir");
    expect(pv.argv).toContain("acceptEdits");

    await client.setAgentMemory("scout", "");
    expect((await client.getAgentMemory("scout")).content).toBe("");
    await client.deleteAgentProfile("scout");
  });

  it.skipIf(process.platform === "win32")("distills through the agent CLI and cancels it", async () => {
    const folder = join(dir, "vault");
    mkdirSync(join(folder, "Inbox"), { recursive: true });
    const vault = await client.connectVault({ source: { case: "localPath", value: folder } });
    expect(vault.managed).toBe(false);
    expect(vault.inboxFolder).toBe("Inbox");

    const text = (t: string) => [{ kind: { case: "text" as const, value: { label: "chat", text: t } } }];
    const draft = await client.distill({ vaultId: vault.id, sources: text("hello") });
    expect(draft.notes.map((n) => n.path)).toEqual(["Inbox/Retry budget.md"]);
    expect(draft.remarks).toBe("ok");

    // Cancelling kills the CLI.
    const ctl = new AbortController();
    const slow = client.distill({ vaultId: vault.id, sources: text("SLOW") }, { signal: ctl.signal });
    const pidFile = join(dir, "claude.pid");
    for (let i = 0; i < 250 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, "utf8"));
    ctl.abort();
    await expect(slow).rejects.toMatchObject({ name: "AbortError" });
    let alive = true;
    for (let i = 0; i < 150 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);

    await expect(client.distill({ vaultId: "vlt_nope", sources: text("x") })).rejects.toThrow(/not found/);
  });

  // Waits until process pid is gone (or 3s pass); returns whether it is.
  async function gone(pid: number): Promise<boolean> {
    for (let i = 0; i < 150; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        return true;
      }
    }
    return false;
  }

  it.skipIf(win)("runs the assistant through the CLI and keeps threads and settings", async () => {
    expect(await client.getAssistantSettings()).toMatchObject({ cli: "claude-code", model: "", machine: hostname(), remote: false, webSearch: true, webFetch: "ask", fetchAllowedHosts: [], commandMode: "ask" });
    const events: AssistantEvent[] = [];
    await client.assistantSend({ text: "which projects do I have?", context: { page: "projects" } }, (e) => events.push(e)).done;
    const first = events[0]!;
    expect(first.kind.case).toBe("started");
    const threadId = first.threadId;
    const text = events.flatMap((e) => (e.kind.case === "textDelta" ? [e.kind.value] : [])).join("");
    expect(text).toBe("You have no projects.");
    const last = events.at(-1)!.kind;
    expect(last.case).toBe("done");
    expect(last.case === "done" && last.value.text).toBe("You have no projects.");

    const threads = await client.listAssistantThreads();
    expect(threads.map((t) => [t.id, t.title, t.cli, t.running])).toEqual([[threadId, "which projects do I have?", "claude-code", false]]);
    const detail = await client.getAssistantThread(threadId);
    expect(detail.messages.map((m) => [m.seq, m.role, m.text])).toEqual([
      [1, "user", "which projects do I have?"],
      [2, "assistant", "You have no projects."],
    ]);

    // Cancel only detaches: the run goes on, a watch re-attaches from the
    // start, and stop kills the CLI. A second send meanwhile is refused.
    const slow = client.assistantSend({ threadId, text: "SLOW" }, () => {});
    const pidFile = join(dir, "assistant.pid");
    for (let i = 0; i < 250 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expect(client.assistantSend({ threadId, text: "again" }, () => {}).done).rejects.toMatchObject({ code: ErrorCode.ALREADY_EXISTS });
    expect((await client.listAssistantThreads())[0]?.running).toBe(true);
    slow.cancel();
    await slow.done;
    expect(await gone(pid)).toBe(false);
    const watched: AssistantEvent[] = [];
    const watch = client.watchAssistantThread(threadId, (e) => watched.push(e));
    for (let i = 0; i < 250 && watched.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(watched[0]?.kind.case === "started" && watched[0].kind.value.userMessage?.text).toBe("SLOW");
    await client.stopAssistantRun(threadId);
    await watch.done;
    expect(watched.at(-1)?.kind.case).toBe("stopped");
    expect(await gone(pid)).toBe(true);
    expect((await client.listAssistantThreads())[0]?.running).toBe(false);
    await client.stopAssistantRun(threadId);
    await client.watchAssistantThread(threadId, () => {}).done;

    // Tools work only inside a live run, with its token.
    await expect(client.assistantToolCall({ runId: first.runId, token: "x", tool: "list_projects" })).rejects.toThrow(/no live assistant run/);
    await expect(client.resolveAssistantAction("act_1", true)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    expect(await client.setAssistantSettings({ cli: "codex", model: "gpt-5" })).toMatchObject({ cli: "codex", model: "gpt-5" });
    expect(await client.getAssistantSettings()).toMatchObject({ cli: "codex", model: "gpt-5" });
    await expect(client.setAssistantSettings({ cli: "gemini" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.setAssistantSettings({});
    // Web settings: unset fields keep their value; the allowed sites list is replaced as a whole.
    expect(await client.setAssistantSettings({ webSearch: false, webFetch: "off", fetchAllowedHosts: { hosts: ["Docs.Python.org", "pkg.go.dev"] } })).toMatchObject({
      webSearch: false,
      webFetch: "off",
      fetchAllowedHosts: ["docs.python.org", "pkg.go.dev"],
    });
    expect(await client.setAssistantSettings({ fetchAllowedHosts: { hosts: ["pkg.go.dev"] } })).toMatchObject({ webSearch: false, webFetch: "off", fetchAllowedHosts: ["pkg.go.dev"] });
    await expect(client.setAssistantSettings({ webFetch: "always" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await expect(client.resolveAssistantAction("act_1", true, true)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(await client.setAssistantSettings({ commandMode: "auto" })).toMatchObject({ commandMode: "auto", webFetch: "off" });
    await expect(client.setAssistantSettings({ commandMode: "always" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.setAssistantSettings({ commandMode: "ask" });
    await client.setAssistantSettings({ webSearch: true, webFetch: "ask", fetchAllowedHosts: { hosts: [] } });

    await client.deleteAssistantThread(threadId);
    expect(await client.listAssistantThreads()).toEqual([]);
    await expect(client.getAssistantThread(threadId)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it.skipIf(win)("sends attached items as references: the CLI gets them quoted, the thread keeps them", async () => {
    const events: AssistantEvent[] = [];
    await client.assistantSend(
      {
        text: "what does this say?",
        references: [
          { kind: "selection", label: "Selection (1 line)", text: "QUOTED-OUTPUT-42" },
          { kind: "machine", label: "this machine" },
        ],
      },
      (e) => events.push(e),
    ).done;
    const started = events[0]!.kind;
    expect(started.case).toBe("started");
    const user = started.case === "started" ? started.value.userMessage! : null;
    expect(user?.references.map((r) => [r.kind, r.label, r.text, r.note])).toEqual([
      ["selection", "Selection (1 line)", "QUOTED-OUTPUT-42", ""],
      ["machine", "this machine", "", ""],
    ]);
    const prompt = readFileSync(join(dir, "assistant.prompt"), "utf8");
    expect(prompt).toContain("The user attached 2 items to this message");
    expect(prompt).toMatch(/<aven-attachment-[0-9a-f]+ kind="selection" label="Selection \(1 line\)">\nQUOTED-OUTPUT-42\n<\/aven-attachment-/);
    expect(prompt).toContain(`Machine ${hostname()} (host)`);
    const detail = await client.getAssistantThread(events[0]!.threadId);
    expect(detail.messages[0]!.references.map((r) => r.kind)).toEqual(["selection", "machine"]);
    // An unknown kind is refused.
    await expect(client.assistantSend({ text: "x", references: [{ kind: "secrets" }] }, () => {}).done).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.deleteAssistantThread(events[0]!.threadId);
  });

  it.skipIf(win)("creates a project from a name and initializes git in a plain folder", async () => {
    const parent = join(dir, "quick");
    const project = await client.createProject({ name: "quick-one", parentDir: parent });
    expect(project).toMatchObject({ name: "quick-one", path: realpathSync(join(parent, "quick-one")), defaultBaseBranch: "main", originUrl: "" });
    expect(execFileSync("git", ["-C", project.path, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
    // Worktrees branch from the empty initial commit.
    const wt = await client.createWorktree({ projectId: project.id, name: "first" });
    expect(wt.branch).toBe("first");
    await expect(client.createProject({ name: "quick-one", parentDir: parent })).rejects.toMatchObject({ code: ErrorCode.ALREADY_EXISTS });
    await expect(client.createProject({ name: "a/b", parentDir: parent })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    const plain = join(dir, "plain-folder");
    mkdirSync(plain);
    writeFileSync(join(plain, "notes.txt"), "x");
    await expect(client.addProject({ path: plain })).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    const inited = await client.addProject({ path: plain, initGit: true });
    expect(inited.path).toBe(realpathSync(plain));
    expect(execFileSync("git", ["-C", plain, "status", "--porcelain"], { encoding: "utf8" }).trim()).toBe("?? notes.txt");
    await client.removeWorktree({ worktreeId: wt.id, force: true, deleteBranch: true });
    await client.removeProject(project.id);
    await client.removeProject(inited.id);
  });

  it("serves GitHub owner avatars from the host daemon", async () => {
    const a = await client.getGithubAvatar("octo");
    expect(a.contentType).toBe("image/png");
    expect(Buffer.from(a.data).subarray(0, 8)).toEqual(png.subarray(0, 8));
    await expect(client.getGithubAvatar("nobody")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(client.getGithubAvatar("../x")).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
  });

  it.skipIf(win)("clones a repository, streams progress, and cancels a clone", async () => {
    const src = join(dir, "clone-src");
    execFileSync("git", ["init", "-q", "-b", "main", src]);
    writeFileSync(join(src, "README.md"), "hi\n");
    execFileSync("git", ["-C", src, "add", "."]);
    execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    const bare = join(dir, "clone-src.git");
    execFileSync("git", ["clone", "-q", "--bare", src, bare]);

    const parent = join(dir, "projects");
    expect((await client.getProjectSettings()).defaultProjectsDir).toBe("~/aven/projects");
    expect(await client.setProjectSettings(parent)).toMatchObject({ projectsDir: parent, projectsDirPath: parent });

    const events: CloneEvent[] = [];
    await client.cloneProject({ url: `file://${bare}`, name: "cloned" }, (e) => events.push(e)).done;
    expect(events[0]?.kind).toMatchObject({ case: "progress", value: { phase: "Starting", destination: join(parent, "cloned") } });
    const last = events.at(-1)!.kind;
    expect(last.case).toBe("project");
    const project = last.value as Project;
    // The daemon stores the resolved repo root (macOS: /var is /private/var).
    expect(project).toMatchObject({ name: "cloned", path: realpathSync(join(parent, "cloned")) });
    expect((await client.listProjects()).some((p) => p.id === project.id)).toBe(true);

    // Again: the destination exists and is a clone of the same repository.
    const again: CloneEvent[] = [];
    await client.cloneProject({ url: bare, name: "cloned" }, (e) => again.push(e)).done;
    expect(again.at(-1)!.kind).toMatchObject({
      case: "failure",
      value: { kind: CloneFailureKind.DESTINATION_EXISTS, sameRepository: true },
    });

    // Bad input is an error.
    await expect(client.cloneProject({ url: "not a url" }, () => {}).done).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    // Cancel at the first event: the stream ends, and unless the tiny clone
    // won the race, no project or partial clone is left. (The Go tests
    // cancel a clone that hangs.)
    const cancelled = join(parent, "cancelled");
    let sub: ReturnType<AvenClient["cloneProject"]> | undefined = undefined;
    sub = client.cloneProject({ url: bare, name: "cancelled" }, () => sub?.cancel());
    await sub.done;
    const won = (await client.listProjects()).find((p) => p.path === cancelled);
    if (won) await client.removeProject(won.id);
    else expect(existsSync(cancelled)).toBe(false);
    await client.removeProject(project.id);
    await client.setProjectSettings("");
    expect((await client.getProjectSettings()).projectsDir).toBe("~/aven/projects");
  });

  it.skipIf(win)("proposes an action and runs it only when resolved", async () => {
    const repo = join(dir, "act-repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const project = await client.addProject({ path: repo });
    const events: AssistantEvent[] = [];
    await client.assistantSend({ text: `make a worktree PROPOSE ${project.name}` }, (e) => events.push(e)).done;
    const card = events.flatMap((e) => (e.kind.case === "action" ? [e.kind.value] : []));
    expect(card.map((a) => [a.tool, a.title, a.status])).toEqual([["create_worktree", `Create worktree it-branch in ${project.name}`, AssistantActionStatus.PENDING]]);
    const threadId = events[0]!.threadId;
    // Proposed, stored, and nothing made yet.
    expect((await client.getAssistantThread(threadId)).actions.map((a) => a.id)).toEqual([card[0]!.id]);
    expect((await client.listWorktrees(project.id)).map((w) => w.branch)).toEqual(["main"]);

    const done = await client.resolveAssistantAction(card[0]!.id, true);
    expect(done.status).toBe(AssistantActionStatus.DONE);
    const wt = (await client.listWorktrees(project.id)).find((w) => w.branch === "it-branch");
    expect(wt).toBeDefined();
    expect(JSON.parse(done.resultJson)).toMatchObject({ link: `aven://worktree/${wt!.id}`, summary: "Created worktree it-branch" });
    // A second click returns the same state.
    expect((await client.resolveAssistantAction(card[0]!.id, false)).status).toBe(AssistantActionStatus.DONE);
    await client.deleteAssistantThread(threadId);
  });

  it("restarts only a connected machine's daemon", async () => {
    await expect(client.restartMachineDaemon("m_none")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it("refuses a busy local port and a remote host that is not a hostname", async () => {
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
    const port = (busy.address() as AddressInfo).port;
    try {
      // Checked before the machine is dialed: no machine is needed.
      await expect(client.startPortForward({ machineId: "m_none", remotePort: 80, localPort: port })).rejects.toMatchObject({
        code: ErrorCode.ALREADY_EXISTS,
        message: `local port ${port} is in use`,
      });
      await expect(client.startPortForward({ machineId: "m_none", remotePort: 80, remoteHost: "http://db" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
      // A temporary forward (a URL a machine asked to open) takes no local port.
      await expect(client.startPortForward({ machineId: "m_none", remotePort: 80, localPort: 4000, temporary: true })).rejects.toMatchObject({
        code: ErrorCode.INVALID_ARGUMENT,
      });
      expect((await client.listPortForwards()).forwards).toEqual([]);
    } finally {
      busy.close();
    }
  });

  it("forwards a link the user opened to the remote port's number, or the next free one up", async () => {
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
    const port = (busy.address() as AddressInfo).port;
    try {
      const fw = await client.startPortForward({ machineId: "m_none", remotePort: port, temporary: true, preferRemotePort: true });
      expect(fw.auto).toBe(true);
      expect(fw.localPort).toBeGreaterThan(port);
      expect(fw.localPort).toBeLessThan(port + 20);
      // Opened again: the same forward.
      const again = await client.startPortForward({ machineId: "m_none", remotePort: port, temporary: true, preferRemotePort: true });
      expect(again.id).toBe(fw.id);
      await client.stopPortForward(fw.id);
    } finally {
      busy.close();
    }
  });

  it("sets up the Telegram bridge, pairs and unpairs", async () => {
    const off = await client.getTelegram();
    expect(off.tokenSet).toBe(false);
    await expect(client.setTelegramToken("not a token")).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    const on = await client.setTelegramToken("123456789:" + "AAHintegrationintegrationintegr1234");
    expect(on).toMatchObject({ tokenSet: true, botUsername: "box_bot", enabled: true, tokenStorage: "file" });
    expect(JSON.stringify(on)).not.toContain("AAHintegration");
    const p = await client.createTelegramPairing();
    expect(p.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(p.link).toBe(`https://t.me/box_bot?start=${p.code}`);
    await client.cancelTelegramPairing(p.code);
    const only = await client.setTelegramSettings({ enabled: true, notificationsOnly: true });
    expect(only).toMatchObject({ notificationsOnly: true, notificationsOff: false });
    // Notifications off keeps the bot running; a call without the field keeps them off.
    const quiet = await client.setTelegramSettings({ enabled: true, notificationsOnly: false, notificationsOff: true });
    expect(quiet).toMatchObject({ enabled: true, notificationsOnly: false, notificationsOff: true });
    const kept = await client.setTelegramSettings({ enabled: true, notificationsOnly: false });
    expect(kept.notificationsOff).toBe(true);
    expect((await client.getTelegram()).notificationsOff).toBe(true);
    // Agent replies: on by default and independent of notifications; unset keeps the value.
    expect(kept.repliesOff).toBe(false);
    const noReplies = await client.setTelegramSettings({ enabled: true, notificationsOnly: false, repliesOff: true });
    expect(noReplies).toMatchObject({ notificationsOff: true, repliesOff: true });
    const keptReplies = await client.setTelegramSettings({ enabled: true, notificationsOnly: false, notificationsOff: false });
    expect(keptReplies).toMatchObject({ notificationsOff: false, repliesOff: true });
    expect((await client.getTelegram()).repliesOff).toBe(true);
    await expect(client.unpairTelegram(42n)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    const gone = await client.setTelegramToken("");
    expect(gone).toMatchObject({ tokenSet: false, botUsername: "" });
  });

  it("takes a non-Tailscale address for remote access only with the opt-in", async () => {
    const ra = await client.getRemoteAccess({ recheckRoutes: true });
    expect(ra.allowNonTailscale).toBe(false);
    // The route check runs only while listening on a Tailscale address.
    expect(ra.misroutedPeers).toEqual([]);
    const lan = ra.interfaces.find((i) => !i.isTailscale && i.addresses.some((a) => !a.includes(":")));
    if (!lan) return; // this machine has no such address
    const bindAddress = lan.addresses.find((a) => !a.includes(":"))!;
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, bindAddress, r));
    const port = (busy.address() as AddressInfo).port;
    await new Promise<void>((r) => busy.close(() => r()));
    await expect(client.setRemoteAccess({ enabled: true, bindAddress, port })).rejects.toMatchObject({
      code: ErrorCode.INVALID_ARGUMENT,
      message: `${bindAddress} is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it`,
    });
    const on = await client.setRemoteAccess({ enabled: true, bindAddress, port, allowNonTailscale: true });
    expect(on.allowNonTailscale).toBe(true);
    expect(on.error).toBe("");
    expect(on.urls).toEqual([`http://${bindAddress}:${port}/`]);
    // The opt-in cannot be dropped under a live listener.
    await expect(client.setRemoteAccess({ enabled: true, bindAddress, port, allowNonTailscale: false })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.setRemoteAccess({ enabled: false, bindAddress, port, allowNonTailscale: true });
    const off = await client.setRemoteAccess({ enabled: false, bindAddress, port, allowNonTailscale: false });
    expect(off.allowNonTailscale).toBe(false);
    expect(off.urls).toEqual([]);
  });

  it("reads a vault's link graph", async () => {
    const folder = join(dir, "graph-vault");
    mkdirSync(join(folder, "Topics"), { recursive: true });
    writeFileSync(join(folder, "Retry.md"), "---\nproject: aven\nkind: decision\n---\n# Retry budgets\nSee [[Backoff|backing off]], ![[Backoff#Why]], `[[Code]]` and [[Missing]].\n");
    writeFileSync(join(folder, "Topics", "Backoff.md"), "# Backoff\nUsed by [[Retry budgets]].\n");
    const vault = await client.connectVault({ source: { case: "localPath", value: folder } });

    const notes = await client.getVaultGraph(vault.id);
    expect(notes.map((n) => [n.path, n.title, n.links, n.unresolvedLinks, n.project, n.kind])).toEqual([
      ["Retry.md", "Retry budgets", ["Topics/Backoff.md"], ["Missing"], "aven", "decision"],
      ["Topics/Backoff.md", "Backoff", ["Retry.md"], [], "", ""],
    ]);
    await expect(client.getVaultGraph("vlt_nope")).rejects.toThrow(/not found/);
  });

  it("lints drafts, adds Aven views and exports the graph to a canvas", async () => {
    const folder = join(dir, "obsidian-vault");
    mkdirSync(join(folder, "Topics"), { recursive: true });
    writeFileSync(join(folder, "Topics", "retry-budgets.md"), "---\ntitle: Retry budgets\n---\n# Retry budgets\nSee [[Backoff]].\n");
    writeFileSync(join(folder, "Topics", "Backoff.md"), "# Backoff\n");
    const vault = await client.connectVault({ source: { case: "localPath", value: folder } });

    const fm = "---\ntitle: T\ntags: [a]\nsource: import\nproject: aven\nkind: detail\nreason: r\ncreated: 2026-12-09\n---\n";
    const [linted, clean] = await client.lintNotes(vault.id, [
      { path: "Inbox/A.md", markdown: fm + "See [[Retry budgets]] and [[Nowhere]].\n" },
      { path: "Inbox/B.md", markdown: fm + "Fine, see [[A]].\n" },
    ]);
    expect(linted!.lint.map((i) => [i.code, i.line, i.fixable])).toEqual([
      ["link", 10, true],
      ["link", 10, true],
    ]);
    expect(linted!.fixedMarkdown).toBe(fm + "See [[retry-budgets|Retry budgets]] and Nowhere.\n");
    expect(clean!.lint).toEqual([]);
    expect(clean!.fixedMarkdown).toBe("");

    const views = await client.addAvenViews({ vaultId: vault.id });
    expect(views.paths).toEqual(["Aven/Knowledge.base"]);
    expect(views.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(folder, "Aven", "Knowledge.base"), "utf8")).toContain('name: "Needs links"');
    await expect(client.addAvenViews({ vaultId: vault.id })).rejects.toMatchObject({ code: ErrorCode.ALREADY_EXISTS });

    const exported = await client.exportGraphCanvas({
      vaultId: vault.id,
      positions: [
        { path: "Topics/retry-budgets.md", x: 0, y: 0 },
        { path: "Topics/Backoff.md", x: 40, y: 10 },
      ],
    });
    expect(exported.paths[0]).toMatch(/^Aven\/Graph \d{4}-\d{2}-\d{2}\.canvas$/);
    const canvas = JSON.parse(readFileSync(join(folder, ...exported.paths[0]!.split("/")), "utf8")) as {
      nodes: { id: string; type: string; file: string }[];
      edges: { fromNode: string; toNode: string }[];
    };
    expect(canvas.nodes.map((n) => [n.type, n.file])).toEqual([
      ["file", "Topics/retry-budgets.md"],
      ["file", "Topics/Backoff.md"],
    ]);
    expect(canvas.nodes.every((n) => /^[0-9a-f]{16}$/.test(n.id))).toBe(true);
    expect(canvas.edges).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{16}$/), fromNode: canvas.nodes[0]!.id, toNode: canvas.nodes[1]!.id, toEnd: "arrow" }]);
  });
  // Collects a session's output until it contains `want`.
  function outputUntil(sessionId: string, want: string): Promise<string> {
    return new Promise((res, rej) => {
      let out = "";
      const dec = new TextDecoder();
      const timer = setTimeout(() => rej(new Error(`no ${want} in ${JSON.stringify(out)}`)), 5000);
      const sub = client.attachSession(sessionId, 0n, (o) => {
        out += dec.decode(o.data);
        if (out.includes(want)) {
          clearTimeout(timer);
          sub.cancel();
          res(out);
        }
      });
    });
  }

  it.skipIf(win)("creates and lists an instant session in cwd", async () => {
    const cwd = mkdtempSync(join(dir, "inst-"));
    const s = await client.createSession({ instant: true, cwd, argv: ["sh", "-c", "pwd; exec sleep 30"] });
    expect(s.instant).toBe(true);
    expect(s.worktreeId).toBe("");
    expect(s.cwd).toBe(cwd);
    await outputUntil(s.id, cwd);
    const tail = await client.readSessionTail(s.id, 4096);
    expect(new TextDecoder().decode(tail.data)).toContain(cwd);
    expect(tail.exited).toBe(false);
    await expect(client.readSessionTail("ses_nope")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    const plain = await client.createSession({ argv: ["sleep", "30"] });
    const instant = await client.listSessions({ instant: true });
    expect(instant.map((x) => x.id)).toEqual([s.id]);
    expect((await client.listSessions()).map((x) => x.id)).toEqual(expect.arrayContaining([s.id, plain.id]));
    await client.killSession(s.id);
    await client.killSession(plain.id);
  });

  it.skipIf(win)("submits typed text: the text, then Enter", async () => {
    const s = await client.createSession({ argv: ["/bin/sh", "-c", "echo ready; exec cat"] });
    await outputUntil(s.id, "ready");
    const enc = new TextEncoder();
    // Without submit, the text stays on the line; with it, the daemon
    // presses Enter (after a pause), so cat copies the line back.
    await client.writeSession(s.id, enc.encode("draft "));
    await client.writeSession(s.id, enc.encode("and more\r"), { submit: true });
    await outputUntil(s.id, "draft and more\r\ndraft and more");
    await client.killSession(s.id);
  });

  it.skipIf(win)("starts an instant shell agent in cwd", async () => {
    const cwd = mkdtempSync(join(dir, "inst-"));
    const a = await client.startAgent({ kind: "shell", instant: true, cwd, argv: ["sh", "-c", "pwd; exec sleep 30"] });
    expect(a.instant).toBe(true);
    expect(a.worktreeId).toBe("");
    expect(a.cwd).toBe(cwd);
    await outputUntil(a.sessionId, cwd);

    const listed = await client.listAgents({ instant: true });
    expect(listed.map((x) => x.id)).toEqual([a.id]);
    const sessions = await client.listSessions({ instant: true });
    expect(sessions.find((x) => x.id === a.sessionId)?.agentId).toBe(a.id);
    await client.stopAgent(a.id);
    await expect(client.startAgent({ kind: "shell", argv: ["true"] })).rejects.toThrow(/worktree_id is required/);
  });
  it.skipIf(win)("starts a saved agent machine-wide: instant, in the home folder", async () => {
    // The Start dialog's "This computer · home folder": instant with no cwd, so the daemon uses home.
    await client.saveAgentProfile({ name: "machine-wide", kind: "claude-code", initialPrompt: "Look around." }, { create: true });
    const a = await client.startAgent({ profile: "machine-wide", kind: "claude-code", instant: true, cwd: "", prompt: "this run" });
    expect([a.instant, a.worktreeId, a.profile]).toEqual([true, "", "machine-wide"]);
    expect(a.cwd).toBe((await client.getInfo()).homeDir);
    expect((await client.listAgents({ instant: true })).map((x) => x.id)).toContain(a.id);
    // A bot: one runs per template on the machine.
    await expect(client.startAgent({ profile: "machine-wide", kind: "claude-code", instant: true, cwd: "" })).rejects.toMatchObject({
      code: ErrorCode.ALREADY_EXISTS,
      message: expect.stringContaining(`template machine-wide already runs on this machine as bot ${a.id}`),
    });
    await client.stopAgent(a.id);
    // Once it ended, the template starts again.
    for (let i = 0; i < 100; i++) {
      const st = (await client.listAgents({ instant: true })).find((x) => x.id === a.id)?.status;
      if (st === AgentStatus.DONE || st === AgentStatus.ERROR) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const again = await client.startAgent({ profile: "machine-wide", kind: "claude-code", instant: true, cwd: "" });
    expect(again.id).not.toBe(a.id);
    await client.stopAgent(again.id);
    await client.deleteAgentProfile("machine-wide");
  });
  it.skipIf(win)("starts Claude Code skipping permission prompts as the machine setting says", async () => {
    expect(await client.getAgentSettings()).toMatchObject({ skipPermissions: true, boardPoints: true, boardAfterMinutes: 15 });
    const kinds = await client.listAgentKinds();
    expect(kinds.find((k) => k.id === "claude-code")?.skipPermissionsFlag).toBe("--dangerously-skip-permissions");
    const cwd = mkdtempSync(join(dir, "skip-"));
    const run = async (skipPermissions?: boolean) => {
      const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, prompt: "PRINT-ARGV", ...(skipPermissions === undefined ? {} : { skipPermissions }) });
      const out = await outputUntil(a.sessionId, ":end");
      await client.stopAgent(a.id);
      return { a, flags: out.split(/\s+/).filter((w) => w === "--dangerously-skip-permissions").length };
    };
    let r = await run();
    expect([r.a.skipPermissions, r.flags]).toEqual([true, 1]);

    expect(await client.setAgentSettings({ skipPermissions: false })).toMatchObject({ skipPermissions: false, boardPoints: true });
    expect(await client.setAgentSettings({ boardPoints: false })).toMatchObject({ skipPermissions: false, boardPoints: false });
    expect(await client.setAgentSettings({ boardPoints: true, boardAfterMinutes: 30 })).toMatchObject({ boardPoints: true, boardAfterMinutes: 30 });
    await expect(client.setAgentSettings({ boardAfterMinutes: 0 })).rejects.toThrow(/1 to 1440/);
    await client.setAgentSettings({ boardAfterMinutes: 15 });
    r = await run();
    expect([r.a.skipPermissions, r.flags]).toEqual([false, 0]);
    // The request overrides the setting.
    r = await run(true);
    expect([r.a.skipPermissions, r.flags]).toEqual([true, 1]);
    expect((await client.listAgents({ instant: true })).find((x) => x.id === r.a.id)?.skipPermissions).toBe(true);
    await client.setAgentSettings({ skipPermissions: true });
  });

  it.skipIf(win)("tracks Claude Code sub-agents and turn failures from its hooks", async () => {
    const cwd = mkdtempSync(join(dir, "hooks-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, prompt: "HOOKS" });
    await outputUntil(a.sessionId, ":end");
    const got = (await client.listAgents({ instant: true })).find((x) => x.id === a.id);
    expect([got?.status, got?.statusDetail, got?.runningSubagents]).toEqual([AgentStatus.ERROR, "API Error: Rate limit reached", 2]);
    await client.stopAgent(a.id);
  });

  it.skipIf(win)("streams an agent's chat from its transcript, with its state", async () => {
    const cwd = mkdtempSync(join(dir, "chat-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd });
    const hook = (event: string, payload: object) =>
      execFileSync(bin, ["hook", event], { input: JSON.stringify(payload), env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    const transcript = join(cwd, "session.jsonl");
    const rec = (o: object) => JSON.stringify(o) + "\n";
    writeFileSync(transcript, rec({ type: "user", message: { role: "user", content: "Run the tests" }, timestamp: "2026-12-14T08:00:00Z" }));
    hook("SessionStart", { session_id: "s1", transcript_path: transcript });
    const frames: AgentChat[] = [];
    const sub = client.watchAgentChat(a.id, (c) => frames.push(c));
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(ok()).toBe(true);
    };
    const messages = () => frames.flatMap((f) => f.messages);
    await until(() => messages().length === 1);
    expect(frames[0]!.state).toMatchObject({ agentId: a.id, kind: "claude-code", sessionId: a.sessionId, transcriptFound: true });
    expect(messages()[0]).toMatchObject({ index: 0, role: ChatRole.USER, text: "Run the tests" });
    // A tool call, then the permission prompt it waits on.
    writeFileSync(
      transcript,
      rec({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }] } }),
      { flag: "a" },
    );
    hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "pnpm test" } });
    await until(() => frames.some((f) => f.state?.status === AgentStatus.NEEDS_INPUT));
    expect(frames.findLast((f) => f.state)!.state!.statusDetail).toBe("Allow Bash: pnpm test");
    await until(() => messages().some((m) => m.tool?.summary === "Ran pnpm test"));
    // Paging back reads the same transcript.
    const page = await client.readAgentChat(a.id, 2, 1);
    expect([page.total, page.messages.map((m) => m.index)]).toEqual([2, [1]]);
    // A slash command the CLI ran (Claude Code 2.1.353's local_command records) is one command message.
    writeFileSync(
      transcript,
      rec({ type: "system", subtype: "local_command", content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>", uuid: "c1" }) +
        rec({ type: "system", subtype: "local_command", content: "<local-command-stdout>Kept model as `Opus 5.5`</local-command-stdout>", uuid: "c2" }),
      { flag: "a" },
    );
    await until(() => messages().some((m) => m.role === ChatRole.COMMAND && m.command?.output === "Kept model as `Opus 5.5`"));
    expect(messages().findLast((m) => m.role === ChatRole.COMMAND)!.command).toMatchObject({ name: "/model", args: "" });
    sub.cancel();
    // The "/" menu: built-ins with their kind, and the project's own commands.
    mkdirSync(join(cwd, ".claude", "commands"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "commands", "ship-it.md"), "---\ndescription: Ship the branch\n---\nShip it.");
    const cmds = (await client.listChatCommands(a.id)).commands;
    expect(cmds.find((c) => c.name === "usage")).toMatchObject({ kind: ChatCommandKind.PANEL, source: "built-in" });
    expect(cmds.find((c) => c.name === "ship-it")).toMatchObject({ description: "Ship the branch", source: "project", kind: ChatCommandKind.PROMPT });
    // Shell agents have no chat.
    const sh = await client.startAgent({ kind: "shell", instant: true, cwd, argv: ["sh", "-c", "exec sleep 30"] });
    await expect(client.readAgentChat(sh.id, 0)).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    await client.stopAgent(sh.id);
    await client.stopAgent(a.id);
  });

  it.skipIf(win)("copies a read-only panel from the terminal and closes it", async () => {
    const cwd = mkdtempSync(join(dir, "chat-panel-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, prompt: "PANEL" });
    execFileSync(bin, ["hook", "Stop"], { input: "{}", env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    await outputUntil(a.sessionId, "❯");
    const p = await client.runAgentChatPanel(a.id, "/usage");
    expect(p).toMatchObject({ command: "/usage", cut: false, text: "Settings  Status   Usage\n\nCurrent week (all models)\n███▌      39% used" });
    expect(p.atUnixMs).toBeGreaterThan(0n);
    // The chat stream carries it, for a tab opened later.
    const first = await new Promise<AgentChat>((res) => {
      const sub = client.watchAgentChat(a.id, (f) => {
        sub.cancel();
        res(f);
      });
    });
    expect(first.panels.map((x) => x.command)).toEqual(["/usage"]);
    await expect(client.runAgentChatPanel(a.id, "/config")).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.stopAgent(a.id);
  });

  it.skipIf(win)("moves a message taken back out of the terminal's input line", async () => {
    const cwd = mkdtempSync(join(dir, "chat-taken-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, prompt: "TAKEN-BACK" });
    const hook = (event: string, payload: object) =>
      execFileSync(bin, ["hook", event], { input: JSON.stringify(payload), env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    await outputUntil(a.sessionId, "QUICKSTOP");
    // Claude Code's folders: the transcript ends with the message, and its session file turns idle with no hook.
    const project = join(cwd, "cfg", "projects", "p");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(cwd, "cfg", "sessions"));
    const transcript = join(project, "taken-1.jsonl");
    writeFileSync(
      transcript,
      [
        { type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "say QUICKSTOP" }, timestamp: new Date().toISOString() },
        { type: "last-prompt", lastPrompt: "say QUICKSTOP", leafUuid: "u1" },
      ].map((r) => JSON.stringify(r) + "\n").join(""),
    );
    hook("SessionStart", { session_id: "taken-1", transcript_path: transcript });
    hook("UserPromptSubmit", {});
    writeFileSync(join(cwd, "cfg", "sessions", "1.json"), JSON.stringify({ sessionId: "taken-1", status: "idle", statusUpdatedAt: Date.now() + 1000 }));
    const st = await new Promise<AgentChat>((res) => {
      const sub = client.watchAgentChat(a.id, (f) => {
        if (f.state?.takenBackInput !== TakenBackInput.TEXT) return;
        sub.cancel();
        res(f);
      });
    });
    expect(st.state).toMatchObject({ status: AgentStatus.IDLE, statusDetail: "Interrupted", takenBackIndex: 0, draft: true });
    expect(await client.takeBackAgentChat(a.id)).toBe("say QUICKSTOP");
    await expect(client.takeBackAgentChat(a.id)).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    await client.stopAgent(a.id);
  }, 15_000);

  it.skipIf(win)("lists an agent's background shells, reads their output and stops one", async () => {
    const cwd = join(dir, "shells");
    mkdirSync(cwd);
    const transcript = join(cwd, "session.jsonl");
    const output = join(cwd, "b1.output");
    writeFileSync(output, "one\ntwo\n");
    // After the CLI starts: a shell from before its process is gone.
    const at = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(
      transcript,
      [
        { type: "assistant", timestamp: at, message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 600", description: "Wait", run_in_background: true } }] } },
        { type: "user", timestamp: at, toolUseResult: { backgroundTaskId: "b1", backgroundOutputPath: output }, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: b1." }] } },
        { type: "pr-link", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", timestamp: at },
      ].map((r) => JSON.stringify(r) + "\n").join(""),
    );
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, prompt: "ONE-SHELL" });
    const hook = (event: string, payload: object) =>
      execFileSync(bin, ["hook", event], { input: JSON.stringify(payload), env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    await outputUntil(a.sessionId, "1 shell");
    hook("SessionStart", { session_id: "s1", transcript_path: transcript });
    hook("Stop", {});
    const running = (n: number) =>
      new Promise<AgentChat>((res) => {
        const sub = client.watchAgentChat(a.id, (f) => {
          if (f.state?.runningShells !== n || f.state.status !== AgentStatus.IDLE) return;
          sub.cancel();
          res(f);
        });
      });
    const st = (await running(1)).state!;
    expect(st.shells).toMatchObject([{ id: "b1", command: "sleep 600", description: "Wait", startedAtUnixMs: BigInt(Date.parse(at)) }]);
    expect(await client.readAgentShell(a.id, "b1")).toMatchObject({ text: "one\ntwo", size: 8n, cut: false });
    await client.stopAgentShell(a.id, "b1");
    expect((await running(0)).state!.shells).toEqual([]);
    await expect(client.stopAgentShell(a.id, "b1")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await client.stopAgent(a.id);
  }, 15_000);

  it.skipIf(win)("sends the models Claude Code's own catalog lists with the chat's state", async () => {
    const claude = join(dir, "claude");
    mkdirSync(join(claude, "cache", "model-catalog"), { recursive: true });
    const config = { models: [{ id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work" }], provider_alias_targets: { opus: { default: "claude-opus-5-6" } } };
    writeFileSync(join(claude, "cache", "model-catalog", "org-1-ab-cc.json"), JSON.stringify({ fetchedAt: Date.now(), catalog: { config } }));
    writeFileSync(join(claude, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd: mkdtempSync(join(dir, "chat-models-")) });
    // The daemon looks at the catalog every 5 s; an earlier chat may have found none.
    const models = await new Promise<AgentChat>((res) => {
      const sub = client.watchAgentChat(a.id, (f) => {
        if (!f.state?.models.length) return;
        sub.cancel();
        res(f);
      });
    });
    expect(models.state!.models).toMatchObject([{ alias: "opus", id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work", badge: "" }]);
    rmSync(join(claude, ".claude.json"));
    await client.stopAgent(a.id);
  }, 15_000);

  it.skipIf(win)("fetches a chat image, attaches one and pastes its path, and sets the effort", async () => {
    const cwd = mkdtempSync(join(dir, "chat-img-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd });
    const hook = (event: string, payload: object) =>
      execFileSync(bin, ["hook", event], { input: JSON.stringify(payload), env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    // A 1×1 PNG.
    const png = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
      (c) => c.charCodeAt(0),
    );
    const transcript = join(cwd, "session.jsonl");
    const b64 = btoa(String.fromCharCode(...png));
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Image #1] look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }] }, timestamp: "2026-12-14T08:00:00Z" }) + "\n",
    );
    hook("SessionStart", { session_id: "s1", transcript_path: transcript });
    hook("Stop", {});
    const page = await client.readAgentChat(a.id, 1, 1);
    expect(page.messages[0]!.images[0]).toMatchObject({ part: 0, mediaType: "image/png", width: 1, height: 1, bytes: BigInt(png.length) });
    const img = await client.readChatImage(a.id, 0, 0);
    expect([img.mediaType, img.data]).toEqual(["image/png", png]);
    await expect(client.readChatImage(a.id, 0, 1)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    const at = await client.attachChatImage(a.id, png);
    expect(at.path).toMatch(new RegExp(`attachments/${a.sessionId}/[0-9a-f]+\\.png$`));
    await expect(client.attachChatImage(a.id, new TextEncoder().encode("not an image"))).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    // The fake CLI's terminal echoes what is typed: the pasted path, then the text.
    const echoed = outputUntil(a.sessionId, "what is this");
    await client.sendAgentChat(a.id, "what is this", [at.path]);
    expect(await echoed).toContain(at.path);
    await expect(client.sendAgentChat(a.id, "x", ["/etc/hosts"])).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    const typed = outputUntil(a.sessionId, "/effort high");
    await client.setAgentChatMode(a.id, { effort: "high" });
    await typed;
    await client.stopAgent(a.id);
  });

  it.skipIf(win)("gives an agent a title and says what it asks and did, from its hooks", async () => {
    const cwd = mkdtempSync(join(dir, "notice-"));
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, name: "Fix the login redirect loop" });
    expect([a.name, a.title]).toEqual(["Fix the login redirect loop", "Fix the login redirect loop"]);
    const hook = (event: string, payload: object) =>
      execFileSync(bin, ["hook", event], { input: JSON.stringify(payload), env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock } });
    const get = async () => (await client.listAgents({ instant: true })).find((x) => x.id === a.id);
    hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "pnpm test --filter auth" } });
    expect((await get())?.statusDetail).toBe("Allow Bash: pnpm test --filter auth");
    hook("PreToolUse", { tool_name: "Bash" });
    hook("Stop", { last_assistant_message: "Fixed the loop: the cookie path was wrong. Added a test." });
    const done = await get();
    expect([done?.status, done?.statusDetail, done?.lastMessage]).toEqual([
      AgentStatus.IDLE,
      "Fixed the loop: the cookie path was wrong.",
      "Fixed the loop: the cookie path was wrong. Added a test.",
    ]);
    // The idle reminder leaves it idle.
    hook("Notification", { message: "Claude is waiting for your input", notification_type: "idle_prompt" });
    expect((await get())?.status).toBe(AgentStatus.IDLE);
    await client.stopAgent(a.id);
    await until(async () => (await get())?.status === AgentStatus.DONE);
    expect((await get())?.endedOnPurpose).toBe(true);
  });

  // Polls cond every 50 ms for up to 5 s.
  async function until(cond: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("condition not met in 5 s");
  }

  it.skipIf(win)("runs a project's setup script and holds agents until it succeeds", async () => {
    const repo = join(dir, "setup-repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "go.mod"), "module x\n");
    writeFileSync(join(repo, ".gitignore"), ".env\n");
    writeFileSync(join(repo, ".env"), "A=1\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    const project = await client.addProject({ path: repo });

    const none = await client.getProjectSetup(project.id);
    expect(none).toMatchObject({ source: SetupSource.NONE, storedScript: "", markers: ["go.mod", ".env"] });
    await expect(client.getProjectSetup("prj_nope")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    const script = 'sleep 1; echo "ENV $AVEN_WORKTREE_NAME $AVEN_BRANCH $AVEN_ROOT_PATH"';
    expect(await client.setProjectSetupScript(project.id, script)).toMatchObject({ source: SetupSource.STORED, storedScript: script });
    expect((await client.listProjects()).find((p) => p.id === project.id)?.setupScript).toBe(script);

    const wt = await client.createWorktree({ projectId: project.id, name: "with-setup", runSetup: true });
    expect(wt.setup).toMatchObject({ state: WorktreeSetupState.RUNNING, source: SetupSource.STORED });
    const a = await client.startAgent({ worktreeId: wt.id, kind: "shell", argv: ["sh", "-c", "echo AGENT-UP; exec sleep 30"] });
    expect(a).toMatchObject({ setupWait: AgentSetupWait.WAITING, sessionId: "" });
    await outputUntil(wt.setup!.sessionId, `ENV with-setup with-setup ${realpathSync(repo)}`);
    await until(async () => Boolean((await client.listAgents({ worktreeId: wt.id }))[0]?.sessionId));
    const started = (await client.listAgents({ worktreeId: wt.id }))[0]!;
    expect(started.setupWait).toBe(AgentSetupWait.UNSPECIFIED);
    await outputUntil(started.sessionId, "AGENT-UP");
    expect((await client.listWorktrees(project.id)).find((w) => w.id === wt.id)?.setup?.state).toBe(WorktreeSetupState.SUCCEEDED);
    await client.stopAgent(a.id);

    // A failing setup leaves the agent unstarted until start_agent_now.
    await client.setProjectSetupScript(project.id, "sleep 1; exit 3");
    const bad = await client.createWorktree({ projectId: project.id, name: "bad-setup", runSetup: true });
    const b = await client.startAgent({ worktreeId: bad.id, kind: "shell", argv: ["sh", "-c", "echo LATE-UP; exec sleep 30"] });
    expect(b.setupWait).toBe(AgentSetupWait.WAITING);
    await until(async () => (await client.listAgents({ worktreeId: bad.id }))[0]?.setupWait === AgentSetupWait.FAILED);
    expect((await client.listAgents({ worktreeId: bad.id }))[0]).toMatchObject({ status: AgentStatus.ERROR, sessionId: "" });
    const now = await client.startAgentNow(b.id);
    await outputUntil(now.sessionId, "LATE-UP");
    await expect(client.startAgentNow(b.id)).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    await client.stopAgent(b.id);

    await client.setProjectSetupScript(project.id, "");
    await client.removeProject(project.id);
  });

  it.skipIf(win)("keeps the sidebar order of projects and worktrees", async () => {
    const repos = ["order-a", "order-b"].map((n) => {
      const repo = join(dir, n);
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
      return repo;
    });
    const [a, b] = [await client.addProject({ path: repos[0]! }), await client.addProject({ path: repos[1]! })];
    expect(a.sortOrder).toBe(0n);
    await client.reorderProjects([b.id, a.id]);
    const listed = await client.listProjects();
    expect(listed.find((p) => p.id === b.id)?.sortOrder).toBe(1n);
    expect(listed.find((p) => p.id === a.id)?.sortOrder).toBe(2n);

    const w1 = await client.createWorktree({ projectId: a.id, name: "first" });
    const w2 = await client.createWorktree({ projectId: a.id, name: "second" });
    const other = await client.createWorktree({ projectId: b.id, name: "other" });
    await client.reorderWorktrees(a.id, [w2.id, w1.id]);
    const wts = await client.listWorktrees(a.id);
    expect(wts.find((w) => w.id === w2.id)?.sortOrder).toBe(1n);
    expect(wts.find((w) => w.id === w1.id)?.sortOrder).toBe(2n);
    await expect(client.reorderWorktrees(a.id, [other.id])).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    await client.removeProject(a.id);
    await client.removeProject(b.id);
  });

  it("renames a project, sets and resets its logo, color and default base branch", async () => {
    const repo = join(dir, "settings-repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["-C", repo, "branch", "develop"]);
    const project = await client.addProject({ path: repo });

    expect(await client.listBranches(project.id)).toEqual(["develop", "main"]);
    const renamed = await client.updateProject({ projectId: project.id, name: "Settings demo", defaultBaseBranch: "develop", iconColor: "plum" });
    expect(renamed).toMatchObject({ name: "Settings demo", defaultBaseBranch: "develop", iconColor: "plum", path: project.path });
    expect((await client.listProjects()).find((p) => p.id === project.id)?.name).toBe("Settings demo");
    await expect(client.updateProject({ projectId: project.id, name: " " })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    // A 1x1 PNG, stored re-encoded as PNG; an SVG is refused (the app rasterizes it first).
    const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
    const withLogo = await client.updateProject({ projectId: project.id, logo: png });
    expect(Array.from(withLogo.logo.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(withLogo.name).toBe("Settings demo");
    await expect(client.updateProject({ projectId: project.id, logo: new TextEncoder().encode("<svg/>") })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    const reset = await client.updateProject({ projectId: project.id, logo: new Uint8Array(), iconColor: "" });
    expect(reset.logo.length).toBe(0);
    expect(reset.iconColor).toBe("");
    expect(reset.defaultBaseBranch).toBe("develop");
    await client.removeProject(project.id);
  });

  it.skipIf(win)("restarts and resumes a Claude Code agent as a new session of the same agent", async () => {
    const cwd = mkdtempSync(join(dir, "restart-"));
    // PRINT-ARGV in argv (not the prompt): a restart runs the same argv again.
    const a = await client.startAgent({ kind: "claude-code", instant: true, cwd, argv: ["PRINT-ARGV"], prompt: "first task", skipPermissions: false });
    const first = await outputUntil(a.sessionId, ":end");
    expect(first).toContain("first task");
    await expect(client.restartAgent(a.id, false)).rejects.toThrow(/still running/);

    // The CLI's SessionStart hook, through avend hook as Claude Code runs it, gives its session id.
    execFileSync(bin, ["hook", "SessionStart"], {
      input: JSON.stringify({ session_id: "sess-it-1", hook_event_name: "SessionStart", source: "startup" }),
      env: { ...process.env, AVEN_AGENT_ID: a.id, AVEN_SOCKET: sock },
    });
    expect((await client.listAgents({ instant: true })).find((x) => x.id === a.id)?.cliSessionId).toBe("sess-it-1");
    await client.stopAgent(a.id);
    await until(async () => (await client.listAgents({ instant: true })).find((x) => x.id === a.id)?.status === AgentStatus.DONE);

    const b = await client.restartAgent(a.id, true);
    expect([b.id, b.cwd, b.skipPermissions, b.status]).toEqual([a.id, a.cwd, false, AgentStatus.STARTING]);
    expect(b.sessionId).not.toBe(a.sessionId);
    const argv = (await outputUntil(b.sessionId, ":end")).split(/\s+/);
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-it-1");
    expect(argv).not.toContain("first");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    // The ended session made way for the new one.
    const sessions = await client.listSessions({ instant: true });
    expect(sessions.some((s) => s.id === a.sessionId)).toBe(false);
    expect(sessions.find((s) => s.id === b.sessionId)?.agentId).toBe(a.id);
    await client.stopAgent(a.id);
  });

  it.skipIf(win)("records Claude Code usage from avend statusline and streams machine stats", async () => {
    const events: string[] = [];
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "usageUpserted") events.push(e.kind.value.cli);
    });
    // Before the first reply there are no rate_limits.
    expect(await client.getUsage()).toEqual([]);
    // Reset times ahead of now: a window past its reset is not listed.
    const fiveAt = Math.floor(Date.now() / 1000) + 3600;
    const weekAt = fiveAt + 3 * 86400;
    const input = JSON.stringify({
      session_id: "s1",
      model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
      workspace: { project_dir: dir },
      rate_limits: { five_hour: { used_percentage: 4, resets_at: fiveAt }, seven_day: { used_percentage: 27, resets_at: weekAt } },
    });
    // What Claude Code runs; no statusLine of the user's (empty config dir), so it prints nothing.
    const out = execFileSync(bin, ["statusline", "--socket", sock], { input, env: { ...process.env, CLAUDE_CONFIG_DIR: join(dir, "claude") } });
    expect(out.toString()).toBe("");
    const [snap] = await client.getUsage();
    expect(snap).toMatchObject({ cli: "claude-code", source: "statusline", model: "Opus 5.5", sessionId: "s1" });
    expect(snap!.windows.map((w) => [w.id, w.usedPercent, w.windowMinutes, w.resetsAtUnixMs])).toEqual([
      ["five_hour", 4, 300, BigInt(fiveAt) * 1000n],
      ["seven_day", 27, 10080, BigInt(weekAt) * 1000n],
    ]);
    // The direct call works too, and bad input is refused.
    await expect(client.reportUsage("claude-code", new TextEncoder().encode("{"))).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    for (let i = 0; i < 100 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["claude-code"]);
    sub.cancel();

    const frames: { cpu: number; mem: bigint; disks: number }[] = [];
    const stats = client.watchMachineStats(1000, (s) => {
      frames.push({ cpu: s.cpuPercent, mem: s.memTotalBytes, disks: s.disks.length });
      stats.cancel();
    });
    await stats.done;
    expect(frames).toHaveLength(1);
    expect(frames[0]!.cpu).toBeGreaterThanOrEqual(0);
    expect(frames[0]!.mem > 0n).toBe(true);
    expect(frames[0]!.disks).toBeGreaterThan(0);
  });

  it.skipIf(win)("live usage: off by default, a per-machine setting, numbers from the fake endpoint, the token never sent back", async () => {
    const changed: boolean[] = [];
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "usageSettingsChanged") changed.push(e.kind.value.liveClaude);
    });
    expect(await client.getUsageSettings()).toMatchObject({ liveClaude: false, liveCodex: false });
    // A fake login where Claude Code keeps it (CLAUDE_CONFIG_DIR); never the user's.
    const token = "sk-ant-oat01-FAKE-integration-token";
    mkdirSync(join(dir, "claude"), { recursive: true });
    writeFileSync(join(dir, "claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 3_600_000 } }));
    expect(await client.setUsageSettings({ liveClaude: true })).toMatchObject({ liveClaude: true, liveCodex: false });
    const snaps = await client.refreshUsage();
    const claude = snaps.find((s) => s.cli === "claude-code")!;
    expect(claude).toMatchObject({ source: "live", liveEnabled: true, liveError: "" });
    expect(claude.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["five_hour", 61],
      ["seven_day", 79],
    ]);
    expect(usageHeaders.at(-1)).toMatchObject({ authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" });
    expect(JSON.stringify(snaps, (_k, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain("FAKE-integration");
    expect(await client.setUsageSettings({ liveClaude: false })).toMatchObject({ liveClaude: false });
    for (let i = 0; i < 100 && changed.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(changed).toEqual([true, false]);
    // Off: refresh asks nothing.
    const before = usageHeaders.length;
    await client.refreshUsage();
    expect(usageHeaders.length).toBe(before);
    sub.cancel();
  });

  it.skipIf(win)("writes a pasted image as the terminal paste does: folder 0700, file 0600 in chunks", async () => {
    // The UI's uploadPaste makes ~/.cache/aven/paste and writes 1 MiB chunks; here under dir, not the real home.
    const folder = join(dir, "home", ".cache", "aven", "paste");
    await client.makeDir(folder, true, 0o700);
    await client.makeDir(folder, true, 0o700); // already there: fine
    const path = join(folder, "20261209-101010-abcd.png");
    const first = new Uint8Array(1 << 20).fill(1);
    const rest = Uint8Array.from([2, 3, 4]);
    await client.writeFile({ path, data: first, offset: 0n, truncate: true, mode: 0o600 });
    const e = await client.writeFile({ path, data: rest, offset: BigInt(first.length), truncate: false, mode: 0o600 });
    expect(e.path).toBe(path);
    expect(Number(e.size)).toBe(first.length + rest.length);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path).subarray(-3)).toEqual(Buffer.from(rest));
    // A cancelled upload deletes its folder.
    const drop = join(folder, "20261209-101011-ef01");
    await client.makeDir(drop, false, 0o700);
    await client.writeFile({ path: join(drop, "notes.txt"), data: rest, offset: 0n, truncate: true, mode: 0o600 });
    await client.deletePath(drop, true);
    expect(existsSync(drop)).toBe(false);
  });

  it.skipIf(win)("finds files by name, searches content, cancels a search and reads git status", async () => {
    const repo = join(dir, "search-repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "ignored"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    writeFileSync(join(repo, "src", "agents.ts"), "export interface StartAgentRequest {}\n");
    writeFileSync(join(repo, "README.md"), "Send a StartAgentRequest.\n");
    writeFileSync(join(repo, "ignored", "x.ts"), "StartAgentRequest\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    writeFileSync(join(repo, "README.md"), "Send a StartAgentRequest. Changed.\n");

    const found = await client.findFiles({ root: repo, query: "agts" });
    expect(found.files.map((f) => f.path)).toEqual(["src/agents.ts"]);
    expect((await client.findFiles({ root: repo, query: "x.ts", includeIgnored: true })).files.map((f) => f.path)).toContain("ignored/x.ts");

    const batches: { matches: { path: string; line: number; preview: string }[]; done: boolean; engine: string }[] = [];
    const sub = client.searchContent({ root: repo, query: "StartAgentRequest", caseSensitive: true }, (m) =>
      batches.push({ matches: m.matches.map((x) => ({ path: x.path, line: x.line, preview: x.preview })), done: m.done, engine: m.engine }),
    );
    await sub.done;
    const hits = batches.flatMap((b) => b.matches).map((m) => `${m.path}:${m.line}`).sort();
    expect(hits).toEqual(["README.md:1", "src/agents.ts:1"]);
    expect(batches.at(-1)!.done).toBe(true);

    // Cancel right away: the stream ends without an error.
    const cancelled = client.searchContent({ root: repo, query: "StartAgentRequest" }, () => {});
    cancelled.cancel();
    await expect(cancelled.done).resolves.toBeUndefined();

    await expect(client.findFiles({ root: "relative", query: "x" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    // File links: one answer per path, in order; nothing for what is not there or is not unique.
    const links = await client.resolvePaths(repo, join(repo, "src"), ["agents.ts", "src/agents.ts", "README.md", "src/gone.ts", "../../etc/passwd", "src/"]);
    expect(links.map((l) => [l.path, l.kind])).toEqual([
      [join(repo, "src/agents.ts"), FileKind.FILE],
      [join(repo, "src/agents.ts"), FileKind.FILE],
      [join(repo, "README.md"), FileKind.FILE],
      ["", FileKind.UNSPECIFIED],
      ["", FileKind.UNSPECIFIED],
      [join(repo, "src"), FileKind.DIR],
    ]);
    await expect(client.resolvePaths("relative", "", ["x"])).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    // An HTML file over HTTP, with the files it links to and nothing outside the worktree.
    mkdirSync(join(repo, "site/css"), { recursive: true });
    writeFileSync(join(repo, "site/a.html"), "<h1>hi</h1>");
    writeFileSync(join(repo, "site/css/a.css"), "h1{}");
    const page = await client.openFilePreview({ path: join(repo, "site/a.html"), root: repo });
    expect(page.root).toBe(repo);
    expect(page.url).toBe(`${page.baseUrl}site/a.html`);
    expect(await (await fetch(page.url)).text()).toBe("<h1>hi</h1>");
    expect((await fetch(new URL("css/a.css", page.url))).headers.get("content-type")).toContain("text/css");
    expect((await fetch(`${page.baseUrl}..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${page.baseUrl}.git/config`)).status).toBe(404);
    expect((await fetch(new URL("/preview/site/a.html", page.url))).status).toBe(404);
    await expect(client.openFilePreview({ path: join(repo, "site/gone.html"), root: repo })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    rmSync(join(repo, "site"), { recursive: true });

    const status = await client.gitPathStatus(repo);
    expect(status.isRepo).toBe(true);
    expect(Object.fromEntries(status.entries.map((e) => [e.path, e.code]))).toMatchObject({ "README.md": " M", "ignored/": "!!" });
  });

  it.skipIf(win)("reports a worktree's last activity: HEAD commit time, then terminal output", async () => {
    const repo = join(dir, "activity-repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const date = "2024-03-01T12:00:00Z";
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], {
      env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
    });
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;
    expect(wt.lastActivityUnixMs).toBe(BigInt(Date.parse(date)));
    expect(wt.lastActivityKind).toBe(WorktreeActivityKind.COMMIT);

    // Output in the worktree's session: sent at once (the worktree was idle).
    const upserts: { at: bigint; kind: WorktreeActivityKind }[] = [];
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "worktreeUpserted" && e.kind.value.id === wt.id) upserts.push({ at: e.kind.value.lastActivityUnixMs, kind: e.kind.value.lastActivityKind });
    });
    const before = BigInt(Date.now());
    const s = await client.createSession({ worktreeId: wt.id, argv: ["sh", "-c", "echo hi; exec sleep 30"] });
    for (let i = 0; i < 250 && upserts.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(upserts[0]).toMatchObject({ kind: WorktreeActivityKind.TERMINAL });
    expect(upserts[0]!.at >= before).toBe(true);
    const listed = (await client.listWorktrees(project.id))[0]!;
    expect(listed.lastActivityUnixMs >= before).toBe(true);
    sub.cancel();
    await client.killSession(s.id);
    await client.removeProject(project.id);
  });

  it.skipIf(win)("lists a worktree's changes, diffs a file and reads its branch info", async () => {
    const repo = join(dir, "changes-repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "First commit"]);
    writeFileSync(join(repo, "a.txt"), "one\nTWO\n");
    writeFileSync(join(repo, "b.txt"), "staged\n");
    execFileSync("git", ["-C", repo, "add", "b.txt"]);
    writeFileSync(join(repo, "c.txt"), "new\n");
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;

    const ch = await client.gitChanges(wt.id);
    expect(ch.unstaged.map((c) => [c.path, c.status, c.added, c.removed])).toEqual([["a.txt", "M", 1, 1]]);
    expect(ch.staged.map((c) => [c.path, c.status])).toEqual([["b.txt", "A"]]);
    expect(ch.untracked.map((c) => [c.path, c.added])).toEqual([["c.txt", 1]]);
    expect(ch.conflicted).toEqual([]);
    expect(ch.truncated).toBe(false);

    const diff = await client.gitDiff({ worktreeId: wt.id, path: "a.txt" });
    expect(diff.text).toContain("-two\n+TWO\n");
    expect(diff.binary).toBe(false);
    expect((await client.gitDiff({ worktreeId: wt.id, path: "b.txt", staged: true })).text).toContain("+staged");
    await expect(client.gitDiff({ worktreeId: wt.id, path: "../x" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    // The old side of a change, from HEAD and from the index.
    const old = await client.readGitFile({ worktreeId: wt.id, path: "a.txt", rev: "HEAD" });
    expect(new TextDecoder().decode(old.data)).toBe("one\ntwo\n");
    expect(old).toMatchObject({ totalSize: 8n, eof: true });
    expect(new TextDecoder().decode((await client.readGitFile({ worktreeId: wt.id, path: "b.txt" })).data)).toContain("staged");
    await expect(client.readGitFile({ worktreeId: wt.id, path: "a.txt", rev: "-x" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });

    const info = await client.worktreeInfo(wt.id);
    expect(info).toMatchObject({ branch: "main", upstream: "", ahead: 0, behind: 0, headSubject: "First commit", remoteName: "", remoteUrl: "" });
    expect(info.headSha).toBe(wt.headSha);
    await expect(client.gitChanges("wt_nope")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await client.removeProject(project.id);
  });

  it.skipIf(win)("stages, unstages, discards and commits in a worktree", async () => {
    const repo = join(dir, "stage-repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.txt"), "one\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "First commit"]);
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "b.txt"), "new\n");
    writeFileSync(join(repo, "scratch.txt"), "tmp\n");
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;

    await client.gitStage({ worktreeId: wt.id, paths: ["a.txt", "b.txt"] });
    let ch = await client.gitChanges(wt.id);
    expect(ch.staged.map((c) => [c.path, c.status])).toEqual([["a.txt", "M"], ["b.txt", "A"]]);
    await client.gitUnstage({ worktreeId: wt.id, paths: ["b.txt"] });
    ch = await client.gitChanges(wt.id);
    expect(ch.untracked.map((c) => c.path)).toEqual(["b.txt", "scratch.txt"]);

    await expect(client.gitDiscard({ worktreeId: wt.id, paths: ["scratch.txt"] })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await expect(client.gitDiscard({ worktreeId: wt.id, paths: ["../x"], deleteUntracked: true })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.gitDiscard({ worktreeId: wt.id, paths: ["scratch.txt"], deleteUntracked: true });
    expect(existsSync(join(repo, "scratch.txt"))).toBe(false);

    const res = await client.gitCommit({ worktreeId: wt.id, message: "Change a\n\nBody." });
    expect(res.subject).toBe("Change a");
    expect(res.sha.startsWith(res.shortSha)).toBe(true);
    expect(execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim()).toBe(res.sha);
    await expect(client.gitCommit({ worktreeId: wt.id, message: "Again" })).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    expect((await client.gitChanges(wt.id)).staged).toEqual([]);
    await client.removeProject(project.id);
  });
  it.skipIf(win)("records the terminal that opened a session through aven terminal open", async () => {
    const repo = join(dir, "spawn-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;
    const { id: parentId, token } = await tokenSession(client, wt.id);
    const parent = (await client.listSessions(wt.id)).find((s) => s.id === parentId)!;
    expect(parent.parentSessionId).toBe("");

    const seen: string[] = [];
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "sessionUpserted" && e.kind.value.parentSessionId) seen.push(e.kind.value.parentSessionId);
    });
    const out = execFileSync(bin, ["cli", "terminal", "open", "--title", "dev", "--json"], {
      env: cliEnv(sock, { AVEN_SESSION_ID: parent.id, AVEN_SESSION_TOKEN: token }),
      encoding: "utf8",
    });
    const opened = JSON.parse(out) as { id: string; parentSessionId: string; worktreeId: string; title: string; autoClose?: boolean };
    expect(opened).toMatchObject({ parentSessionId: parent.id, worktreeId: wt.id, title: "dev", autoClose: true });
    const listed = (await client.listSessions(wt.id)).find((s) => s.id === opened.id);
    expect(listed?.parentSessionId).toBe(parent.id);
    for (let i = 0; i < 250 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(seen).toContain(parent.id);
    sub.cancel();

    // Stopped on purpose (the app's Stop): ended_by CLOSED, then forgotten.
    let endedBy: SessionEndReason | undefined;
    let removed = false;
    const sub2 = client.watchEvents((e) => {
      if (e.kind.case === "sessionUpserted" && e.kind.value.id === opened.id && e.kind.value.state === SessionState.EXITED) endedBy = e.kind.value.endedBy;
      if (e.kind.case === "sessionRemoved" && e.kind.value === opened.id) removed = true;
    });
    await client.killSession(opened.id);
    for (let i = 0; i < 500 && !removed; i++) await new Promise((r) => setTimeout(r, 20));
    sub2.cancel();
    expect(endedBy).toBe(SessionEndReason.CLOSED);
    expect(removed).toBe(true);

    // Without its token, AVEN_SESSION_ID is not believed (not taken for the user either).
    expect(() =>
      execFileSync(bin, ["cli", "terminal", "open", "--json"], { env: cliEnv(sock, { AVEN_SESSION_ID: parent.id }), encoding: "utf8", stdio: "pipe" }),
    ).toThrow(/AVEN_SESSION_TOKEN/);

    // A caller that is not a live terminal of this worktree is no parent.
    await client.killSession(parent.id);
    for (let i = 0; i < 250 && (await client.listSessions(wt.id)).some((s) => s.id === parent.id && s.state === SessionState.RUNNING); i++) await new Promise((r) => setTimeout(r, 20));
    // Closed on purpose, it is forgotten, and its token with it: an agent cannot outlive its terminal's identity.
    for (let i = 0; i < 250 && (await client.listSessions(wt.id)).some((s) => s.id === parent.id); i++) await new Promise((r) => setTimeout(r, 20));
    expect(() =>
      execFileSync(bin, ["cli", "terminal", "open", "--json"], { env: cliEnv(sock, { AVEN_SESSION_ID: parent.id, AVEN_SESSION_TOKEN: token }), encoding: "utf8", stdio: "pipe" }),
    ).toThrow(/AVEN_SESSION_TOKEN/);
    for (const s of await client.listSessions(wt.id)) await client.killSession(s.id, true).catch(() => {});
    await client.removeProject(project.id);
  });

  it.skipIf(win)("keeps the session of an agent another agent stopped, and says who stopped it", async () => {
    const cwd = mkdtempSync(join(dir, "stopped-by-"));
    const coord = await client.startAgent({ kind: "shell", instant: true, cwd, argv: PRINT_TOKEN });
    const token = await printedToken(client, coord.sessionId);
    const child = await client.startAgent({ kind: "shell", instant: true, cwd, argv: ["sleep", "30"], parentAgentId: coord.id });
    execFileSync(bin, ["cli", "agent", "stop", child.id], { env: cliEnv(sock, { AVEN_SESSION_ID: coord.sessionId, AVEN_SESSION_TOKEN: token }) });
    const get = async () => (await client.listAgents()).find((a) => a.id === child.id)!;
    for (let i = 0; i < 250 && (await get()).status !== AgentStatus.DONE; i++) await new Promise((r) => setTimeout(r, 20));
    const ended = await get();
    expect(ended).toMatchObject({ status: AgentStatus.DONE, stoppedByAgentId: coord.id, endedOnPurpose: true });
    expect(ended.stoppedAtUnixMs).toBeGreaterThan(0n);
    // Past the second after which a session closed on purpose is forgotten.
    await new Promise((r) => setTimeout(r, 1500));
    const kept = (await client.listSessions()).find((s) => s.id === child.sessionId);
    expect(kept).toMatchObject({ state: SessionState.EXITED, endedBy: SessionEndReason.CLOSED });
    await client.killSession(child.sessionId, true);
    await client.stopAgent(coord.id);
  });

  it.skipIf(win)("records agent-CLI interactions for the project graph and lists them", async () => {
    const repo = join(dir, "graph-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;
    const caller = await tokenSession(client, wt.id);
    const target = await client.createSession({ worktreeId: wt.id, argv: ["/bin/sh", "-c", "exec cat"] });

    const live: Interaction[] = [];
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "interaction") live.push(e.kind.value);
    });
    // Give the watch a moment to subscribe before the command runs.
    await new Promise((r) => setTimeout(r, 100));
    execFileSync(bin, ["cli", "terminal", "send", target.id, "--text", "secret words"], {
      env: cliEnv(sock, { AVEN_SESSION_ID: caller.id, AVEN_SESSION_TOKEN: caller.token }),
      encoding: "utf8",
    });
    for (let i = 0; i < 250 && live.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    sub.cancel();
    expect(live[0]).toMatchObject({
      source: InteractionSource.AGENT,
      verb: InteractionVerb.TYPED,
      callerSessionId: caller.id,
      targetSessionId: target.id,
      targetWorktreeId: wt.id,
      projectId: project.id,
      preview: "",
    });
    const listed = await client.listInteractions(project.id);
    expect(listed.map((i) => i.id)).toContain(live[0]!.id);
    expect(await client.listInteractions("prj_missing")).toEqual([]);

    for (const s of await client.listSessions(wt.id)) await client.killSession(s.id, true).catch(() => {});
    await client.removeProject(project.id);
  });

  it("keeps orchestration settings, lists dispatches and messages, and installs the agent skill", async () => {
    const st = await client.getOrchestrationSettings();
    expect(st).toMatchObject({ allowAgentActions: true, remote: false, maxWorkers: 0, maxDepth: 2, minFreeMemoryBytes: BigInt(2 * 1024 ** 3) });
    expect(await client.setOrchestrationSettings({ minFreeMemoryBytes: BigInt(1024 ** 3), maxWorkers: 3 })).toMatchObject({
      minFreeMemoryBytes: BigInt(1024 ** 3),
      maxWorkers: 3,
      allowAgentActions: true,
    });
    await client.setOrchestrationSettings({ minFreeMemoryBytes: BigInt(2 * 1024 ** 3), maxWorkers: 0 });
    expect(await client.listDispatches()).toEqual([]);
    expect(await client.listOrchestrationMessages()).toEqual([]);
    await client.markOrchestrationMessagesRead([]);
    await expect(client.stopDispatch("dsp_missing")).rejects.toThrow(/not found/);

    const before = await client.getAgentSkills();
    expect(before.targets.map((t) => [t.target, t.installed])).toEqual([
      [AgentSkillTarget.CLAUDE_CODE, false],
      [AgentSkillTarget.CODEX, false],
    ]);
    const after = await client.installAgentSkill(AgentSkillTarget.CLAUDE_CODE);
    expect(after.targets[0]?.installed).toBe(true);
    expect(readFileSync(join(dir, "claude", "skills", "aven", "SKILL.md"), "utf8")).toContain("aven skills get aven");
    expect((await client.installAgentSkill(AgentSkillTarget.CLAUDE_CODE, true)).targets[0]?.installed).toBe(false);
  });

  it.skipIf(win)("lets the user message a terminal from outside Aven, and lists the message as the user's", async () => {
    const repo = join(dir, "user-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;
    const target = await tokenSession(client, wt.id);

    // No AVEN_SESSION_ID: the CLI acts as the user.
    const sent = JSON.parse(execFileSync(bin, ["cli", "orchestration", "send", "--to", target.id, "--body", "From a plain terminal", "--json"], { env: cliEnv(sock), encoding: "utf8" })) as {
      id: string;
      fromUser?: boolean;
    };
    expect(sent.fromUser).toBe(true);
    const listed = (await client.listOrchestrationMessages()).find((m) => m.id === sent.id);
    expect(listed).toMatchObject({ fromUser: true, toUser: false, fromAgentId: "", fromSessionId: "", toSessionId: target.id, body: "From a plain terminal" });
    const interactions = await client.listInteractions(project.id);
    expect(interactions.find((i) => i.messageId === sent.id)).toMatchObject({ source: InteractionSource.USER, verb: InteractionVerb.MESSAGED, callerSessionId: "", targetSessionId: target.id });

    // The terminal reads it with its token; the user may not type into it.
    const checked = JSON.parse(
      execFileSync(bin, ["cli", "orchestration", "check", "--json"], { env: cliEnv(sock, { AVEN_SESSION_ID: target.id, AVEN_SESSION_TOKEN: target.token }), encoding: "utf8" }),
    ) as { messages: { id: string; fromUser?: boolean }[] };
    expect(checked.messages).toEqual([expect.objectContaining({ id: sent.id, fromUser: true })]);
    expect(() => execFileSync(bin, ["cli", "terminal", "send", target.id, "--text", "x"], { env: cliEnv(sock), encoding: "utf8", stdio: "pipe" })).toThrow(/inside an Aven terminal, or use the app/);

    for (const s of await client.listSessions(wt.id)) await client.killSession(s.id, true).catch(() => {});
    await client.removeProject(project.id);
  });

  it.skipIf(win)("keeps a project's board: items, columns, answers, history, and what a terminal adds", async () => {
    const repo = join(dir, "board-repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const project = await client.addProject({ path: repo });
    const wt = (await client.listWorktrees(project.id))[0]!;
    expect(await client.listBoard(project.id)).toMatchObject({ boards: [{ projectId: project.id, columns: [], doneCount: 0 }], items: [] });

    const item = await client.addBoardItem({ projectId: project.id, title: "Try it on the Mac", kind: BoardItemKind.ACTION });
    expect(item).toMatchObject({ priority: BoardPriority.P2, source: { kind: BoardSourceKind.MANUAL }, blocks: "" });
    const column = (await client.saveBoardColumn(project.id, "Test on my Mac")).columns[0]!;
    expect((await client.saveBoardColumn(project.id, "On my Mac", column.id)).columns).toMatchObject([{ id: column.id, name: "On my Mac" }]);
    expect(await client.updateBoardItem({ itemId: item.id, columnId: column.id, priority: BoardPriority.P1 })).toMatchObject({ columnId: column.id, prioritySetByUser: true });
    expect((await client.removeBoardColumn(column.id)).columns).toEqual([]);
    expect((await client.listBoard(project.id)).items[0]?.columnId).toBe("");

    // A question from a terminal; it runs no agent, so the answer closes it.
    const term = await tokenSession(client, wt.id);
    const env = cliEnv(sock, { AVEN_SESSION_ID: term.id, AVEN_SESSION_TOKEN: term.token });
    const asked = JSON.parse(execFileSync(bin, ["cli", "board", "add", "Keep the old API?", "--kind", "question", "--json"], { env, encoding: "utf8" })) as { id: string };
    expect((await client.listBoard(project.id)).items.find((i) => i.id === asked.id)).toMatchObject({ source: { kind: BoardSourceKind.AGENT_CHAT, sessionId: term.id }, blocks: "terminal" });
    expect(await client.answerBoardItem(asked.id, "Until v2")).toMatchObject({ resolution: "Until v2", closedBy: BoardClosedBy.USER });
    // Not needed: closed as dismissed, and the terminal cannot ask it again until it is reopened.
    const unneeded = JSON.parse(execFileSync(bin, ["cli", "board", "add", "Which logo?", "--kind", "question", "--json"], { env, encoding: "utf8" })) as { id: string };
    expect(await client.dismissBoardItem(unneeded.id)).toMatchObject({ dismissed: true, closedBy: BoardClosedBy.USER, answerToAgentId: "" });
    expect(() => execFileSync(bin, ["cli", "board", "add", "Which logo?", "--kind", "question"], { env, stdio: "pipe" })).toThrow(/the user dismissed/);
    expect(await client.updateBoardItem({ itemId: unneeded.id, columnId: "" })).toMatchObject({ dismissed: false, closedAtUnixMs: 0n });
    await client.deleteBoardItem(unneeded.id);
    await expect(client.handOffBoardItem(item.id, "agt_missing")).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });

    // The same point from the terminal, merged into the user's item and taken out again.
    const dup = JSON.parse(execFileSync(bin, ["cli", "board", "add", "Mac test?", "--kind", "action", "--duplicate-of", item.id, "--json"], { env, encoding: "utf8" })) as { id: string };
    expect(await client.mergeBoardItem(dup.id)).toMatchObject({ id: item.id, title: "Try it on the Mac", merged: [{ itemId: dup.id, title: "Mac test?", source: { sessionId: term.id } }] });
    expect((await client.listBoard(project.id)).items.find((i) => i.id === dup.id)).toMatchObject({ mergedInto: item.id, closedBy: BoardClosedBy.USER });
    expect(await client.updateBoardItem({ itemId: dup.id, columnId: "" })).toMatchObject({ mergedInto: "", closedAtUnixMs: 0n });
    await client.deleteBoardItem(dup.id);

    await client.closeBoardItem(item.id, "works");
    expect((await client.listBoard(project.id, 1)).items).toHaveLength(1);
    expect(await client.clearBoardHistory(project.id)).toMatchObject({ doneCount: 0 });
    const loose = await client.addBoardItem({ title: "No project" });
    expect((await client.listBoard("")).items).toMatchObject([{ id: loose.id, projectId: "" }]);
    await client.deleteBoardItem(loose.id);
    expect((await client.listBoard("")).items).toEqual([]);

    for (const s of await client.listSessions(wt.id)) await client.killSession(s.id, true).catch(() => {});
    await client.removeProject(project.id);
  });
});

// upgrade_daemon on a daemon of its own: the shared one above must not be
// replaced under the other cases.
describe.skipIf(!existsSync(bin))("avend upgrade_daemon", () => {
  let dir: string;
  let daemon: ChildProcess;
  let sock: string;
  const clients: WebSocket[] = [];

  async function dial(): Promise<AvenClient> {
    for (let i = 0; ; i++) {
      try {
        const ws = await open(sock);
        clients.push(ws);
        return new AvenClient(wsTransport(ws));
      } catch (err) {
        if (i >= 250) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "aven-up-"));
    sock = win ? `\\\\.\\pipe\\aven-it-${randomBytes(6).toString("hex")}` : join(dir, "d.sock");
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: { ...process.env, AVEN_HOME: join(dir, "home"), AVEN_SKIP_SHELL_PATH: "1" },
    });
  });

  afterAll(async () => {
    clients.forEach((ws) => ws.close());
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise((r) => daemon.once("exit", r));
      daemon.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("refuses a binary that is not avend", async () => {
    const c = await dial();
    const err = await c.upgradeDaemon(join(dir, "missing")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AvenError);
    expect((err as AvenError).code).toBe(win ? ErrorCode.UNIMPLEMENTED : ErrorCode.INVALID_ARGUMENT);
  });

  it.skipIf(win)("re-execs in place, keeping a running terminal", async () => {
    const c = await dial();
    const before = await c.getInfo();
    expect(before.lastHandoff).toBeUndefined();
    const s = await c.createSession({ argv: ["/bin/sh", "-c", "echo ready; exec cat"], cwd: dir });
    let out = "";
    let seq = 0n;
    const sub = c.attachSession(s.id, 0n, (o) => {
      out += new TextDecoder().decode(o.data);
      seq = o.seq > seq ? o.seq : seq;
    });
    await expect.poll(() => out, { timeout: 10_000 }).toContain("ready");
    const res = await c.upgradeDaemon(bin);
    expect(res.version).toBe(before.version);
    expect(res.sessions).toBe(1);
    await sub.done.catch(() => {});

    const c2 = await dial();
    const after = await c2.getInfo();
    expect(after.pid).toBe(before.pid);
    expect(after.lastHandoff?.fromVersion).toBe(before.version);
    expect(after.lastHandoff?.lost).toEqual([]);
    const [kept] = await c2.listSessions();
    expect(kept?.pid).toBe(s.pid);
    let more = "";
    const sub2 = c2.attachSession(s.id, seq, (o) => (more += new TextDecoder().decode(o.data)));
    sub2.done.catch(() => {}); // ends with the kill below, or the connection
    await c2.writeSession(s.id, new TextEncoder().encode("still here\n"));
    await expect.poll(() => more, { timeout: 10_000 }).toContain("still here");
    expect(more).not.toContain("ready");
    await c2.killSession(s.id);
  });
});

// A remote machine's daemon (avend serve --remote) runs its own assistant:
// its settings say where it runs, and a logged-out `claude` there is an
// error event that says to log in on that machine over SSH.
describe.skipIf(!existsSync(bin) || win)("avend --remote assistant", () => {
  let dir: string;
  let daemon: ChildProcess;
  let ws: WebSocket;
  let client: AvenClient;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aven-rm-"));
    const sock = join(dir, "d.sock");
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, "claude"),
      `#!/bin/sh
case "$1" in
  --version) echo "2.1.335 (Claude Code)"; exit 0 ;;
  --help) echo "  --tools <tools...>"; exit 0 ;;
esac
cat >/dev/null
echo '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}'
`,
    );
    chmodSync(join(fakeBin, "claude"), 0o755);
    daemon = spawn(bin, ["serve", "--remote", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: { ...process.env, AVEN_HOME: join(dir, "home"), AVEN_SKIP_SHELL_PATH: "1", CLAUDE_CONFIG_DIR: join(dir, "claude"), PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
    });
    for (let i = 0; ; i++) {
      try {
        ws = await open(sock);
        break;
      } catch (err) {
        if (i >= 150) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    client = new AvenClient(wsTransport(ws));
  });

  afterAll(async () => {
    ws?.close();
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise((r) => daemon.once("exit", r));
      daemon.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("says where it runs and how to log in there", async () => {
    expect(await client.getAssistantSettings()).toMatchObject({ cli: "claude-code", machine: hostname(), remote: true });
    const events: AssistantEvent[] = [];
    await client.assistantSend({ text: "what is running?" }, (e) => events.push(e)).done;
    const last = events.at(-1)!.kind;
    expect(last.case).toBe("error");
    expect(last.case === "error" && last.value).toContain(`log in on ${hostname()}: connect to it over SSH`);
  });
});

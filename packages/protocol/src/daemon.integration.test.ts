// Runs the TS client against a real avend binary (built by `pnpm build:daemon`).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AvenClient, AvenError, type Transport } from "./client.js";
import type { AssistantEvent } from "./gen/aven/v1/assistant_pb.js";
import { ErrorCode } from "./gen/aven/v1/daemon_pb.js";

const win = process.platform === "win32";
const bin = join(import.meta.dirname, "../../../daemon/bin/host", win ? "avend.exe" : "avend");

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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aven-"));
    const sock = win ? `\\\\.\\pipe\\aven-it-${randomBytes(6).toString("hex")}` : join(dir, "d.sock");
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
prompt=$(cat)
# The assistant: a short stream-json run, or a slow one to cancel.
case " $* " in *" stream-json "*)
  case "$prompt" in *SLOW*) echo $$ > "${join(dir, "assistant.pid")}"; exec sleep 30 ;; esac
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
    // Keep the test daemon away from the user's ~/.aven data.
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: {
        ...process.env,
        AVEN_HOME: join(dir, "home"),
        // The fake CLIs must stay first on PATH.
        AVEN_SKIP_SHELL_PATH: "1",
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
    expect(await client.getAssistantSettings()).toMatchObject({ cli: "claude-code", model: "" });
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

    // Stop kills the CLI; a second send to the running thread is refused.
    const slow = client.assistantSend({ threadId, text: "SLOW" }, () => {});
    const pidFile = join(dir, "assistant.pid");
    for (let i = 0; i < 250 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expect(client.assistantSend({ threadId, text: "again" }, () => {}).done).rejects.toMatchObject({ code: ErrorCode.ALREADY_EXISTS });
    expect((await client.listAssistantThreads())[0]?.running).toBe(true);
    slow.cancel();
    await slow.done;
    expect(await gone(pid)).toBe(true);

    // Tools work only inside a live run, with its token.
    await expect(client.assistantToolCall({ runId: first.runId, token: "x", tool: "list_projects" })).rejects.toThrow(/no live assistant run/);
    await expect(client.resolveAssistantAction("act_1", true)).rejects.toMatchObject({ code: ErrorCode.UNIMPLEMENTED });

    expect(await client.setAssistantSettings({ cli: "codex", model: "gpt-5" })).toMatchObject({ cli: "codex", model: "gpt-5" });
    expect(await client.getAssistantSettings()).toMatchObject({ cli: "codex", model: "gpt-5" });
    await expect(client.setAssistantSettings({ cli: "gemini" })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT });
    await client.setAssistantSettings({});

    await client.deleteAssistantThread(threadId);
    expect(await client.listAssistantThreads()).toEqual([]);
    await expect(client.getAssistantThread(threadId)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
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
});

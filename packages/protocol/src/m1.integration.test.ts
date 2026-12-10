// M1 flow against a real avend: project → worktree (with setup) → terminal → agent.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AgentStatus } from "./gen/aven/v1/agents_pb.js";
import type { Event } from "./gen/aven/v1/daemon_pb.js";
import { SessionState } from "./gen/aven/v1/sessions_pb.js";
import { AvenClient, type Transport } from "./client.js";

const bin = join(import.meta.dirname, "../../../daemon/bin/host/avend");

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

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!existsSync(bin) || process.platform === "win32")("M1 flow against avend", () => {
  let dir: string;
  let repo: string;
  let daemon: ChildProcess;
  let ws: WebSocket;
  let c: AvenClient;
  const events: Event[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aven-m1-"));
    repo = join(dir, "repo");
    mkdirSync(join(repo, ".aven"), { recursive: true });
    git(repo, "init");
    writeFileSync(join(repo, ".aven", "setup.sh"), "echo setup-ran > setup.out\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    const sock = join(dir, "d.sock");
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: { ...process.env, AVEN_HOME: join(dir, "home") },
    });
    await until(() => (existsSync(sock) ? true : undefined));
    ws = new WebSocket(`ws+unix://${sock}:/rpc`);
    await new Promise((res, rej) => (ws.once("open", res), ws.once("error", rej)));
    c = new AvenClient(wsTransport(ws));
    c.watchEvents((e) => events.push(e)).done.catch(() => {});
  });

  afterAll(() => {
    ws?.close();
    daemon?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs the whole loop", async () => {
    const project = await c.addProject({ path: repo });
    expect(project.defaultBaseBranch).toBe("main");
    expect((await c.listProjects()).map((p) => p.id)).toEqual([project.id]);

    const wt = await c.createWorktree({ projectId: project.id, name: "feature-x", runSetup: true });
    expect(wt.branch).toBe("feature-x");
    expect(existsSync(wt.path)).toBe(true);
    await until(() => (existsSync(join(wt.path, "setup.out")) ? true : undefined));
    // The event comes over the socket; the setup script can write its file first.
    await until(() => (events.some((e) => e.kind.case === "worktreeUpserted" && e.kind.value.id === wt.id) ? true : undefined));

    // A terminal session in the worktree; output streams back.
    const s = await c.createSession({ worktreeId: wt.id, argv: ["sh", "-c", "pwd; echo hello-from-pty"] });
    let out = "";
    const sub = c.attachSession(s.id, 0n, (o) => (out += new TextDecoder().decode(o.data)));
    await sub.done;
    expect(out).toContain("hello-from-pty");
    expect(out).toContain("feature-x");
    const exited = await until(async () => {
      const [x] = await c.listSessions(wt.id).then((l) => l.filter((y) => y.id === s.id));
      return x?.state === SessionState.EXITED ? x : undefined;
    });
    expect(exited.exitCode).toBe(0);

    // An interactive session takes input in order.
    const cat = await c.createSession({ worktreeId: wt.id, argv: ["cat"] });
    let echoed = "";
    const catSub = c.attachSession(cat.id, 0n, (o) => (echoed += new TextDecoder().decode(o.data)));
    for (const ch of "abc\r") await c.writeSession(cat.id, new TextEncoder().encode(ch));
    await until(() => (echoed.includes("abc") ? true : undefined));
    await c.killSession(cat.id);
    await catSub.done.catch(() => {});

    // A shell agent finishes as DONE.
    const kinds = await c.listAgentKinds();
    expect(kinds.find((k) => k.id === "shell")?.installed).toBe(true);
    const agent = await c.startAgent({ worktreeId: wt.id, kind: "shell", argv: ["sh", "-c", "echo agent-ok"] });
    const done = await until(async () => {
      const a = (await c.listAgents({ worktreeId: wt.id })).find((x) => x.id === agent.id);
      return a && a.status === AgentStatus.DONE ? a : undefined;
    });
    expect(done.sessionId).not.toBe("");
    expect(events.some((e) => e.kind.case === "agentUpserted" && e.kind.value.id === agent.id)).toBe(true);

    await c.removeWorktree({ worktreeId: wt.id, force: true });
    expect((await c.listWorktrees(project.id)).some((w) => w.id === wt.id)).toBe(false);
  });
});

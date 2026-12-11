import { describe, expect, it } from "vitest";
import { AgentStatus, AvenClient } from "@aven/protocol";
import { Store } from "./store.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";

/** Resolves once cond() holds for the store's state. */
function until(store: Store, cond: () => boolean, ms = 5000): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => (unsub(), reject(new Error("timed out waiting for store"))), ms);
    const unsub = store.subscribe(() => {
      if (cond()) {
        clearTimeout(t);
        unsub();
        resolve();
      }
    });
  });
}

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login", dirty: true });
  const agent = d.addAgent({ worktreeId: wt.id, kind: "claude-code", prompt: "fix it" });
  return { d, p, wt, agent };
}

describe("Store", () => {
  it("lists everything when a client arrives", async () => {
    const { d, p, wt, agent } = seeded();
    const store = new Store();
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().loaded);
    const s = store.getState();
    expect(s.info?.hostname).toBe("devbox");
    expect([...s.projects.keys()]).toEqual([p.id]);
    expect(s.worktrees.get(wt.id)?.dirty).toBe(true);
    expect(s.worktrees.size).toBe(2); // main checkout + fix-login
    expect(s.agents.get(agent.id)?.prompt).toBe("fix it");
    expect(s.sessions.get(agent.sessionId)?.agentId).toBe(agent.id);
    expect(s.agentKinds?.map((k) => k.id)).toEqual(["claude-code"]);
    expect(s.errors).toEqual({});
  });

  it("applies events from other clients", async () => {
    const { d, agent } = seeded();
    const store = new Store();
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().loaded);

    // Another client adds a project; the daemon announces it.
    const other = new AvenClient(d.connect());
    const added = await other.addProject({ path: "/src/other" });
    await until(store, () => store.getState().projects.has(added.id));

    d.setAgentStatus(agent.id, AgentStatus.NEEDS_INPUT, "Allow Bash(git push)?");
    await until(store, () => store.getState().agents.get(agent.id)?.status === AgentStatus.NEEDS_INPUT);
    expect(store.getState().agents.get(agent.id)?.statusDetail).toBe("Allow Bash(git push)?");

    await other.removeProject(added.id);
    await until(store, () => !store.getState().projects.has(added.id));
  });

  it("re-lists and re-watches when the events stream fails", async () => {
    const { d, p } = seeded();
    const store = new Store({ resyncDelayMs: 0 });
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().loaded);
    expect(d.callsOf("watchEvents")).toHaveLength(1);

    // A change whose event the store never sees, then the stream drops it.
    let missed = "";
    d.silently(() => (missed = d.addWorktree({ projectId: p.id, path: "/w/missed", branch: "missed" }).id));
    expect(store.getState().worktrees.has(missed)).toBe(false);
    d.failEvents();

    await until(store, () => store.getState().worktrees.has(missed));
    expect(d.callsOf("watchEvents")).toHaveLength(2);
    expect(d.callsOf("listWorktrees")).toHaveLength(2);
    expect(store.getState().errors.events).toBeUndefined();

    // And the new stream is live.
    const late = d.addWorktree({ projectId: p.id, path: "/w/late", branch: "late" });
    await until(store, () => store.getState().worktrees.has(late.id));
  });

  it("re-lists on reconnect with a fresh client", async () => {
    const { d, p } = seeded();
    const conn = fakeConnection(d);
    const store = new Store();
    store.setClient(conn.connect());
    await until(store, () => store.getState().loaded);

    conn.disconnect();
    store.setClient(null);
    let added = "";
    d.silently(() => (added = d.addWorktree({ projectId: p.id, path: "/w/offline", branch: "offline" }).id));
    expect(store.getState().projects.size).toBe(1); // stale data stays visible while disconnected

    store.setClient(conn.connect());
    await until(store, () => store.getState().worktrees.has(added));
    expect(d.callsOf("listProjects")).toHaveLength(2);
  });

  it("keeps events that arrive while a list is in flight", async () => {
    const { d, p } = seeded();
    const store = new Store();
    const client = new AvenClient(d.connect());
    store.setClient(client);
    // The daemon answers the lists after this event goes out on the already-open stream.
    const wt = d.addWorktree({ projectId: p.id, path: "/w/racy", branch: "racy" });
    await until(store, () => store.getState().loaded);
    expect(store.getState().worktrees.has(wt.id)).toBe(true);
  });

  it("turns UNIMPLEMENTED into quiet per-section errors", async () => {
    const d = new FakeDaemon({
      unimplemented: ["listProjects", "listWorktrees", "listSessions", "listAgents", "listAgentKinds", "addProject"],
    });
    const store = new Store({ resyncDelayMs: 0 });
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().loaded);
    const s = store.getState();
    expect(s.info?.hostname).toBe("devbox");
    expect(s.errors.projects).toMatch(/not available yet/i);
    expect(s.errors.agentKinds).toMatch(/not available yet/i);
    expect(s.projects.size).toBe(0);
    await expect(store.addProject("/src/x")).rejects.toThrow(/not implemented/);
  });

  it("keeps a failing part's data, retries it with backoff, and is loaded only once every part listed", async () => {
    const { d, p, agent } = seeded();
    const store = new Store({ resyncDelayMs: 0, relistBackoffScale: 0.001 });
    const logged: unknown[][] = [];
    const info = console.info;
    console.info = (...a: unknown[]) => void logged.push(a);
    try {
      store.setClient(new AvenClient(d.connect()));
      await until(store, () => store.getState().loaded);
      expect(store.getState().agents.has(agent.id)).toBe(true);

      // A re-listing (the events stream dropped) whose list_agents fails: the agents stay, other parts apply.
      d.failing.add("listAgents");
      let added = "";
      d.silently(() => (added = d.addWorktree({ projectId: p.id, path: "/w/new", branch: "new" }).id));
      d.failEvents();
      await until(store, () => store.getState().worktrees.has(added));
      expect(store.getState().agents.has(agent.id)).toBe(true);
      expect(store.getState().errors.agents).toMatch(/daemon busy/);

      // Retried (1s, 2s, 5s, 10s scaled down), logged once for the streak.
      const before = d.callsOf("listAgents").length;
      await until(store, () => d.callsOf("listAgents").length >= before + 3);
      expect(d.callsOf("listProjects")).toHaveLength(2); // only the failing part is retried
      expect(logged.filter((a) => String(a[0]).includes("agents"))).toHaveLength(1);

      d.failing.delete("listAgents");
      await until(store, () => store.getState().errors.agents === undefined);
      const settled = d.callsOf("listAgents").length;
      await new Promise((r) => setTimeout(r, 30));
      expect(d.callsOf("listAgents")).toHaveLength(settled); // no retries once it lists
    } finally {
      console.info = info;
      store.dispose();
    }
  });

  it("is not loaded while a part has never listed", async () => {
    const { d, agent } = seeded();
    d.failing.add("listAgents");
    const store = new Store({ relistBackoffScale: 0.001 });
    const info = console.info;
    console.info = () => {};
    try {
      store.setClient(new AvenClient(d.connect()));
      await until(store, () => store.getState().listed.has("projects"));
      const s = store.getState();
      expect(s.loaded).toBe(false);
      expect(s.listed.has("agents")).toBe(false);
      expect(s.projects.size).toBe(1);
      d.failing.delete("listAgents");
      await until(store, () => store.getState().loaded);
      expect(store.getState().agents.has(agent.id)).toBe(true);
    } finally {
      console.info = info;
      store.dispose();
    }
  });

  it("does not retry an unimplemented events stream", async () => {
    const d = new FakeDaemon({ unimplemented: ["watchEvents"] });
    const store = new Store({ resyncDelayMs: 0 });
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().errors.events !== undefined && store.getState().loaded);
    await new Promise((r) => setTimeout(r, 20));
    expect(d.callsOf("watchEvents")).toHaveLength(1);
    expect(store.getState().errors.events).toMatch(/not available yet/i);
  });

  it("applies action results without waiting for events", async () => {
    const d = new FakeDaemon({ unimplemented: ["watchEvents"] });
    const store = new Store();
    store.setClient(new AvenClient(d.connect()));
    await until(store, () => store.getState().loaded);
    const p = await store.addProject("/src/aven");
    expect(store.getState().projects.has(p.id)).toBe(true);
    // The main checkout came from a reload of the project's worktrees.
    expect([...store.getState().worktrees.values()].some((w) => w.projectId === p.id && w.isMain)).toBe(true);
    const w = await store.createWorktree(p.id, "feat", "");
    expect(store.getState().worktrees.get(w.id)?.branch).toBe("feat");
    await store.removeWorktree(w.id, false, false);
    expect(store.getState().worktrees.has(w.id)).toBe(false);
  });
});

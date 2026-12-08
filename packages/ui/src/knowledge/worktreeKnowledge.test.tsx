import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { GraphNoteSchema, VaultSchema, type GraphNote, type Vault } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { CandidateStore, candidates } from "./candidates.js";
import { WorktreeKnowledge } from "./WorktreeKnowledge.js";

HTMLCanvasElement.prototype.getContext = (() => null) as never;

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const vault = create(VaultSchema, { id: "v1", name: "brain", path: "/v/brain", defaultForProjectIds: ["prj_aven"] });
const note = (path: string, extra: { project?: string; links?: string[] } = {}) => create(GraphNoteSchema, { path, title: path.replace(/\.md$/, ""), ...extra });
// aven: a ↔ b, b → c (dotfiles); d is dotfiles only.
const notes = [
  note("a.md", { project: "aven", links: ["b.md"] }),
  note("b.md", { project: "aven", links: ["c.md"] }),
  note("c.md", { project: "dotfiles" }),
  note("d.md", { project: "dotfiles" }),
];
const client = (vaults: Vault[] = [vault], graph: GraphNote[] = notes) => ({
  listVaults: vi.fn(async () => vaults),
  getVaultGraph: vi.fn(async () => graph),
});

function panel(store: CandidateStore, c = client(), extra: { projectName?: string } = {}) {
  const open = vi.fn();
  render(
    <WorktreeKnowledge
      client={c as never}
      machine=""
      worktreeId="wt_1"
      label="fix-login"
      projectName={"projectName" in extra ? extra.projectName : "aven"}
      projectId="prj_aven"
      onOpen={open}
      store={store}
    />,
  );
  return open;
}

describe("worktree Knowledge tab", () => {
  it("lists this worktree's drafts above the project's local graph, and opens Knowledge", async () => {
    const store = new CandidateStore(memoryStorage());
    const here = { label: "pasted chat", machine: "", worktreeId: "wt_1" };
    const [a, b] = store.add("v1", [
      { path: "x.md", markdown: "---\ntitle: Retry budget\nkind: decision\nreason: Caps retries at 10%.\n---\n", append: false },
      { path: "y.md", markdown: "# Rejected one", append: false },
    ], here);
    store.reject("v1", b!.id);
    store.add("v1", [{ path: "z.md", markdown: "# Other worktree", append: false }], { ...here, worktreeId: "wt_2" });
    store.add("v1", [{ path: "w.md", markdown: "# Other machine", append: false }], { ...here, machine: "m_build" });
    const open = panel(store);

    const waiting = screen.getByRole("region", { name: "Waiting for review" });
    expect(within(waiting).getAllByRole("button").map((x) => x.textContent)).toEqual(["decisionRetry budgetCaps retries at 10%."]);
    expect(waiting.textContent).toContain("1");

    // Centred on the project: aven's notes and their neighbours, one step out.
    const graph = await screen.findByRole("img", { name: /^Local graph: 2 notes, 1 link, 1 source/ });
    expect(graph).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "2 steps" }));
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/^Local graph: 3 notes, 2 links, 1 source\b/);

    fireEvent.click(within(waiting).getByRole("button"));
    fireEvent.click(screen.getByRole("button", { name: "Open Knowledge for fix-login" }));
    expect(open).toHaveBeenCalledTimes(2);
    act(() => store.approve("v1", [a!.id], "abc", false));
    expect(within(waiting).queryAllByRole("button")).toHaveLength(0);
    expect(within(waiting).getByText("Nothing from this worktree is waiting.")).toBeTruthy();
  });

  it("says when no vault is connected", async () => {
    const store = new CandidateStore(memoryStorage());
    panel(store, client([]));
    expect(await screen.findByText("No vault connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Knowledge for fix-login" })).toBeTruthy();
  });

  it("says when the vault has no notes", async () => {
    panel(new CandidateStore(memoryStorage()), client([vault], []));
    expect(await screen.findByText("brain has no notes yet")).toBeTruthy();
  });

  it("says when the vault has none for the project", async () => {
    panel(new CandidateStore(memoryStorage()), client(), { projectName: "web" });
    expect(await screen.findByText("No notes for web yet")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("shows a read error with Retry", async () => {
    const c = client();
    c.getVaultGraph.mockRejectedValueOnce(new Error("vault folder is gone"));
    panel(new CandidateStore(memoryStorage()), c);
    expect((await screen.findByRole("alert")).textContent).toContain("vault folder is gone");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("img", { name: /^Local graph/ })).toBeTruthy();
  });
});

describe("candidate source links", () => {
  afterEach(() => localStorage.clear());

  it("open the agent session while it exists, else the worktree", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const p = d.addProject({ path: "/src/aven" });
    const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
    const agent = d.addAgent({ worktreeId: wt.id, kind: "claude-code", prompt: "Fix the login loop" });
    const v = d.addVault({ name: "brain" });
    candidates.add(v.id, [{ path: "a.md", markdown: "---\ntitle: From the agent\n---\n", append: false }], {
      label: "transcript", machine: "", worktreeId: wt.id, agentId: agent.id,
    });
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
    fireEvent.click(await within(sidebar()).findByRole("button", { name: /Knowledge/ }));
    const card = await within(main()).findByRole("article", { name: "Candidate: From the agent" });
    const link = within(card).getAllByRole("button").find((b) => b.className === "kn-link")!;
    expect(link.textContent).toBe("claude-code session");
    fireEvent.click(link);
    // The worktree opens with the agent's session as the active tab.
    const terminals = await screen.findByRole("tablist", { name: "Terminals" });
    const tab = within(terminals).getByRole("tab", { name: /claude-code/ });
    expect(tab.getAttribute("aria-selected")).toBe("true");

    // The session goes away: the link falls back to the worktree.
    act(() => {
      d.sessions.delete(agent.sessionId);
      d.emit({ case: "sessionRemoved", value: agent.sessionId });
    });
    fireEvent.click(within(sidebar()).getByRole("button", { name: /Knowledge/ }));
    const again = await within(main()).findByRole("article", { name: "Candidate: From the agent" });
    await waitFor(() => expect(within(again).getAllByRole("button").find((b) => b.className === "kn-link")!.textContent).toBe("fix-login"));
    candidates.forgetVault(v.id);
  });
});

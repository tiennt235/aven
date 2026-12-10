import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  DistillDraftSchema,
  DraftNoteSchema,
  GraphNoteSchema,
  KeptSourceSchema,
  LintIssueSchema,
  SaveNotesResultSchema,
  VaultSchema,
  type DraftNote,
  type Vault,
} from "@aven/protocol";
import type { CodeEditorProps } from "../editor/types.js";
import { CandidateStore, candidateMeta, frontmatter } from "./candidates.js";
import { KnowledgePage, type KnowledgePageProps } from "./KnowledgePage.js";

vi.mock("../editor/CodeEditor.js", () => ({
  default: ({ value, onChange }: CodeEditorProps) => (
    <textarea aria-label="Markdown editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

/** localStorage stand-in, shared by stores to show persistence across remounts. */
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

const retry =
  "---\ntitle: Retry budget\ntags: [reliability]\nsource: claude-code\nproject: aven\nkind: decision\nreason: Explains why retries are capped at 10%.\ncreated: 2026-12-08\n---\n# Retry budget\n\nCap retries at **10%**.";
const cookie = "---\ntitle: SameSite cookies\nkind: debugging\nreason: Root cause of the login loop.\nproject: aven\n---\nUse Lax for the callback.";
const plain = "Pair with a budget."; // an append: no frontmatter

const brain = create(VaultSchema, { id: "vlt_brain", name: "brain", remoteUrl: "https://github.com/me/brain.git", path: "/data/brain" });

describe("candidate store", () => {
  it("reads kind, reason, project and title from frontmatter, tolerating notes without it", () => {
    expect(frontmatter(retry)).toMatchObject({ kind: "decision", project: "aven", reason: "Explains why retries are capped at 10%." });
    expect(candidateMeta(retry, "Inbox/Retry budget.md")).toEqual({
      title: "Retry budget",
      kind: "decision",
      reason: "Explains why retries are capped at 10%.",
      project: "aven",
    });
    expect(candidateMeta(plain, "Topics/Exponential backoff.md", "web")).toEqual({ title: "Exponential backoff", kind: "", reason: "", project: "web" });
    expect(candidateMeta('---\ntitle: "Q"\nproject: ""\n---\n', "x.md", "aven").project).toBe("aven");
  });

  it("adds drafts, edits, approves, rejects, restores and clears, persisting per vault", () => {
    const storage = memoryStorage();
    let t = 1000;
    const s = new CandidateStore(storage, () => t);
    const seen = vi.fn();
    s.subscribe(seen);
    const [a, b, c] = s.add(
      "v1",
      [
        { path: "Inbox/Retry budget.md", markdown: retry, append: false },
        { path: "Topics/Exponential backoff.md", markdown: plain, append: true },
        { path: "Inbox/SameSite.md", markdown: cookie, append: false },
      ],
      { label: "terminal selection", machine: "", worktreeId: "wt_1" },
      { project: "web", remarks: "Merged one idea." },
    );
    s.add("v2", [{ path: "x.md", markdown: "# X", append: false }], { label: "pasted chat" });
    expect(s.draftCount()).toBe(4);
    expect(a).toMatchObject({ status: "draft", kind: "decision", project: "aven", createdAt: 1000, remarks: "Merged one idea." });
    expect(b!.project).toBe("web"); // no frontmatter: the distill's project

    s.update("v1", a!.id, { markdown: retry.replace("kind: decision", "kind: pattern"), path: "Topics/Retry budget.md" });
    expect(s.list("v1")[0]).toMatchObject({ kind: "pattern", path: "Topics/Retry budget.md" });

    t = 2000;
    s.approve("v1", [a!.id], "abc123", true);
    s.reject("v1", b!.id);
    expect(s.list("v1").map((x) => x.status)).toEqual(["approved", "rejected", "draft"]);
    expect(s.list("v1")[0]).toMatchObject({ commitSha: "abc123", pushed: true, decidedAt: 2000 });
    expect(s.draftCount()).toBe(2);

    // A new store on the same storage (a reload, a remount) sees the same.
    const again = new CandidateStore(storage);
    expect(again.list("v1").map((x) => [x.id, x.status])).toEqual([
      [a!.id, "approved"],
      [b!.id, "rejected"],
      [c!.id, "draft"],
    ]);
    expect(again.vaultIds().sort()).toEqual(["v1", "v2"]);

    s.restore("v1", b!.id);
    expect(s.list("v1")[1]!.status).toBe("draft");
    expect(s.list("v1")[1]!.decidedAt).toBeUndefined();
    s.reject("v1", b!.id);
    s.clear("v1", "rejected");
    s.clear("v1", "approved");
    expect(s.list("v1").map((x) => x.id)).toEqual([c!.id]);
    s.forgetVault("v2");
    expect(storage.getItem("aven.knowledge.candidates.v2")).toBeNull();
    expect(s.draftCount()).toBe(1);
    expect(seen).toHaveBeenCalled();
  });

  it("survives unreadable storage", () => {
    const storage = memoryStorage();
    storage.setItem("aven.knowledge.candidates.v1", "{not json");
    expect(new CandidateStore(storage).list("v1")).toEqual([]);
    expect(new CandidateStore(undefined).draftCount()).toBe(0);
  });
});

class FakeClient {
  saves: unknown[] = [];
  vaults: Vault[] = [brain];
  draft = create(DistillDraftSchema, {
    remarks: "Merged the backoff detail into the existing note.",
    notes: [
      create(DraftNoteSchema, { path: "Inbox/Retry budget.md", markdown: retry }),
      create(DraftNoteSchema, { path: "Topics/Exponential backoff.md", markdown: plain, appendToExisting: true }),
      create(DraftNoteSchema, { path: "Inbox/SameSite.md", markdown: cookie }),
    ],
  });
  saveError = "";
  async listVaults() {
    return this.vaults;
  }
  async listProjects() {
    return [];
  }
  async listTranscripts() {
    return [];
  }
  async getTranscript(): Promise<never> {
    throw new Error("none");
  }
  async distill() {
    return this.draft;
  }
  sourcePath = "";
  async saveNotes(req: unknown) {
    this.saves.push(req);
    return create(SaveNotesResultSchema, {
      commitSha: `${this.saves.length}123456789abcdef`,
      pushed: true,
      error: this.saveError,
      sourcePath: this.sourcePath,
    });
  }
  async getVaultGraph() {
    return [create(GraphNoteSchema, { path: "a.md", title: "a" })];
  }
  connectVault = vi.fn();
  updateVault = vi.fn();
  removeVault = vi.fn();
  syncVault = vi.fn();
}

function page(store: CandidateStore, extra: Partial<KnowledgePageProps> = {}, client: FakeClient = new FakeClient()) {
  const open = vi.fn();
  const r = render(
    <KnowledgePage
      client={client as never}
      store={store}
      worktree={{ id: "wt_login", path: "/w/aven/fix-login" }}
      projectName="aven"
      sourceLink={(src) => (src.machine === "" && src.worktreeId === "wt_login" ? { label: "fix-login", open: () => open(src.machine, src.worktreeId) } : undefined)}
      {...extra}
    />,
  );
  return { client, open, ...r };
}

describe("KnowledgePage review", () => {
  it("files a distill as drafts, opens Review, and approves a batch with an edited commit message", async () => {
    const store = new CandidateStore(memoryStorage());
    const { client, open } = page(store, { initialSource: { kind: "paste", text: "me: why retry budgets?" } });
    // Opened with a source: Distill first.
    expect(screen.getByRole("tab", { name: "Distill" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));

    // Review: three cards with source, why, project, status.
    await waitFor(() => expect(screen.getByRole("tab", { name: /Review/ }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("tab", { name: /Review/ }).textContent).toContain("3");
    expect(store.draftCount()).toBe(3);
    expect(screen.getByLabelText("Agent remarks").textContent).toContain("Merged the backoff detail");
    const card = screen.getByRole("article", { name: "Candidate: Retry budget" });
    expect(within(card).getByText("decision")).toBeTruthy();
    expect(within(card).getByText("Explains why retries are capped at 10%.")).toBeTruthy();
    expect(within(card).getByText("aven")).toBeTruthy();
    expect(within(card).getByText("draft")).toBeTruthy();
    expect(within(card).getByText(/pasted chat/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "fix-login" }));
    expect(open).toHaveBeenCalledWith("", "wt_login");
    const backoff = screen.getByRole("article", { name: "Candidate: Exponential backoff" });
    expect(within(backoff).getByText("append")).toBeTruthy();
    expect(within(backoff).getByText("The agent gave no reason.")).toBeTruthy();

    // What Approve saves is on the card before Edit: the note rendered without its frontmatter,
    // and for an append the section it adds and where.
    expect(within(within(card).getByRole("region", { name: "Note: Retry budget" })).getByText(/Cap retries/)).toBeTruthy();
    expect(within(card).queryByText(/reason: Explains/)).toBeNull();
    const added = within(backoff).getByRole("region", { name: "Section to append to Topics/Exponential backoff.md" });
    expect(within(added).getByText("Pair with a budget.")).toBeTruthy();
    // One primary on the screen: the bar's bulk Approve; a card's own Approve is a default button.
    expect(within(card).getByRole("button", { name: "Approve" }).classList.contains("primary")).toBe(false);
    expect(screen.getByRole("button", { name: /^Approve \d+ selected$/ }).classList.contains("primary")).toBe(true);
    // Relative time, the date in the tooltip.
    expect(within(card).getByText(/ago$|^just now$/, { selector: "time" }).getAttribute("title")).toBeTruthy();

    // Edit inline: the editor and preview; kind follows the frontmatter.
    fireEvent.click(within(card).getByRole("button", { name: "Edit" }));
    fireEvent.change(await within(card).findByLabelText("Markdown editor"), {
      target: { value: retry.replace("kind: decision", "kind: pattern").replace("Cap retries", "Edited: cap retries") },
    });
    expect(await within(card).findByText(/Edited: cap retries/, { selector: "p" })).toBeTruthy();
    expect(within(card).getByText("pattern")).toBeTruthy();
    fireEvent.change(within(card).getByLabelText("Path"), { target: { value: "Topics/Retry budget.md" } });

    // Batch: untick one, edit the message, approve.
    fireEvent.click(screen.getByLabelText("Select SameSite cookies"));
    const msg = screen.getByLabelText("Commit message") as HTMLInputElement;
    expect(msg.value).toBe("distill: Retry budget (+1 more)");
    fireEvent.change(msg, { target: { value: "notes: retry budgets" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve 2 selected" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/Saved 2 notes in 1123456789ab/);
    expect(client.saves[0]).toEqual({
      vaultId: "vlt_brain",
      commitMessage: "notes: retry budgets",
      push: true,
      notes: [
        { path: "Topics/Retry budget.md", markdown: expect.stringContaining("Edited: cap retries"), appendToExisting: false },
        { path: "Topics/Exponential backoff.md", markdown: plain, appendToExisting: true },
      ],
    });
    expect(store.draftCount()).toBe(1);
    expect(within(screen.getByRole("region", { name: "Approved (2)" })).getByText("Retry budget")).toBeTruthy();
  });

  it("saves the distill's source with its notes, unless the per-distill toggle is off", async () => {
    const store = new CandidateStore(memoryStorage());
    const client = new FakeClient();
    client.vaults = [create(VaultSchema, { ...brain, keepSources: true })];
    const source = create(KeptSourceSchema, {
      path: "Sources/2026-12-10 Why retry budgets.md",
      title: "Why retry budgets",
      kind: "import",
      created: "2026-12-10",
      body: "me: why retry budgets?\n",
    });
    client.draft = create(DistillDraftSchema, { ...client.draft, source });
    client.sourcePath = source.path;
    page(store, { initialSource: { kind: "paste", text: "me: why retry budgets?" } }, client);
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));

    // The vault keeps sources: the toggle starts on and names the file.
    const toggle = (await screen.findByLabelText("Keep the source")) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByText("Sources/2026-12-10 Why retry budgets.md")).toBeTruthy();
    expect(screen.getByText(/23 B/)).toBeTruthy();

    // One card alone: the source goes with it.
    fireEvent.click(within(screen.getByRole("article", { name: "Candidate: Retry budget" })).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(client.saves).toHaveLength(1));
    expect(client.saves[0]).toMatchObject({
      commitMessage: "distill: Retry budget",
      keepSource: true,
      source: { path: "Sources/2026-12-10 Why retry budgets.md", body: "me: why retry budgets?\n" },
    });

    // Turned off for this distill: the rest saves without it.
    fireEvent.click(screen.getByLabelText("Keep the source"));
    expect(screen.getByText(/Not saved: the notes keep no copy/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve 2 selected" }));
    await waitFor(() => expect(client.saves).toHaveLength(2));
    expect(client.saves[1]).toMatchObject({ keepSource: false, source: { path: "Sources/2026-12-10 Why retry budgets.md" } });

    // The source stays with the distill's candidates and goes with the last of them.
    const id = store.list("vlt_brain")[0]!.distillId;
    expect(store.keptSource("vlt_brain", id)?.keep).toBe(false);
    store.clear("vlt_brain", "approved");
    expect(store.keptSource("vlt_brain", id)).toBeUndefined();
  });

  it("starts the source toggle off for a vault that keeps no sources, and shows none for old drafts", async () => {
    const store = new CandidateStore(memoryStorage());
    store.add("vlt_brain", [{ path: "Inbox/Old.md", markdown: "# Old", append: false }], { label: "pasted chat" });
    const client = new FakeClient();
    client.draft = create(DistillDraftSchema, {
      ...client.draft,
      source: create(KeptSourceSchema, { path: "Sources/x.md", body: "x", truncated: true }),
    });
    page(store, {}, client);
    await screen.findByRole("article", { name: "Candidate: Old" });
    expect(screen.queryByLabelText("Keep the source")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Distill" }));
    fireEvent.click(screen.getByRole("radio", { name: "Paste" }));
    fireEvent.change(screen.getByLabelText(/Pasted/), { target: { value: "me: hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    // Only the new distill has a source.
    const toggle = (await screen.findByLabelText("Keep the source")) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(screen.getByText(/cut at 200 KB/)).toBeTruthy();
  });

  it("records the terminal session a selection was distilled from", async () => {
    const store = new CandidateStore(memoryStorage());
    page(store, { initialSource: { kind: "terminal", text: "$ go test ./...", label: "terminal selection" }, sourceSessionId: "ses_9", machine: "m_build" });
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    await waitFor(() => expect(store.draftCount()).toBe(3));
    expect(store.list("vlt_brain")[0]!.source).toEqual({
      label: "terminal selection",
      machine: "m_build",
      worktreeId: "wt_login",
      worktreePath: "/w/aven/fix-login",
      sessionId: "ses_9",
    });
  });

  it("approves one card alone, rejects another, which stays until Clear rejected", async () => {
    const store = new CandidateStore(memoryStorage());
    store.add("vlt_brain", [
      { path: "Inbox/Retry budget.md", markdown: retry, append: false },
      { path: "Inbox/SameSite.md", markdown: cookie, append: false },
    ], { label: "terminal selection" });
    const { client } = page(store);
    // Drafts wait: Review is the default.
    expect(screen.getByRole("tab", { name: /Review/ }).getAttribute("aria-selected")).toBe("true");
    const cookieCard = await screen.findByRole("article", { name: "Candidate: SameSite cookies" });
    fireEvent.click(within(cookieCard).getByRole("button", { name: "Reject" }));
    const rejected = screen.getByRole("region", { name: "Rejected (1)" });
    expect(within(rejected).getByText("SameSite cookies")).toBeTruthy();
    expect(store.draftCount()).toBe(1);

    fireEvent.click(within(screen.getByRole("article", { name: "Candidate: Retry budget" })).getByRole("button", { name: "Approve" }));
    await screen.findByRole("region", { name: "Approved (1)" });
    expect(client.saves[0]).toMatchObject({ commitMessage: "distill: Retry budget", notes: [{ path: "Inbox/Retry budget.md" }] });
    expect(screen.getByText("No drafts waiting in brain.")).toBeTruthy();

    // Restore, reject again, clear.
    fireEvent.click(screen.getByRole("button", { name: "Restore SameSite cookies" }));
    expect(screen.getByRole("article", { name: "Candidate: SameSite cookies" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("article", { name: "Candidate: SameSite cookies" })).getByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear rejected" }));
    expect(screen.queryByRole("region", { name: /Rejected/ })).toBeNull();
    expect(store.list("vlt_brain").map((c) => c.status)).toEqual(["approved"]);
  });

  it("shows Obsidian lint warnings on a draft and applies the safe fixes", async () => {
    const store = new CandidateStore(memoryStorage());
    store.add("vlt_brain", [
      { path: "Inbox/Retry budget.md", markdown: retry, append: false },
      { path: "Inbox/SameSite.md", markdown: cookie + " See [[Login loop]].", append: false },
    ], { label: "pasted chat" });
    const client = new FakeClient() as FakeClient & { lintNotes: (v: string, n: { path: string; markdown: string }[]) => Promise<DraftNote[]> };
    const calls: { path: string; markdown: string }[][] = [];
    client.lintNotes = async (_v, notes) => {
      calls.push(notes);
      return notes.map((n) =>
        n.markdown.includes("[[Login loop]]")
          ? create(DraftNoteSchema, {
              path: n.path,
              markdown: n.markdown,
              fixedMarkdown: n.markdown.replace("[[Login loop]]", "Login loop"),
              lint: [
                create(LintIssueSchema, { code: "property", line: 1, message: "Missing frontmatter keys: tags, source, created." }),
                create(LintIssueSchema, { code: "link", line: 6, fixable: true, message: "[[Login loop]] matches no note in the vault or this draft; the fix makes it plain text." }),
              ],
            })
          : create(DraftNoteSchema, { path: n.path, markdown: n.markdown }),
      );
    };
    page(store, {}, client);
    const card = await screen.findByRole("article", { name: "Candidate: SameSite cookies" });
    const warnings = await within(card).findByRole("region", { name: "Obsidian checks for SameSite cookies" });
    expect(warnings.textContent).toContain("2 checks");
    expect(within(warnings).getByText("Property")).toBeTruthy();
    expect(within(warnings).getByText("Link")).toBeTruthy();
    expect(warnings.textContent).toContain("1 fixable");
    expect(within(warnings).getByText("L6")).toBeTruthy();
    expect(within(warnings).getByText(/matches no note/)).toBeTruthy();
    // A clean draft shows nothing.
    expect(within(screen.getByRole("article", { name: "Candidate: Retry budget" })).queryByRole("region", { name: /Obsidian checks/ })).toBeNull();

    fireEvent.click(within(warnings).getByRole("button", { name: "Apply fix" }));
    expect(store.list("vlt_brain").find((c) => c.title === "SameSite cookies")!.markdown).toContain("See Login loop.");
    // The edit is linted again: the link warning is gone.
    await waitFor(() => expect(within(card).queryByText(/matches no note/)).toBeNull());
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]!.map((n) => n.path)).toEqual(["Inbox/Retry budget.md", "Inbox/SameSite.md"]);
  });

  it("keeps drafts and edits across remounts (navigation)", async () => {
    const storage = memoryStorage();
    const first = new CandidateStore(storage);
    first.add("vlt_brain", [{ path: "Inbox/Retry budget.md", markdown: retry, append: false }], { label: "pasted chat" });
    const r1 = page(first);
    const path = await screen.findByLabelText("Path");
    fireEvent.change(path, { target: { value: "Topics/Kept.md" } });
    r1.unmount();

    // Another store on the same storage, as after a reload.
    page(new CandidateStore(storage));
    expect(((await screen.findByLabelText("Path")) as HTMLInputElement).value).toBe("Topics/Kept.md");
    expect(screen.getByRole("tab", { name: /Review/ }).textContent).toContain("1");
  });

  it("says what to do when nothing waits, and keeps a running distill when switching tabs", async () => {
    const store = new CandidateStore(memoryStorage());
    const { client } = page(store);
    let release = () => {};
    client.distill = () => new Promise((res) => (release = () => res(client.draft)));
    expect(screen.getByRole("tab", { name: "Distill" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: /Review/ }));
    expect(await screen.findByText("Nothing to review")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New distill" }));
    fireEvent.click(screen.getByRole("radio", { name: "Paste" }));
    fireEvent.change(screen.getByLabelText("Pasted chat"), { target: { value: "x" } });
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    await screen.findByText("Distilling…");
    fireEvent.click(screen.getByRole("tab", { name: "Graph" }));
    act(() => release());
    // Finished while on Graph: filed, and Review opens.
    await waitFor(() => expect(store.draftCount()).toBe(3));
    expect(screen.getByRole("tab", { name: /Review/ }).getAttribute("aria-selected")).toBe("true");
  });
});

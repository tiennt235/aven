import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  AvenError,
  DistillDraftSchema,
  DraftNoteSchema,
  ErrorCode,
  ProjectSchema,
  SaveNotesResultSchema,
  TranscriptMessageSchema,
  TranscriptSchema,
  TranscriptSummarySchema,
  VaultSchema,
  type DistillDraft,
  type Vault,
} from "@aven/protocol";
import type { CodeEditorProps } from "../editor/types.js";
import { KnowledgePanel } from "./KnowledgePanel.js";
import { MarkdownPreview } from "./MarkdownPreview.js";
import { VaultSettings } from "./VaultSettings.js";
import {
  commitMessage,
  noteTitle,
  terminalSource,
  toggleSelection,
  transcriptText,
  type KnowledgeClient,
  type TranscriptsClient,
} from "./model.js";

// Monaco does not run in jsdom: a textarea stands in for the lazy editor.
vi.mock("../editor/CodeEditor.js", () => ({
  default: ({ value, onChange }: CodeEditorProps) => (
    <textarea aria-label="Markdown editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

type Args<K extends keyof KnowledgeClient> = Parameters<KnowledgeClient[K]>;

/** A daemon's knowledge calls, in memory. distill waits for release(). */
class FakeKnowledge implements KnowledgeClient {
  vaults: Vault[] = [
    create(VaultSchema, {
      id: "vlt_brain",
      name: "brain",
      remoteUrl: "https://github.com/me/brain.git",
      path: "/data/vaults/brain",
      inboxFolder: "Inbox",
      noteCount: 12,
      managed: true,
    }),
    create(VaultSchema, {
      id: "vlt_work",
      name: "work",
      path: "/home/me/Work notes",
      noteCount: 3,
      defaultForProjectIds: ["prj_aven"],
      error: "git pull: CONFLICT (content): Merge conflict in A.md",
    }),
  ];
  connected: Args<"connectVault">[0][] = [];
  updated: Args<"updateVault">[0][] = [];
  removed: [string, boolean][] = [];
  transcriptQueries: string[] = [];
  distills: Args<"distill">[0][] = [];
  saves: Args<"saveNotes">[0][] = [];
  draft: DistillDraft = create(DistillDraftSchema, {
    remarks: "Merged the backoff detail into the existing note.",
    notes: [
      create(DraftNoteSchema, {
        path: "Inbox/Retry budget.md",
        markdown: "---\ntitle: Retry budget\ntags: [reliability]\n---\n# Retry budget\n\nCap retries at **10%**.",
      }),
      create(DraftNoteSchema, { path: "Topics/Exponential backoff.md", markdown: "Pair with a budget.", appendToExisting: true }),
      create(DraftNoteSchema, { path: "Inbox/Chatter.md", markdown: "# Chatter\n" }),
    ],
  });
  private pending: (() => void)[] = [];

  release() {
    for (const p of this.pending.splice(0)) p();
  }

  async listVaults() {
    return [...this.vaults];
  }
  async connectVault(req: Args<"connectVault">[0]) {
    this.connected.push(req);
    const src = req.source!;
    if (src.case === "remoteUrl" && src.value.includes("private")) {
      throw new AvenError(ErrorCode.INTERNAL, "git clone: Repository not found.");
    }
    const name = req.name || String(src.value).split("/").pop()!.replace(/\.git$/, "");
    const v = create(VaultSchema, { id: `vlt_${name}`, name, remoteUrl: src.case === "localPath" ? "" : String(src.value), path: `/data/vaults/${name}` });
    this.vaults.push(v);
    return v;
  }
  async updateVault(req: Args<"updateVault">[0]) {
    this.updated.push(req);
    const v = this.vaults.find((x) => x.id === req.vaultId)!;
    Object.assign(v, { name: req.name || v.name, inboxFolder: req.inboxFolder, defaultForProjectIds: req.defaultForProjectIds });
    return create(VaultSchema, v);
  }
  async removeVault(id: string, deleteClone = false) {
    this.removed.push([id, deleteClone]);
    if (deleteClone && id === "vlt_work") throw new AvenError(ErrorCode.INVALID_ARGUMENT, "/home/me/Work notes was not cloned by Aven");
    this.vaults = this.vaults.filter((v) => v.id !== id);
  }
  async syncVault(id: string) {
    const v = this.vaults.find((x) => x.id === id)!;
    return create(VaultSchema, { ...v, lastSyncedAtUnixMs: 1796634000000n, error: "", noteCount: v.noteCount + 1 });
  }
  async listProjects() {
    return [create(ProjectSchema, { id: "prj_aven", name: "aven" }), create(ProjectSchema, { id: "prj_web", name: "web" })];
  }
  async listTranscripts(cwd = "") {
    this.transcriptQueries.push(cwd);
    const all = [
      create(TranscriptSummarySchema, { path: "/h/.claude/projects/a/s1.jsonl", kind: "claude-code", title: "Why do retries need a budget?", cwd: "/w/aven/feat", messageCount: 5, updatedAtUnixMs: 2n }),
      create(TranscriptSummarySchema, { path: "/h/.codex/sessions/r.jsonl", kind: "codex", title: "List the files", cwd: "/w/other", messageCount: 3, updatedAtUnixMs: 1n }),
    ];
    return all.filter((t) => !cwd || t.cwd.startsWith(cwd));
  }
  async getTranscript(path: string) {
    const texts: [string, string][] = [
      ["user", "Why do retries need a budget?"],
      ["assistant", "Unbounded retries amplify outages."],
      ["tool", "tool: Bash(git status)"],
      ["assistant", "A budget caps them at 10%."],
      ["user", "Thanks"],
    ];
    return create(TranscriptSchema, {
      summary: (await this.listTranscripts()).find((t) => t.path === path),
      messages: texts.map(([role, text], index) => create(TranscriptMessageSchema, { index, role, text })),
    });
  }
  aborted = 0;
  async distill(req: Args<"distill">[0], opts: Args<"distill">[1] = {}) {
    this.distills.push(req);
    await new Promise<void>((resolve, reject) => {
      this.pending.push(resolve);
      opts.signal?.addEventListener("abort", () => {
        this.aborted++;
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    });
    if (req.instructions === "fail") throw new AvenError(ErrorCode.INTERNAL, "claude -p failed: Not logged in");
    return this.draft;
  }
  async saveNotes(req: Args<"saveNotes">[0]) {
    this.saves.push(req);
    return create(SaveNotesResultSchema, { commitSha: "0123456789abcdef0123456789abcdef01234567", pushed: !!req.push });
  }
}

const vaultRow = (name: string) => screen.getByRole("listitem", { name: `Vault ${name}` });

describe("knowledge helpers", () => {
  it("reads note titles and builds commit messages", () => {
    expect(noteTitle("---\ntitle: \"Retry: budget\"\n---\n# Other")).toBe("Retry: budget");
    expect(noteTitle("intro\n# Heading #\n")).toBe("Heading");
    expect(noteTitle("plain")).toBe("");
    expect(commitMessage([{ path: "Inbox/A b.md", markdown: "x" }, { path: "B.md", markdown: "# B" }])).toBe("distill: A b (+1 more)");
    expect(transcriptText([{ role: "user", text: "a" }, { role: "assistant", text: "b" }])).toBe("[user] a\n\n[assistant] b");
    expect(terminalSource("ls")).toEqual({ kind: "terminal", text: "ls", label: "terminal selection" });
  });

  it("toggles single messages and shift-selects ranges", () => {
    let s = toggleSelection(new Set(), 1, null, false);
    s = toggleSelection(s, 4, 1, true);
    expect([...s].sort()).toEqual([1, 2, 3, 4]);
    s = toggleSelection(s, 2, 4, false);
    expect([...s].sort()).toEqual([1, 3, 4]);
    s = toggleSelection(s, 0, 2, true);
    expect([...s].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("renders note previews without scripts", async () => {
    const { container } = render(<MarkdownPreview markdown={"---\ntitle: T\n---\n# Hi\n\n<img src=x onerror=alert(1)><script>alert(2)</script>"} />);
    await waitFor(() => expect(container.querySelector("h1")?.textContent).toBe("Hi"));
    expect(container.innerHTML).not.toMatch(/onerror|<script/);
    expect(container.querySelector("code")?.textContent).toContain("title: T");
  });
});

describe("VaultSettings", () => {
  it("lists vaults with their errors and connects each kind of vault", async () => {
    const fake = new FakeKnowledge();
    render(<VaultSettings client={fake} pickDirectory={async () => "/home/me/Picked"} />);
    expect(await within(await screen.findByRole("listitem", { name: "Vault brain" })).findByText("12 notes")).toBeTruthy();
    expect(within(vaultRow("work")).getByRole("alert").textContent).toContain("Merge conflict");
    expect(within(vaultRow("work")).getByText("local only")).toBeTruthy();

    // Import a repo: the daemon's error shows in the dialog.
    fireEvent.click(screen.getByRole("button", { name: "Connect vault" }));
    const form = screen.getByRole("form", { name: "Connect vault" });
    fireEvent.change(within(form).getByLabelText("Repository URL"), { target: { value: "https://github.com/me/private.git" } });
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("git clone: Repository not found.");

    // Use a local folder picked natively.
    fireEvent.click(within(form).getByLabelText("Use a local folder"));
    fireEvent.click(within(form).getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect((within(form).getByLabelText("Folder") as HTMLInputElement).value).toBe("/home/me/Picked"));
    fireEvent.change(within(form).getByLabelText("Inbox folder"), { target: { value: "00 Inbox" } });
    fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await screen.findByRole("listitem", { name: "Vault Picked" });
    expect(fake.connected[1]).toMatchObject({ source: { case: "localPath", value: "/home/me/Picked" }, inboxFolder: "00 Inbox" });

    // Create a private GitHub repo.
    fireEvent.click(screen.getByRole("button", { name: "Connect vault" }));
    const form2 = screen.getByRole("form", { name: "Connect vault" });
    fireEvent.click(within(form2).getByLabelText("Create on GitHub"));
    fireEvent.change(within(form2).getByLabelText("New repository"), { target: { value: "me/second-brain" } });
    fireEvent.change(within(form2).getByLabelText("Name"), { target: { value: "second" } });
    fireEvent.click(within(form2).getByRole("button", { name: "Connect" }));
    await screen.findByRole("listitem", { name: "Vault second" });
    expect(fake.connected[2]).toMatchObject({ name: "second", source: { case: "createGithubRepo", value: "me/second-brain" } });
  });

  it("edits inbox and default projects, syncs and removes", async () => {
    const fake = new FakeKnowledge();
    render(<VaultSettings client={fake} />);
    const brain = await screen.findByRole("listitem", { name: "Vault brain" });

    fireEvent.click(within(brain).getByRole("button", { name: "Edit" }));
    const edit = within(brain).getByRole("form", { name: "Edit vault brain" });
    fireEvent.change(within(edit).getByLabelText("Inbox folder"), { target: { value: "Notes/Inbox" } });
    fireEvent.click(await within(edit).findByLabelText("web"));
    fireEvent.click(within(edit).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(brain).queryByRole("form")).toBeNull());
    expect(fake.updated[0]).toEqual({ vaultId: "vlt_brain", name: "brain", inboxFolder: "Notes/Inbox", defaultForProjectIds: ["prj_web"] });
    expect(within(brain).getByText("Notes/Inbox/")).toBeTruthy();

    fireEvent.click(within(brain).getByRole("button", { name: "Sync" }));
    expect(await within(brain).findByText("13 notes")).toBeTruthy();
    expect(within(brain).getByText(/^Synced /)).toBeTruthy();
    // A local-only vault has nothing to sync with.
    expect((within(vaultRow("work")).getByRole("button", { name: "Sync" }) as HTMLButtonElement).disabled).toBe(true);

    // delete-clone is offered only for Aven's own clones.
    fireEvent.click(within(vaultRow("work")).getByRole("button", { name: "Remove" }));
    expect(within(vaultRow("work")).queryByLabelText(/delete the clone/)).toBeNull();
    fireEvent.click(within(brain).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(brain).getByLabelText(/Also delete the clone/));
    expect(within(brain).getByText(/Its clone is deleted/)).toBeTruthy();
    fireEvent.click(within(brain).getByRole("button", { name: "Remove vault" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Vault brain" })).toBeNull());
    expect(fake.removed).toEqual([["vlt_brain", true]]);
  });

  it("never offers to delete a folder Aven did not make, even with a remote", async () => {
    const fake = new FakeKnowledge();
    fake.vaults[1]!.remoteUrl = "git@github.com:me/work.git"; // a local folder with an origin
    render(<VaultSettings client={fake} />);
    const work = await screen.findByRole("listitem", { name: "Vault work" });
    expect(within(work).getByText("your folder")).toBeTruthy();
    fireEvent.click(within(work).getByRole("button", { name: "Remove" }));
    expect(within(work).queryByLabelText(/delete the clone/)).toBeNull();
    expect(within(work).getByText(/Its folder stays on disk/)).toBeTruthy();
    fireEvent.click(within(work).getByRole("button", { name: "Remove vault" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Vault work" })).toBeNull());
    expect(fake.removed).toEqual([["vlt_work", false]]);
  });
});

describe("KnowledgePanel", () => {
  it("distills selected transcript messages, reviews and saves the accepted notes", async () => {
    const fake = new FakeKnowledge();
    render(<KnowledgePanel client={fake} cwd="/w/aven" />);

    // Transcripts are filtered to the worktree; "All folders" lifts it.
    const list = await screen.findByRole("list", { name: "Transcripts" });
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByLabelText(/All folders/));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Transcripts" })).getAllByRole("button")).toHaveLength(2));
    expect(fake.transcriptQueries).toEqual(["/w/aven", ""]);

    fireEvent.click(screen.getByRole("button", { name: /Why do retries need a budget\?/ }));
    const msgs = await screen.findByRole("list", { name: "Messages" });
    fireEvent.click(within(msgs).getByText("Unbounded retries amplify outages."));
    fireEvent.click(within(msgs).getByText("A budget caps them at 10%."), { shiftKey: true });
    expect(screen.getByText("3 of 5 selected")).toBeTruthy();
    expect(screen.getByText("3 transcript messages")).toBeTruthy();

    // The default vault is the first one without a project.
    expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain");
    fireEvent.change(screen.getByLabelText("Instructions (optional)"), { target: { value: "focus on the decision" } });
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    expect(await screen.findByText("Distilling…")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("can take a minute");
    expect(fake.distills[0]).toMatchObject({
      vaultId: "vlt_brain",
      instructions: "focus on the decision",
      sources: [{ kind: { case: "transcript", value: { path: "/h/.claude/projects/a/s1.jsonl", messageIndexes: [1, 2, 3] } } }],
    });
    act(() => fake.release());

    // Review: remarks, badges, editable paths, accept/skip.
    const review = await screen.findByRole("form", { name: "Review notes" });
    expect(within(review).getByLabelText("Remarks").textContent).toContain("Merged the backoff detail");
    const [n1, n2, n3] = within(review).getAllByRole("article");
    expect(within(n1!).getByText("create")).toBeTruthy();
    expect(within(n2!).getByText("append")).toBeTruthy();
    expect(await within(n1!).findByRole("heading", { name: "Retry budget" })).toBeTruthy(); // preview
    const commit = within(review).getByLabelText("Commit message") as HTMLInputElement;
    expect(commit.value).toBe("distill: Retry budget (+2 more)");

    fireEvent.click(within(n3!).getByLabelText("Accept"));
    expect(commit.value).toBe("distill: Retry budget (+1 more)");
    fireEvent.change(within(n1!).getByLabelText("Path"), { target: { value: "Topics/Retry budget.md" } });
    fireEvent.change(within(n1!).getByLabelText("Markdown editor"), { target: { value: "# Retry budget\n\nEdited." } });
    expect(await within(n1!).findByText("Edited.")).toBeTruthy();
    expect((within(review).getByLabelText(/Push to/) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(within(review).getByRole("button", { name: "Save 2 notes" }));
    const saved = await screen.findByRole("status", { name: "Notes saved" });
    expect(saved.textContent).toContain("0123456789ab");
    expect(within(saved).getByText("pushed")).toBeTruthy();
    expect(fake.saves[0]).toEqual({
      vaultId: "vlt_brain",
      commitMessage: "distill: Retry budget (+1 more)",
      push: true,
      notes: [
        { path: "Topics/Retry budget.md", markdown: "# Retry budget\n\nEdited.", appendToExisting: false },
        { path: "Topics/Exponential backoff.md", markdown: "Pair with a budget.", appendToExisting: true },
      ],
    });
  });

  it("reads a remote worktree's transcripts on its machine and distills them on the host as text", async () => {
    const host = new FakeKnowledge();
    host.listTranscripts = async () => {
      throw new Error("host transcripts must not be listed");
    };
    host.getTranscript = async () => {
      throw new Error("the host cannot read a remote transcript");
    };
    const queries: string[] = [];
    const summary = create(TranscriptSummarySchema, {
      path: "/home/dev/.claude/projects/p/r1.jsonl",
      kind: "claude-code",
      title: "Fix the flaky test",
      cwd: "/home/dev/aven/feat",
      messageCount: 3,
      updatedAtUnixMs: 5n,
    });
    const remote: TranscriptsClient = {
      async listTranscripts(cwd = "") {
        queries.push(cwd);
        return [summary].filter((t) => t.cwd.startsWith(cwd));
      },
      async getTranscript(path: string) {
        expect(path).toBe(summary.path);
        return create(TranscriptSchema, {
          summary,
          messages: [
            create(TranscriptMessageSchema, { index: 0, role: "user", text: "Why is TestSSH flaky?" }),
            create(TranscriptMessageSchema, { index: 1, role: "tool", text: "tool: Bash(go test ./...)" }),
            create(TranscriptMessageSchema, { index: 2, role: "assistant", text: "It races the sshd startup." }),
          ],
        });
      },
    };
    render(<KnowledgePanel client={host} transcriptsClient={remote} transcriptsMachine="devbox" cwd="/home/dev/aven/feat" />);
    fireEvent.click(await screen.findByRole("button", { name: /Fix the flaky test/ }));
    const msgs = await screen.findByRole("list", { name: "Messages" });
    fireEvent.click(within(msgs).getByText("Why is TestSSH flaky?"));
    fireEvent.click(within(msgs).getByText("It races the sshd startup."));
    expect(queries).toEqual(["/home/dev/aven/feat"]);
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));

    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    await screen.findByText("Distilling…");
    expect(host.distills[0]!.sources).toEqual([
      {
        kind: {
          case: "text",
          value: {
            label: 'transcript "Fix the flaky test" on devbox',
            text: "[user] Why is TestSSH flaky?\n\n[assistant] It races the sshd startup.",
          },
        },
      },
    ]);
    act(() => host.release());
    expect(await screen.findByRole("form", { name: "Review notes" })).toBeTruthy();
  });

  it("opens with a terminal selection and uses the project's default vault", async () => {
    const fake = new FakeKnowledge();
    render(<KnowledgePanel client={fake} projectId="prj_aven" initialSource={terminalSource("$ go test ./...\nok")} />);
    expect((screen.getByRole("tab", { name: "Terminal" }) as HTMLElement).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("Terminal selection") as HTMLTextAreaElement).value).toBe("$ go test ./...\nok");
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_work"));

    // Paste adds a second source.
    fireEvent.click(screen.getByRole("tab", { name: "Paste" }));
    fireEvent.change(screen.getByLabelText("Pasted chat"), { target: { value: "me: hi\nbot: hello" } });
    expect(screen.getByText("terminal text, pasted text")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Instructions (optional)"), { target: { value: "fail" } });
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    await screen.findByText("Distilling…");
    expect(fake.distills[0]).toMatchObject({
      vaultId: "vlt_work",
      projectId: "prj_aven",
      sources: [
        { kind: { case: "text", value: { label: "terminal selection", text: "$ go test ./...\nok" } } },
        { kind: { case: "text", value: { label: "pasted chat", text: "me: hi\nbot: hello" } } },
      ],
    });
    // The CLI's error is shown and the selection kept.
    act(() => fake.release());
    expect((await screen.findByRole("alert")).textContent).toBe("claude -p failed: Not logged in");
    expect(screen.getByText("terminal text, pasted text")).toBeTruthy();
  });

  it("cancels a slow distill", async () => {
    const fake = new FakeKnowledge();
    render(<KnowledgePanel client={fake} initialSource={{ kind: "paste", text: "something" }} />);
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(fake.aborted).toBe(1);
    expect(screen.getByRole("button", { name: "Distill" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("alert")).toBeNull(); // the abort is not shown as an error
    expect(screen.queryByRole("form", { name: "Review notes" })).toBeNull();
  });

  it("cancels the distill when the panel closes", async () => {
    const fake = new FakeKnowledge();
    const { unmount } = render(<KnowledgePanel client={fake} initialSource={terminalSource("x")} />);
    await waitFor(() => expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("vlt_brain"));
    fireEvent.click(screen.getByRole("button", { name: "Distill" }));
    await screen.findByText("Distilling…");
    unmount();
    expect(fake.aborted).toBe(1);
  });

  it("asks for a vault when none is connected", async () => {
    const fake = new FakeKnowledge();
    fake.vaults = [];
    render(<KnowledgePanel client={fake} initialSource={terminalSource("x")} />);
    expect(await screen.findByText(/Connect a vault in Settings/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Distill" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  AgentProfileListSchema,
  AgentProfilePreviewSchema,
  AgentProfileSchema,
  AgentSchema,
  AvenError,
  ErrorCode,
  FileChunkSchema,
  FileEntrySchema,
  ProjectSchema,
  WorktreeSchema,
  type AgentProfile,
  type StartAgentRequest,
} from "@aven/protocol";
import type { CodeEditorProps } from "../editor/types.js";
import { ProfilesPanel, type ProfilesClient } from "./ProfilesPanel.js";
import { StartWithProfile, type StartWithProfileClient } from "./StartWithProfile.js";
import { emptyDraft, emptyMcp, fromDraft, toDraft } from "./draft.js";

// Monaco does not run in jsdom: a textarea stands in for the lazy editor.
vi.mock("../editor/CodeEditor.js", () => ({
  default: ({ value, onChange }: CodeEditorProps) => (
    <textarea aria-label="YAML editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const DIR = "/home/u/.aven/profiles";

/**
 * Profiles kept in memory, plus their files as text: writing a file whose
 * text contains "kind: [" makes it fail to parse, like the daemon would.
 */
class FakeProfiles implements ProfilesClient, StartWithProfileClient {
  profiles = new Map<string, AgentProfile>();
  files = new Map<string, string>();
  saved: AgentProfile[] = [];
  /** The create flag of each save call, in order. */
  creates: boolean[] = [];
  started: Partial<StartAgentRequest>[] = [];
  templates: AgentProfile[] | Error = [
    create(AgentProfileSchema, {
      name: "reviewer",
      kind: "claude-code",
      description: "Reviews the branch without editing",
      permissionMode: "plan",
      systemPrompt: "You are a code reviewer.",
      initialPrompt: "Review the changes on this branch.",
    }),
    create(AgentProfileSchema, { name: "ci-fixer", kind: "claude-code", description: "Fixes a failing CI job", systemPrompt: "You fix failing CI jobs." }),
  ];

  constructor(...names: string[]) {
    for (const n of names) this.put(create(AgentProfileSchema, { name: n, kind: "claude-code", path: `${DIR}/${n}.yaml` }));
  }

  put(p: AgentProfile) {
    this.profiles.set(p.name, p);
    this.files.set(p.path, `name: ${p.name}\nkind: ${p.kind}\n`);
  }

  async listAgentProfiles() {
    const errors = [...this.files]
      .filter(([, text]) => text.includes("kind: ["))
      .map(([path]) => `${path.split("/").pop()}: yaml: did not find expected node content`);
    const bad = new Set(errors.map((e) => e.split(":")[0]!.replace(".yaml", "")));
    const profiles = [...this.profiles.values()].filter((p) => !bad.has(p.name)).sort((a, b) => a.name.localeCompare(b.name));
    return create(AgentProfileListSchema, { profiles, errors });
  }

  async listProfileTemplates() {
    if (this.templates instanceof Error) throw this.templates;
    return this.templates;
  }

  async saveAgentProfile(init: Parameters<ProfilesClient["saveAgentProfile"]>[0], opts: { create?: boolean } = {}) {
    this.creates.push(opts.create ?? false);
    if (opts.create && this.profiles.has(init.name!)) throw new AvenError(ErrorCode.ALREADY_EXISTS, `a profile named ${init.name} already exists`);
    if (init.kind === "emacs") throw new AvenError(ErrorCode.INVALID_ARGUMENT, `unknown kind "emacs"`);
    const p = create(AgentProfileSchema, { ...init, path: `${DIR}/${init.name}.yaml` });
    this.saved.push(p);
    this.put(p);
    return p;
  }

  async deleteAgentProfile(name: string) {
    const p = this.profiles.get(name);
    if (!p) throw new AvenError(ErrorCode.NOT_FOUND, `profile "${name}" not found`);
    this.profiles.delete(name);
    this.files.delete(p.path);
  }

  async previewAgentProfile(name: string, prompt = "") {
    const p = this.profiles.get(name)!;
    return create(AgentProfilePreviewSchema, {
      argv: [p.kind === "gemini" ? "gemini" : "claude", "--model", p.model, ...(prompt ? [prompt] : [])],
      env: [`AVEN_AGENT_ID=agt_preview`],
      files: { [`/data/agents/agt_preview/mcp.json`]: `{"mcpServers":{}}` },
      warnings: p.kind === "gemini" ? ["gemini: mcp_servers are ignored; add them to Gemini's settings.json"] : [],
    });
  }

  async readFile(req: { path?: string }) {
    return create(FileChunkSchema, { data: new TextEncoder().encode(this.files.get(req.path!) ?? ""), eof: true });
  }

  async writeFile(req: { path?: string; data?: Uint8Array }) {
    this.files.set(req.path!, new TextDecoder().decode(req.data));
    return create(FileEntrySchema, { path: req.path! });
  }

  async listProjects() {
    return [create(ProjectSchema, { id: "prj_1", name: "aven" })];
  }

  async listWorktrees() {
    return [
      create(WorktreeSchema, { id: "wt_feat", projectId: "prj_1", branch: "feat", createdAtUnixMs: 2n }),
      create(WorktreeSchema, { id: "wt_main", projectId: "prj_1", branch: "main", isMain: true }),
    ];
  }

  async startAgent(req: Partial<StartAgentRequest>) {
    this.started.push(req);
    return create(AgentSchema, { id: "agt_1", profile: req.profile, worktreeId: req.worktreeId });
  }
}

// A field's accessible name is its label followed by its hint.
const field = (form: HTMLElement, label: string) => within(form).getByLabelText(new RegExp(`^${label}`)) as HTMLInputElement;

describe("profile drafts", () => {
  it("round-trips a profile through the form state", () => {
    const p = create(AgentProfileSchema, {
      name: "bot",
      kind: "codex",
      model: "o3",
      allowedTools: ["Read", "Bash(git *)"],
      env: { B: "2", A: "x=y" },
      mcpServers: {
        gh: { command: "gh-mcp", args: ["--stdio", "two words"], env: { T: "1" } },
        docs: { url: "https://m.example/mcp", headers: { "X-Team": "aven" } },
      },
      newWorktree: true,
      skipPermissions: false,
    });
    const d = toDraft(p);
    // An explicit "ask" survives the form; unset stays unset.
    expect(d.skipPermissions).toBe("off");
    expect(fromDraft(d).profile.skipPermissions).toBe(false);
    expect("skipPermissions" in fromDraft({ ...d, skipPermissions: "" }).profile).toBe(false);
    expect(d.allowedTools).toBe("Read\nBash(git *)");
    expect(d.env).toBe("A=x=y\nB=2");
    expect(d.mcp.map((m) => [m.name, m.transport])).toEqual([
      ["docs", "remote"],
      ["gh", "stdio"],
    ]);
    const { profile, problems } = fromDraft(d);
    expect(problems).toEqual([]);
    expect(profile).toMatchObject({
      name: "bot",
      kind: "codex",
      model: "o3",
      allowedTools: ["Read", "Bash(git *)"],
      env: { A: "x=y", B: "2" },
      mcpServers: {
        gh: { command: "gh-mcp", args: ["--stdio", "two words"], env: { T: "1" } },
        docs: { url: "https://m.example/mcp", headers: { "X-Team": "aven" } },
      },
      newWorktree: true,
    });
  });

  it("reports problems before saving", () => {
    const d = { ...emptyDraft(), name: "Bad Name", env: "NOEQUALS", mcp: [emptyMcp()] };
    const { problems } = fromDraft(d);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/^Name/);
    expect(problems[1]).toMatch(/NOEQUALS/);
    expect(problems[2]).toMatch(/name is required/);
  });
});

const EMPTY = "No profiles yet. New can start one from a template.";

/** Opens New and picks an item by its accessible name. */
async function newFrom(item: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name: "New" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "New profile" })).getByRole("menuitem", { name: item }));
}

describe("ProfilesPanel", () => {
  it("lists profiles and the files that failed to parse", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    c.files.set(`${DIR}/broken.yaml`, "kind: [\n");
    render(<ProfilesPanel client={c} />);
    const list = await screen.findByRole("complementary", { name: "Agent profiles" });
    await within(list).findByText("ci-fixer");
    expect(within(list).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["New", "ci-fixerClaude Code", "reviewerClaude Code"]);
    expect(within(screen.getByRole("status", { name: "Profiles that failed to load" })).getByText(/^broken\.yaml: yaml:/)).toBeTruthy();
  });

  it("creates a profile from the form, previews it and deletes it", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await newFrom("Blank");
    const form = screen.getByRole("form", { name: "Profile" });
    fireEvent.change(field(form, "Name"), { target: { value: "gem" } });
    fireEvent.change(within(form).getByRole("combobox", { name: "Kind" }), { target: { value: "gemini" } });
    fireEvent.change(field(form, "Model"), { target: { value: "pro" } });
    fireEvent.change(field(form, "Allowed tools"), { target: { value: "Read\nBash(git *)\n" } });
    fireEvent.change(field(form, "Environment"), { target: { value: "FOO=bar" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add MCP server" }));
    const server = within(form).getByRole("group", { name: "MCP server 1" });
    fireEvent.change(within(server).getByLabelText("Server name"), { target: { value: "fs" } });
    fireEvent.change(within(server).getByLabelText("Command"), { target: { value: "mcp-fs" } });
    fireEvent.change(within(server).getByLabelText("Arguments"), { target: { value: "/tmp\n/srv" } });
    fireEvent.click(within(form).getByLabelText("Start in a new worktree"));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]).toMatchObject({
      name: "gem",
      kind: "gemini",
      model: "pro",
      allowedTools: ["Read", "Bash(git *)"],
      env: { FOO: "bar" },
      mcpServers: { fs: { command: "mcp-fs", args: ["/tmp", "/srv"] } },
      newWorktree: true,
    });
    // Now selected, with its path, a read-only name and the preview.
    await screen.findByText(`${DIR}/gem.yaml`);
    expect(field(screen.getByRole("form", { name: "Profile" }), "Name").readOnly).toBe(true);

    const preview = screen.getByRole("region", { name: "Preview" });
    fireEvent.change(within(preview).getByLabelText("Preview prompt"), { target: { value: "hi" } });
    fireEvent.click(within(preview).getByRole("button", { name: "Preview" }));
    const argv = await within(preview).findByRole("list", { name: "Arguments" });
    expect(within(argv).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["gemini", "--model", "pro", "hi"]);
    expect(within(preview).getByRole("list", { name: "Warnings" }).textContent).toContain("mcp_servers are ignored");
    expect(within(preview).getByText("/data/agents/agt_preview/mcp.json")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete gem" }));
    await screen.findByText(EMPTY);
    expect(c.profiles.size).toBe(0);
  });

  it("shows form problems and daemon errors instead of saving", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await newFrom("Blank");
    const form = screen.getByRole("form", { name: "Profile" });
    fireEvent.change(field(form, "Name"), { target: { value: "Has Spaces" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toMatch(/^Name: lower-case/);
    expect(c.saved).toHaveLength(0);

    fireEvent.change(field(form, "Name"), { target: { value: "ok" } });
    // Kind the daemon rejects (not offered by the form; set through the select's value).
    const kind = within(form).getByRole("combobox", { name: "Kind" }) as HTMLSelectElement;
    kind.add(new Option("emacs", "emacs"));
    fireEvent.change(kind, { target: { value: "emacs" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(`unknown kind "emacs"`);
  });

  it("edits the raw YAML file and reports parse errors", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: /^reviewer/ }));
    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    const editor = (await screen.findByLabelText("YAML editor")) as HTMLTextAreaElement;
    expect(editor.value).toBe("name: reviewer\nkind: claude-code\n");
    fireEvent.change(editor, { target: { value: "kind: [\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save YAML" }));
    await screen.findByRole("status", { name: "Profiles that failed to load" });
    expect(c.files.get(`${DIR}/reviewer.yaml`)).toBe("kind: [\n");
  });

  it("starts a new profile from a template without writing it until Save", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await screen.findByText(EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const menu = screen.getByRole("menu", { name: "New profile" });
    expect(within(menu).getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "Blank",
      "reviewerReviews the branch without editing",
      "ci-fixerFixes a failing CI job",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^reviewer/ }));
    expect(screen.queryByRole("menu")).toBeNull();

    expect(screen.getByRole("heading", { name: "New profile" })).toBeTruthy();
    const form = screen.getByRole("form", { name: "Profile" });
    const name = field(form, "Name");
    expect(name.value).toBe("reviewer");
    expect(name.readOnly).toBe(false);
    expect(field(form, "Description").value).toBe("Reviews the branch without editing");
    expect(field(form, "System prompt").value).toBe("You are a code reviewer.");
    expect(field(form, "Permission mode").value).toBe("plan");
    expect(c.saved).toHaveLength(0);
    expect(c.profiles.size).toBe(0);

    fireEvent.change(name, { target: { value: "my-reviewer" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await screen.findByText(`${DIR}/my-reviewer.yaml`);
    expect(c.saved).toHaveLength(1);
    expect(c.creates).toEqual([true]);
    expect(c.saved[0]).toMatchObject({
      name: "my-reviewer",
      kind: "claude-code",
      permissionMode: "plan",
      systemPrompt: "You are a code reviewer.",
      initialPrompt: "Review the changes on this branch.",
    });
    // Templates stay templates: the menu still offers them.
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem")).toHaveLength(3);
  });

  it("switching templates starts the editor over, and Blank clears it", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    await newFrom(/^reviewer/);
    fireEvent.change(field(screen.getByRole("form", { name: "Profile" }), "Model"), { target: { value: "opus" } });
    await newFrom(/^ci-fixer/);
    let form = screen.getByRole("form", { name: "Profile" });
    expect(field(form, "Name").value).toBe("ci-fixer");
    expect(field(form, "Model").value).toBe("");
    await newFrom("Blank");
    form = screen.getByRole("form", { name: "Profile" });
    expect(field(form, "Name").value).toBe("");
    expect(field(form, "System prompt").value).toBe("");
  });

  it("reaches the New menu from the keyboard", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    const button = await screen.findByRole("button", { name: "New" });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1]!, { key: "ArrowUp" });
    fireEvent.keyDown(items[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2]!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("still offers Blank when templates fail to load", async () => {
    const c = new FakeProfiles();
    c.templates = new AvenError(ErrorCode.UNIMPLEMENTED, "unknown call");
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: "New" }));
    const menu = screen.getByRole("menu");
    await within(menu).findByText(/Templates did not load: unknown call/);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Blank" }));
    expect(field(screen.getByRole("form", { name: "Profile" }), "Name").value).toBe("");
  });

  it("will not let a new profile take an existing name", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    await within(await screen.findByRole("complementary", { name: "Agent profiles" })).findByText("reviewer");
    await newFrom(/^reviewer/);
    const form = screen.getByRole("form", { name: "Profile" });
    const name = field(form, "Name");
    const save = within(form).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    const error = within(form).getByRole("alert");
    expect(error.textContent).toBe("A profile named reviewer already exists");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    expect(save.disabled).toBe(true);
    fireEvent.submit(form);
    expect(c.creates).toEqual([]);

    // Blank, typing a taken name with stray spaces, says the same.
    await newFrom("Blank");
    const blank = screen.getByRole("form", { name: "Profile" });
    fireEvent.change(field(blank, "Name"), { target: { value: " reviewer " } });
    expect(within(blank).getByRole("alert").textContent).toBe("A profile named reviewer already exists");

    fireEvent.change(field(blank, "Name"), { target: { value: "reviewer-2" } });
    expect(within(blank).queryByRole("alert")).toBeNull();
    expect(field(blank, "Name").getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(within(blank).getByRole("button", { name: "Save" }));
    await screen.findByText(`${DIR}/reviewer-2.yaml`);
    expect(c.creates).toEqual([true]);
  });

  it("shows the daemon's refusal when the name was taken after the list loaded", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await screen.findByText(EMPTY);
    await newFrom(/^ci-fixer/);
    // Another client saves ci-fixer before this one does.
    c.put(create(AgentProfileSchema, { name: "ci-fixer", kind: "codex", path: `${DIR}/ci-fixer.yaml` }));
    const form = screen.getByRole("form", { name: "Profile" });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("a profile named ci-fixer already exists");
    expect(c.creates).toEqual([true]);
    expect(c.profiles.get("ci-fixer")?.kind).toBe("codex");
  });

  it("saves an existing profile in place, as before", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: /^reviewer/ }));
    const form = screen.getByRole("form", { name: "Profile" });
    fireEvent.change(field(form, "Model"), { target: { value: "opus" } });
    expect(within(form).queryByRole("alert")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.creates).toEqual([false]);
    expect(c.saved[0]).toMatchObject({ name: "reviewer", model: "opus" });
  });

  it("only offers YAML once a profile is saved", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    await newFrom("Blank");
    expect((screen.getByRole("tab", { name: "YAML" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("StartWithProfile", () => {
  it("starts an agent with the picked profile, worktree and prompt", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    const started = vi.fn();
    render(<StartWithProfile client={c} worktreeId="wt_feat" onStarted={started} />);
    const form = await screen.findByRole("form", { name: "Start agent with profile" });
    const wt = within(form).getByRole("combobox", { name: "Worktree" }) as HTMLSelectElement;
    await waitFor(() => expect(wt.options).toHaveLength(2));
    // Main checkout first; the given worktree is preselected.
    expect([...wt.options].map((o) => o.textContent)).toEqual(["aven / main", "aven / feat"]);
    expect(wt.value).toBe("wt_feat");

    fireEvent.change(within(form).getByRole("combobox", { name: "Profile" }), { target: { value: "reviewer" } });
    fireEvent.change(within(form).getByLabelText("Prompt"), { target: { value: "  look at auth  " } });
    fireEvent.click(within(form).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(c.started[0]).toMatchObject({ worktreeId: "wt_feat", profile: "reviewer", kind: "claude-code", prompt: "look at auth" });
  });

  it("says so when there are no profiles", async () => {
    render(<StartWithProfile client={new FakeProfiles()} />);
    await screen.findByText(/No agent profiles yet/);
  });
});

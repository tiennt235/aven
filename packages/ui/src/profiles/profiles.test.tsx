import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  AgentKindSchema,
  AgentPermission,
  AgentMemorySchema,
  SkillChoiceListSchema,
  SkillSource,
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
import { MACHINE_TARGET, machineTargetLabel, StartWithProfile, type StartWithProfileClient } from "./StartWithProfile.js";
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
    if (init.model === "nope") throw new AvenError(ErrorCode.INVALID_ARGUMENT, `unknown model "nope"`);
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

  memories = new Map<string, string>();
  memoryWrites: [string, string][] = [];
  skillChoices = create(SkillChoiceListSchema, {
    libraryDir: "/home/u/.aven/skills",
    skills: [
      { name: "aven-cli", description: "The aven command.", source: SkillSource.AVEN },
      { name: "orchestration", description: "Worker agents.", source: SkillSource.AVEN },
      { name: "go-style", description: "House rules for Go.", source: SkillSource.LIBRARY, path: "/home/u/.aven/skills/go-style" },
      { name: "pdf", description: "PDF files.", source: SkillSource.CLAUDE_USER, path: "/home/u/.claude/skills/pdf" },
    ],
  });

  async listSkillChoices() {
    return this.skillChoices;
  }

  async getAgentMemory(name: string) {
    return create(AgentMemorySchema, { name, path: `${DIR}/memory/${name}/MEMORY.md`, content: this.memories.get(name) ?? "", limitBytes: 16384 });
  }

  async setAgentMemory(name: string, content: string) {
    this.memoryWrites.push([name, content]);
    if (content) this.memories.set(name, content);
    else this.memories.delete(name);
    return this.getAgentMemory(name);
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

const EMPTY = /^None on this machine yet\.$/;

/** Opens New and picks an item by its accessible name. */
async function newFrom(item: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name: "New template" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "New template" })).getByRole("menuitem", { name: item }));
}

/** The editor's form (its sections); Save is in the editor's head, outside it. */
const editor = () => screen.getByRole("form", { name: "Template settings" });
const saveButton = () => within(screen.getByRole("region", { name: "Template" })).getByRole("button", { name: "Save" }) as HTMLButtonElement;
const pickKind = (name: RegExp) => fireEvent.click(within(screen.getByRole("radiogroup", { name: "Provider" })).getByRole("radio", { name }));
const kinds = [
  create(AgentKindSchema, { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4", skipPermissionsFlag: "--dangerously-skip-permissions", permissions: [AgentPermission.ASK, AgentPermission.ACCEPT_EDITS, AgentPermission.AUTO, AgentPermission.FULL] }),
  create(AgentKindSchema, { id: "codex", displayName: "Codex", command: "codex", installed: true, permissions: [AgentPermission.ASK, AgentPermission.ACCEPT_EDITS, AgentPermission.FULL] }),
  create(AgentKindSchema, { id: "gemini", displayName: "Gemini CLI", command: "gemini", installed: false }),
];

describe("ProfilesPanel", () => {
  it("lists agents and the files that failed to parse", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    c.files.set(`${DIR}/broken.yaml`, "kind: [\n");
    render(<ProfilesPanel client={c} />);
    const list = await screen.findByRole("complementary", { name: "Templates" });
    await within(list).findByText("ci-fixer");
    expect(within(list).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["New template", "CFci-fixerClaude Code", "REreviewerClaude Code"]);
    expect(within(screen.getByRole("status", { name: "Templates that failed to load" })).getByText(/^broken\.yaml: yaml:/)).toBeTruthy();
  });

  it("creates an agent from the sections, previews it and deletes it", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} kinds={kinds} />);
    await newFrom("Blank");
    const form = editor();
    fireEvent.change(field(form, "Name"), { target: { value: "gem" } });
    pickKind(/^Gemini CLI/);
    expect(within(form).getByText(/Gemini CLI is not installed on this machine/)).toBeTruthy();
    fireEvent.change(field(form, "Model"), { target: { value: "pro" } });
    fireEvent.change(within(form).getByRole("textbox", { name: "Soul" }), { target: { value: "Terse and careful." } });
    fireEvent.change(field(form, "Instructions"), { target: { value: "Fix tests." } });
    fireEvent.change(field(form, "Allowed tools"), { target: { value: "Read\nBash(git *)\n" } });
    fireEvent.change(field(form, "Environment"), { target: { value: "FOO=bar" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add MCP server" }));
    const server = within(form).getByRole("group", { name: "MCP server new" });
    fireEvent.change(within(server).getByLabelText("Server name"), { target: { value: "fs" } });
    fireEvent.change(within(server).getByLabelText("Command"), { target: { value: "mcp-fs" } });
    fireEvent.change(within(server).getByLabelText("Arguments"), { target: { value: "/tmp\n/srv" } });
    fireEvent.click(within(form).getByLabelText(/^Start in a new worktree/));
    fireEvent.click(saveButton());

    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]).toMatchObject({
      name: "gem",
      kind: "gemini",
      model: "pro",
      soul: "Terse and careful.",
      systemPrompt: "Fix tests.",
      allowedTools: ["Read", "Bash(git *)"],
      env: { FOO: "bar" },
      mcpServers: { fs: { command: "mcp-fs", args: ["/tmp", "/srv"] } },
      newWorktree: true,
      permission: AgentPermission.UNSPECIFIED,
    });
    // Now selected, with its path, a read-only name and the preview.
    await screen.findByText(`${DIR}/gem.yaml`);
    expect(field(editor(), "Name").readOnly).toBe(true);

    const preview = screen.getByRole("region", { name: "Preview" });
    fireEvent.change(within(preview).getByLabelText("Preview prompt"), { target: { value: "hi" } });
    fireEvent.click(within(preview).getByRole("button", { name: "Preview" }));
    const argv = await within(preview).findByRole("list", { name: "Arguments" });
    expect(within(argv).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["gemini", "--model", "pro", "hi"]);
    expect(within(preview).getByRole("list", { name: "Warnings" }).textContent).toContain("mcp_servers are ignored");
    expect(within(preview).getByText("/data/agents/agt_preview/mcp.json")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete template" }));
    expect(screen.getByRole("alert").textContent).toContain("Its file and its memory go");
    fireEvent.click(screen.getByRole("button", { name: "Delete gem" }));
    await screen.findByText(EMPTY);
    expect(c.profiles.size).toBe(0);
  });

  it("shows form problems and daemon errors instead of saving", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await newFrom("Blank");
    const form = editor();
    fireEvent.change(field(form, "Name"), { target: { value: "Has Spaces" } });
    fireEvent.click(saveButton());
    expect((await within(form).findByRole("alert")).textContent).toMatch(/^Name: lower-case/);
    expect(c.saved).toHaveLength(0);

    fireEvent.change(field(form, "Name"), { target: { value: "ok" } });
    // Something only the daemon checks.
    fireEvent.change(field(form, "Model"), { target: { value: "nope" } });
    fireEvent.click(saveButton());
    expect((await within(form).findByRole("alert")).textContent).toBe(`unknown model "nope"`);
  });

  it("edits the raw YAML file from Advanced and reports parse errors", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: /reviewer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit the YAML file" }));
    const yaml = (await screen.findByLabelText("YAML editor")) as HTMLTextAreaElement;
    expect(yaml.value).toBe("name: reviewer\nkind: claude-code\n");
    fireEvent.change(yaml, { target: { value: "kind: [\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save YAML" }));
    await screen.findByRole("status", { name: "Templates that failed to load" });
    expect(c.files.get(`${DIR}/reviewer.yaml`)).toBe("kind: [\n");
  });

  it("starts a new agent from a template without writing it until Save", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    await screen.findByText(EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "New template" }));
    const menu = screen.getByRole("menu", { name: "New template" });
    expect(within(menu).getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "Blank",
      "reviewerReviews the branch without editing",
      "ci-fixerFixes a failing CI job",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^reviewer/ }));
    expect(screen.queryByRole("menu")).toBeNull();

    expect(screen.getByRole("heading", { level: 2, name: "reviewer" })).toBeTruthy();
    expect(screen.getByText("· Not saved yet")).toBeTruthy();
    const form = editor();
    const name = field(form, "Name");
    expect(name.value).toBe("reviewer");
    expect(name.readOnly).toBe(false);
    expect(field(form, "Description").value).toBe("Reviews the branch without editing");
    expect(field(form, "Instructions").value).toBe("You are a code reviewer.");
    expect(field(form, "CLI permission mode").value).toBe("plan");
    expect(c.saved).toHaveLength(0);
    expect(c.profiles.size).toBe(0);

    fireEvent.change(name, { target: { value: "my-reviewer" } });
    fireEvent.click(saveButton());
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
    // Examples stay examples: the menu still offers them, after a copy of the saved template.
    fireEvent.click(screen.getByRole("button", { name: "New template" }));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "Blank",
      "my-reviewerReviews the branch without editing",
      "reviewerReviews the branch without editing",
      "ci-fixerFixes a failing CI job",
    ]);
    // A copy starts under a free name with the same settings.
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^my-reviewer/ }));
    expect(field(editor(), "Name").value).toBe("my-reviewer-2");
  });

  it("switching templates starts the editor over, and Blank clears it", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    await newFrom(/^reviewer/);
    fireEvent.change(field(editor(), "Model"), { target: { value: "opus" } });
    await newFrom(/^ci-fixer/);
    // The edit to the first draft is not dropped without asking.
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    let form = editor();
    expect(field(form, "Name").value).toBe("ci-fixer");
    expect(field(form, "Model").value).toBe("");
    await newFrom("Blank");
    form = editor();
    expect(field(form, "Name").value).toBe("");
    expect(field(form, "Instructions").value).toBe("");
  });

  it("reaches the New menu from the keyboard", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    const button = await screen.findByRole("button", { name: "New template" });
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
    fireEvent.click(await screen.findByRole("button", { name: "New template" }));
    const menu = screen.getByRole("menu");
    await within(menu).findByText(/Examples did not load: unknown call/);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Blank" }));
    expect(field(editor(), "Name").value).toBe("");
  });

  it("will not let a new agent take an existing name", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    await within(await screen.findByRole("complementary", { name: "Templates" })).findByText("reviewer");
    // The example named like the saved one (the second "reviewer" item; the first is the saved one's copy).
    fireEvent.click(await screen.findByRole("button", { name: "New template" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "New template" })).getAllByRole("menuitem", { name: /^reviewer/ }).at(-1)!);
    const form = editor();
    const name = field(form, "Name");
    const error = within(form).getByRole("alert");
    expect(error.textContent).toBe("An agent named reviewer already exists");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    expect(saveButton().disabled).toBe(true);
    fireEvent.submit(form);
    expect(c.creates).toEqual([]);

    // Blank, typing a taken name with stray spaces, says the same.
    await newFrom("Blank");
    const blank = editor();
    fireEvent.change(field(blank, "Name"), { target: { value: " reviewer " } });
    expect(within(blank).getByRole("alert").textContent).toBe("An agent named reviewer already exists");

    fireEvent.change(field(blank, "Name"), { target: { value: "reviewer-2" } });
    expect(within(blank).queryByRole("alert")).toBeNull();
    expect(field(blank, "Name").getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(saveButton());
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
    fireEvent.click(saveButton());
    expect((await within(editor()).findByRole("alert")).textContent).toBe("a profile named ci-fixer already exists");
    expect(c.creates).toEqual([true]);
    expect(c.profiles.get("ci-fixer")?.kind).toBe("codex");
  });

  it("saves an existing agent in place, as before", async () => {
    const c = new FakeProfiles("reviewer");
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: /reviewer/ }));
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(field(editor(), "Model"), { target: { value: "opus" } });
    expect(screen.getByText("· Unsaved changes")).toBeTruthy();
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.creates).toEqual([false]);
    expect(c.saved[0]).toMatchObject({ name: "reviewer", model: "opus" });
  });

  it("only offers the YAML file once an agent is saved", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    await newFrom("Blank");
    expect(screen.queryByRole("button", { name: "Edit the YAML file" })).toBeNull();
  });
});

describe("Template sections", () => {
  async function openReviewer(c: FakeProfiles, props: Partial<Parameters<typeof ProfilesPanel>[0]> = {}) {
    render(<ProfilesPanel client={c} kinds={kinds} {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /reviewer/ }));
    return editor();
  }

  it("marks the machine's default permission and stores no choice for it", async () => {
    const c = new FakeProfiles("reviewer");
    const form = await openReviewer(c, { skipByDefault: true });
    const group = within(form).getByRole("radiogroup", { name: "Permission" });
    const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.closest("label")!.querySelector(".permission-option-title")!.textContent)).toEqual([
      "Ask for approval",
      "Accept edits",
      "Auto-approve with review",
      "Full accessDefault",
    ]);
    // Unset follows the machine: Full access here.
    expect(radios.map((r) => r.checked)).toEqual([false, false, false, true]);
    fireEvent.click(radios[1]!);
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]!.permission).toBe(AgentPermission.ACCEPT_EDITS);
  });

  it("disables a mode the CLI lacks, with the reason, and hides Auto-approve for other CLIs", async () => {
    const c = new FakeProfiles("reviewer");
    const old = [create(AgentKindSchema, { ...kinds[0]!, permissions: [AgentPermission.ASK, AgentPermission.ACCEPT_EDITS, AgentPermission.FULL] }), kinds[1]!];
    const form = await openReviewer(c, { kinds: old });
    let group = within(form).getByRole("radiogroup", { name: "Permission" });
    const auto = within(group).getByRole("radio", { name: /^Auto-approve/ }) as HTMLInputElement;
    expect(auto.disabled).toBe(true);
    expect(document.getElementById(auto.getAttribute("aria-describedby")!)!.textContent).toMatch(/Claude Code/);

    pickKind(/^Codex/);
    group = within(form).getByRole("radiogroup", { name: "Permission" });
    expect(within(group).queryByRole("radio", { name: /^Auto-approve/ })).toBeNull();
    expect(within(group).getAllByRole("radio")).toHaveLength(3);
  });

  it("names an older permission_mode instead of checking a mode", async () => {
    const c = new FakeProfiles();
    c.put(create(AgentProfileSchema, { name: "reviewer", kind: "claude-code", permissionMode: "plan", path: `${DIR}/reviewer.yaml` }));
    const form = await openReviewer(c);
    const group = within(form).getByRole("radiogroup", { name: "Permission" });
    expect((within(group).getAllByRole("radio") as HTMLInputElement[]).some((r) => r.checked)).toBe(false);
    expect(within(form).getByText("permission_mode: plan")).toBeTruthy();
    fireEvent.click(within(group).getByRole("radio", { name: /^Ask for approval/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]).toMatchObject({ permission: AgentPermission.ASK, permissionMode: "" });
  });

  it("picks skills from Aven's and the library, and lists Claude's own as loaded by itself", async () => {
    const c = new FakeProfiles("reviewer");
    const form = await openReviewer(c);
    const list = await within(form).findByRole("list", { name: "Skills to give" });
    expect(within(list).getAllByRole("checkbox")).toHaveLength(3);
    fireEvent.click(within(list).getByRole("checkbox", { name: /go-style/ }));
    fireEvent.click(within(list).getByRole("checkbox", { name: /orchestration/ }));
    expect(within(form).getByText(/Claude Code also loads 1 skill by itself/)).toBeTruthy();
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]!.skills).toEqual(["go-style", "orchestration"]);
  });

  it("keeps a skill the machine lacks listed with a warning until removed", async () => {
    const c = new FakeProfiles();
    c.put(create(AgentProfileSchema, { name: "reviewer", kind: "claude-code", skills: ["gone"], path: `${DIR}/reviewer.yaml` }));
    const form = await openReviewer(c);
    await within(form).findByText(/Not found on this machine/);
    fireEvent.click(within(form).getByRole("button", { name: "Remove gone" }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]!.skills).toEqual([]);
  });

  it("adds MCP servers from pasted JSON and turns one off without removing it", async () => {
    const c = new FakeProfiles("reviewer");
    const form = await openReviewer(c);
    fireEvent.click(within(form).getByRole("button", { name: "Paste JSON" }));
    fireEvent.change(field(form, "Paste JSON"), { target: { value: "not json" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add servers" }));
    expect(within(form).getByRole("alert").textContent).toMatch(/JSON/);
    fireEvent.change(field(form, "Paste JSON"), {
      target: { value: JSON.stringify({ mcpServers: { github: { command: "gh-mcp", args: ["stdio"] }, docs: { type: "http", url: "https://m.example/mcp" } } }) },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Add servers" }));
    fireEvent.click(within(form).getByRole("switch", { name: "docs on" }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(c.saved).toHaveLength(1));
    expect(c.saved[0]!.mcpServers).toMatchObject({ github: { command: "gh-mcp", args: ["stdio"], disabled: false }, docs: { url: "https://m.example/mcp", disabled: true } });
  });

  it("edits, saves and clears the agent's memory on its own", async () => {
    const c = new FakeProfiles("reviewer");
    c.memories.set("reviewer", "# Notes\n");
    const form = await openReviewer(c);
    const text = (await within(form).findByRole("textbox", { name: "Memory" })) as HTMLTextAreaElement;
    await waitFor(() => expect(text.value).toBe("# Notes\n"));
    expect(within(form).getByText(`${DIR}/memory/reviewer/MEMORY.md`)).toBeTruthy();
    expect(within(form).getByText("0.0 KB of 16 KB")).toBeTruthy();
    fireEvent.change(text, { target: { value: "# Notes\n- small PRs\n" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save memory" }));
    await waitFor(() => expect(c.memoryWrites).toEqual([["reviewer", "# Notes\n- small PRs\n"]]));
    // The agent's own Save is not involved.
    expect(c.saved).toHaveLength(0);

    fireEvent.change(text, { target: { value: "x".repeat(16385) } });
    expect(within(form).getByText(/Over the 16 KB limit/)).toBeTruthy();
    expect((within(form).getByRole("button", { name: "Save memory" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(form).getByRole("button", { name: "Clear memory" }));
    // The confirm takes focus on Cancel; its danger button names the action.
    expect(document.activeElement).toBe(within(form).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(form).getByRole("button", { name: "Clear memory" }));
    await waitFor(() => expect(c.memoryWrites.at(-1)).toEqual(["reviewer", ""]));
    expect(c.memories.has("reviewer")).toBe(false);
  });

  it("asks before unsaved edits go, for the fields and for the memory", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    const form = await openReviewer(c);
    fireEvent.change(field(form, "Model"), { target: { value: "opus" } });
    fireEvent.click(screen.getByRole("button", { name: /ci-fixer/ }));
    const bar = screen.getByRole("alert");
    expect(bar.textContent).toContain("Discard unsaved changes to reviewer?");
    expect(document.activeElement).toBe(within(bar).getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByText(/Discard unsaved changes/)).toBeNull();
    expect(field(editor(), "Model").value).toBe("opus");

    fireEvent.click(screen.getByRole("button", { name: /ci-fixer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByRole("heading", { level: 2, name: "ci-fixer" })).toBeTruthy();
    expect(c.saved).toHaveLength(0);

    // Memory edits count too, and the head says so.
    const memory = (await within(editor()).findByRole("textbox", { name: "Memory" })) as HTMLTextAreaElement;
    fireEvent.change(memory, { target: { value: "- note" } });
    expect(screen.getByText("· Unsaved memory")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /reviewer/ }));
    expect(screen.getByText("Discard unsaved changes to ci-fixer?")).toBeTruthy();
  });

  it("returns focus to Delete when the delete confirm is cancelled", async () => {
    const c = new FakeProfiles("reviewer");
    await openReviewer(c);
    fireEvent.click(screen.getByRole("button", { name: "Delete template" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete template" })));
    expect(c.profiles.size).toBe(1);
  });

  it("jumps to a section from the index", async () => {
    const c = new FakeProfiles("reviewer");
    await openReviewer(c);
    const index = screen.getByRole("navigation", { name: "Template sections" });
    expect(within(index).getAllByRole("link").map((a) => a.textContent)).toEqual(["Identity", "Provider", "Soul", "Prompt", "Skills", "MCP servers", "Memory", "Permission", "Advanced"]);
    fireEvent.click(within(index).getByRole("link", { name: "Memory" }));
    expect(document.activeElement?.id).toBe("agent-section-memory");
    // The Section select (shown under 1100px) does the same.
    fireEvent.change(screen.getByRole("combobox", { name: "Section" }), { target: { value: "permission" } });
    expect(document.activeElement?.id).toBe("agent-section-permission");
  });
});

describe("StartWithProfile", () => {
  it("starts an agent with the picked profile, worktree and prompt", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    const started = vi.fn();
    render(<StartWithProfile client={c} worktreeId="wt_feat" onStarted={started} />);
    const form = await screen.findByRole("form", { name: "Start from a template" });
    const wt = within(form).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement;
    await waitFor(() => expect(wt.options).toHaveLength(3));
    // The machine first, then the main checkout; the given worktree is preselected (opened from a worktree).
    expect([...wt.options].map((o) => o.textContent)).toEqual(["This machine · home folder", "aven / main", "aven / feat"]);
    expect(wt.value).toBe("wt_feat");

    fireEvent.change(within(form).getByRole("combobox", { name: "Template" }), { target: { value: "reviewer" } });
    fireEvent.change(within(form).getByLabelText("Task for this run (optional)"), { target: { value: "  look at auth  " } });
    fireEvent.click(within(form).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(c.started[0]).toMatchObject({ worktreeId: "wt_feat", profile: "reviewer", kind: "claude-code", prompt: "look at auth" });
    expect(c.started[0]!.instant).toBeFalsy();
  });

  it("runs machine-wide by default: an instant agent in the home folder", async () => {
    const c = new FakeProfiles("memory-cleanup");
    const started = vi.fn();
    render(<StartWithProfile client={c} profile="memory-cleanup" machine={{ name: "delulu", host: true }} onStarted={started} />);
    const form = await screen.findByRole("form", { name: "Start from a template" });
    const where = within(form).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement;
    await waitFor(() => expect(where.options).toHaveLength(3));
    expect(where.value).toBe(MACHINE_TARGET);
    expect(where.selectedOptions[0]!.textContent).toBe("This computer (delulu) · home folder");
    expect(within(form).getByText(/a bot, listed under Agents/)).toBeTruthy();
    // Cmd/Ctrl+Enter in the task starts it.
    const task = within(form).getByLabelText("Task for this run (optional)");
    fireEvent.change(task, { target: { value: "free 2 GB" } });
    fireEvent.keyDown(task, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(c.started[0]).toMatchObject({ instant: true, cwd: "", profile: "memory-cleanup", prompt: "free 2 GB" });
    expect(c.started[0]!.worktreeId).toBeFalsy();
  });

  it("names a remote machine in its option", () => {
    expect(machineTargetLabel({ name: "build-01", host: false })).toBe("build-01 · home folder");
    expect(machineTargetLabel({ name: "This computer", host: true })).toBe("This computer · home folder");
  });

  it("shows the profile's starting prompt read-only and says the task goes after it", async () => {
    const c = new FakeProfiles();
    c.put(create(AgentProfileSchema, { name: "reviewer", kind: "claude-code", path: `${DIR}/reviewer.yaml`, initialPrompt: "Review the branch.\nBe brief." }));
    render(<StartWithProfile client={c} />);
    const form = await screen.findByRole("form", { name: "Start from a template" });
    const box = await within(form).findByText("Starting prompt, sent first");
    const details = box.closest("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText("Review the branch.", { selector: ".starting-prompt-line" })).toBeTruthy();
    expect(details.querySelector("pre")!.textContent).toBe("Review the branch.\nBe brief.");
    const task = within(form).getByLabelText("Task for this run (optional)");
    expect(document.getElementById(task.getAttribute("aria-describedby")!)!.textContent).toMatch(/^Sent after reviewer's starting prompt\. This run only/);
  });

  it("says nothing about a starting prompt when the profile has none", async () => {
    render(<StartWithProfile client={new FakeProfiles("ci-fixer")} />);
    const form = await screen.findByRole("form", { name: "Start from a template" });
    await waitFor(() => expect((within(form).getByRole("combobox", { name: "Template" }) as HTMLSelectElement).value).toBe("ci-fixer"));
    expect(within(form).queryByText(/starting prompt/i)).toBeNull();
    expect(within(form).getByText(/This run only, not saved/)).toBeTruthy();
  });

  it("does not offer the machine to a profile that makes its own worktree", async () => {
    const c = new FakeProfiles();
    c.put(create(AgentProfileSchema, { name: "brancher", kind: "claude-code", path: `${DIR}/brancher.yaml`, newWorktree: true }));
    render(<StartWithProfile client={c} />);
    const form = await screen.findByRole("form", { name: "Start from a template" });
    const where = within(form).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement;
    await waitFor(() => expect(where.value).toBe("wt_main"));
    expect(where.options[0]!.disabled).toBe(true);
  });

  it("says so when there are no saved agents", async () => {
    render(<StartWithProfile client={new FakeProfiles()} />);
    await screen.findByText(/No templates yet/);
  });
});

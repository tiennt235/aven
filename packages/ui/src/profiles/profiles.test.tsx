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
  started: Partial<StartAgentRequest>[] = [];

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

  async saveAgentProfile(init: Parameters<ProfilesClient["saveAgentProfile"]>[0]) {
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
    });
    const d = toDraft(p);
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

describe("ProfilesPanel", () => {
  it("lists profiles and the files that failed to parse", async () => {
    const c = new FakeProfiles("reviewer", "ci-fixer");
    c.files.set(`${DIR}/broken.yaml`, "kind: [\n");
    render(<ProfilesPanel client={c} />);
    const list = await screen.findByRole("complementary", { name: "Agent profiles" });
    await within(list).findByText("ci-fixer");
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["New", "ci-fixerClaude Code", "reviewerClaude Code"]);
    expect(within(screen.getByRole("status", { name: "Profiles that failed to load" })).getByText(/^broken\.yaml: yaml:/)).toBeTruthy();
  });

  it("creates a profile from the form, previews it and deletes it", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: "New" }));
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

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete gem" }));
    await screen.findByText("No profiles yet.");
    expect(c.profiles.size).toBe(0);
  });

  it("shows form problems and daemon errors instead of saving", async () => {
    const c = new FakeProfiles();
    render(<ProfilesPanel client={c} />);
    fireEvent.click(await screen.findByRole("button", { name: "New" }));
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

  it("only offers YAML once a profile is saved", async () => {
    render(<ProfilesPanel client={new FakeProfiles()} />);
    fireEvent.click(await screen.findByRole("button", { name: "New" }));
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

import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { suggestSetupScript } from "./create/setupScript.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { openPage, sidebar } from "./test/nav.js";

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const p = d.addProject({ path: "/src/aven" });
  return { d, p };
}

const main = () => screen.getByRole("main");

function startClaude() {
  fireEvent.click(within(main()).getByRole("button", { name: "New tab" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: /Claude Code/ }));
}

async function newWorktreeDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "New worktree in aven" }));
  return screen.getByRole("dialog", { name: "New worktree in aven" });
}

afterEach(() => localStorage.clear());

describe("suggestSetupScript", () => {
  it("turns marker files into steps, one Node package manager, uv only with both files", () => {
    const s = suggestSetupScript(["pnpm-lock.yaml", "package-lock.json", "go.mod", "pyproject.toml", "uv.lock", "requirements.txt", "Cargo.toml", "Gemfile", ".env"]);
    expect(s.startsWith("#!/bin/sh\n")).toBe(true);
    expect(s).toContain("set -e");
    const commands = s.split("\n").filter((l) => l && !l.startsWith("#") && l !== "set -e");
    expect(commands).toEqual([
      "pnpm install --frozen-lockfile",
      "go mod download",
      "uv sync",
      "cargo fetch",
      "bundle install",
      'cp "$AVEN_ROOT_PATH/.env" .env',
    ]);
    expect(suggestSetupScript(["yarn.lock"])).toContain("yarn install --frozen-lockfile");
    expect(suggestSetupScript(["package-lock.json"])).toContain("npm ci");
    expect(suggestSetupScript(["bun.lockb"])).toContain("bun install");
    expect(suggestSetupScript(["pyproject.toml", "requirements.txt"])).toContain("pip install -r requirements.txt");
    expect(suggestSetupScript(["pyproject.toml"])).not.toContain("uv sync");
    expect(suggestSetupScript([])).toContain("# Install dependencies");
  });
});

describe("Setup script", () => {
  it("tells in the New worktree modal which setup will run", async () => {
    const { d, p } = seeded();
    start(d);
    let dialog = await newWorktreeDialog();
    expect(await within(dialog).findByText(/No setup script/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    d.repoSetup.set(p.id, "pnpm install\n");
    dialog = await newWorktreeDialog();
    expect((await within(dialog).findByText(/from the repo/)).textContent).toBe("Runs .aven/setup.sh from the repo");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    d.repoSetup.delete(p.id);
    d.projects.set(p.id, { ...d.projects.get(p.id)!, setupScript: "make deps\n" });
    dialog = await newWorktreeDialog();
    expect(await within(dialog).findByText("Runs the project's setup script")).toBeTruthy();
  });

  it("creates a setup script from the modal's Create one, suggested from the main checkout", async () => {
    const { d, p } = seeded();
    d.setupMarkers.set(p.id, ["pnpm-lock.yaml", ".env"]);
    start(d);
    let dialog = await newWorktreeDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "keep-me" } });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Create one" }));
    dialog = screen.getByRole("dialog", { name: "Setup script for aven" });
    const editor = (await within(dialog).findByRole("textbox", { name: "Setup script" })) as HTMLTextAreaElement;
    expect(editor.value).toContain("pnpm install --frozen-lockfile");
    expect(editor.value).toContain('cp "$AVEN_ROOT_PATH/.env" .env');
    expect(within(dialog).getByText(/Suggested from pnpm-lock.yaml, .env/)).toBeTruthy();
    expect(within(dialog).getByText("AVEN_WORKTREE_PATH")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    // Back on the form with the name kept, and the line says the stored script runs.
    dialog = await screen.findByRole("dialog", { name: "New worktree in aven" });
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("keep-me");
    expect(await within(dialog).findByText("Runs the project's setup script")).toBeTruthy();
    expect(d.callsOf("setProjectSetupScript")).toEqual([expect.objectContaining({ projectId: p.id, script: editor.value })]);
    expect(d.projects.get(p.id)?.setupScript).toContain("pnpm install");
  });

  it("shows the setup section's states in the project settings: none, suggested, stored, from the repo", async () => {
    const { d, p } = seeded();
    d.setupMarkers.set(p.id, ["go.mod"]);
    start(d);
    openPage("Projects");
    fireEvent.click(await within(main()).findByRole("button", { name: "aven settings" }));
    await within(main()).findByRole("heading", { name: "aven settings", level: 1 });
    let dialog = within(main()).getByRole("region", { name: "Setup script" });
    expect(await within(dialog).findByText("None")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create setup script" }));
    const editor = within(dialog).getByRole("textbox", { name: "Setup script" }) as HTMLTextAreaElement;
    expect(editor.value).toContain("go mod download");
    fireEvent.change(editor, { target: { value: "go mod download\necho ready\n" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Stored in Aven")).toBeTruthy();
    expect(d.projects.get(p.id)?.setupScript).toBe("go mod download\necho ready\n");

    // Remove asks first.
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove script" }));
    expect(await within(dialog).findByRole("button", { name: "Create setup script" })).toBeTruthy();
    expect(d.projects.get(p.id)?.setupScript).toBe("");

    // A committed script: read-only, with a note.
    d.repoSetup.set(p.id, "#!/bin/sh\nnpm ci\n");
    openPage("Projects");
    fireEvent.click(await within(main()).findByRole("button", { name: "aven settings" }));
    dialog = await within(main()).findByRole("region", { name: "Setup script" });
    expect(await within(dialog).findByText("From .aven/setup.sh in the repo")).toBeTruthy();
    expect(within(dialog).getByLabelText(".aven/setup.sh").textContent).toBe("#!/bin/sh\nnpm ci\n");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).getByText(/change it there/)).toBeTruthy();
  });

  it("holds an agent until setup succeeds, then starts it", async () => {
    const { d, p } = seeded();
    d.projects.set(p.id, { ...d.projects.get(p.id)!, setupScript: "pnpm install\n" });
    start(d);
    const dialog = await newWorktreeDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "feat" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(main()).findByRole("heading", { name: "feat" });
    const wt = [...d.worktrees.values()].find((w) => w.branch === "feat")!;
    // The setup terminal is a tab.
    expect(await within(main()).findByRole("tab", { name: /setup/ })).toBeTruthy();

    startClaude();
    const banner = await within(main()).findByText("Claude Code starts when setup finishes.");
    expect(banner.closest(".agent-banner")?.classList.contains("error")).toBe(false);
    // The setup terminal is in front already: no button to open it.
    expect(within(main()).queryByRole("button", { name: "Open setup terminal" })).toBeNull();

    act(() => d.finishSetup(wt.id, 0));
    await waitFor(() => expect(within(main()).queryByText("Claude Code starts when setup finishes.")).toBeNull());
    expect([...d.agents.values()][0]?.sessionId).not.toBe("");
  });

  it("does not start an agent silently when setup fails: Start anyway or open the setup terminal", async () => {
    const { d, p } = seeded();
    d.projects.set(p.id, { ...d.projects.get(p.id)!, setupScript: "exit 2\n" });
    start(d);
    const dialog = await newWorktreeDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "feat" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(main()).findByRole("heading", { name: "feat" });
    const wt = [...d.worktrees.values()].find((w) => w.branch === "feat")!;
    startClaude();
    await within(main()).findByText("Claude Code starts when setup finishes.");
    act(() => d.finishSetup(wt.id, 2));

    const alert = (await within(main()).findByText("Setup failed (exit code 2). Claude Code did not start.")).closest<HTMLElement>(".agent-banner")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.classList.contains("error")).toBe(true);
    expect(d.callsOf("startAgentNow")).toEqual([]);
    // With another terminal in front, the banner offers the setup one.
    fireEvent.click(within(main()).getByRole("button", { name: "New tab" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Terminal" }));
    await waitFor(() => expect(within(main()).getByRole("tab", { name: /setup/ }).getAttribute("aria-selected")).toBe("false"));
    fireEvent.click(await within(alert).findByRole("button", { name: "Open setup terminal" }));
    await waitFor(() => expect(within(main()).getByRole("tab", { name: /setup/ }).getAttribute("aria-selected")).toBe("true"));

    fireEvent.click(within(alert).getByRole("button", { name: "Start anyway" }));
    await waitFor(() => expect(d.callsOf("startAgentNow")).toHaveLength(1));
    await waitFor(() => expect(within(main()).queryByText(/did not start/)).toBeNull());
  });

  it("offers a setup script once in a new worktree of a project without one, dismissed per project", async () => {
    const { d } = seeded();
    start(d);
    let dialog = await newWorktreeDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "one" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(main()).findByRole("heading", { name: "one" });
    expect(await within(main()).findByText(/No setup script ran/)).toBeTruthy();
    fireEvent.click(within(main()).getByRole("button", { name: "Create one" }));
    expect(await screen.findByRole("dialog", { name: "aven settings" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
    fireEvent.click(within(main()).getByRole("button", { name: "Dismiss for this project" }));
    expect(within(main()).queryByText(/No setup script ran/)).toBeNull();

    dialog = await newWorktreeDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "two" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(main()).findByRole("heading", { name: "two" });
    expect(within(main()).queryByText(/No setup script ran/)).toBeNull();
    expect(within(sidebar()).getByText("two")).toBeTruthy();
  });
});

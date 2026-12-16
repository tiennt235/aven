import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { CloneFailureKind } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar, switchMachine, openPage } from "../test/nav.js";

/**
 * A host "laptop" with a few folders (one a repo) under /home/dev, a
 * connected remote "build" and a disconnected one "gpu".
 */
function seeded() {
  const host = new FakeDaemon({ hostname: "laptop" });
  host.fs.mkdirp("/home/dev/src/aven/.git");
  host.fs.mkdirp("/home/dev/src/notes");
  host.fs.mkdirp("/home/dev/src/scratch/inner");
  host.fs.mkdirp("/home/dev/.config");
  host.fs.mkdirp("/home/dev/Documents");
  const build = new FakeDaemon({ hostname: "build-01" });
  build.homeDir = "/home/ci";
  build.fs.mkdirp("/home/dev/api/.git");
  const b = host.addMachine({ name: "build", target: { case: "ssh", value: { host: "build-01" } } }, build);
  host.connectMachine(b.id);
  const gpu = host.addMachine({ name: "gpu", target: { case: "ssh", value: { host: "gpu" } } }, new FakeDaemon({ hostname: "gpu" }));
  return { host, build, buildId: b.id, gpuId: gpu.id };
}

function start(d: FakeDaemon, pickDirectory?: () => Promise<string | null>) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} pickDirectory={pickDirectory} />);
  return conn;
}

/** Opens the dialog from the sidebar's + and returns it. */
async function openDialog(): Promise<HTMLElement> {
  fireEvent.click(await within(sidebar()).findByRole("button", { name: "Add project" }));
  return screen.findByRole("dialog", { name: "Add project" });
}

const machineSelect = (dlg: HTMLElement) => within(dlg).getByLabelText("Machine") as HTMLSelectElement;
const filterInput = (dlg: HTMLElement) => within(dlg).getByRole("combobox", { name: "Filter folders" });
const options = (dlg: HTMLElement) => [...dlg.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
/** The Clone button once the machine's projects folder is known. */
async function cloneButton(dlg: HTMLElement): Promise<HTMLElement> {
  const b = await within(dlg).findByRole("button", { name: "Clone" });
  await waitFor(() => expect(b).toHaveProperty("disabled", false));
  return b;
}
const names = (dlg: HTMLElement) => options(dlg).map((o) => o.querySelector(".mono")!.textContent);

describe("Add project dialog", () => {
  it("defaults to the sidebar's machine and lists disconnected machines as disabled", async () => {
    const { host } = seeded();
    start(host);
    await waitFor(() => expect(screen.getAllByText(/build/).length).toBeGreaterThan(0));
    let dlg = await openDialog();
    const sel = machineSelect(dlg);
    await waitFor(() => expect(sel.options).toHaveLength(3));
    expect(sel.selectedOptions[0]!.textContent).toBe("laptop (Linux)");
    const labels = [...sel.options].map((o) => [o.textContent, o.disabled]);
    expect(labels).toEqual([
      ["laptop (Linux)", false],
      ["build (Linux)", false],
      ["gpu · Connect first", true],
    ]);
    expect(within(dlg).getByText(/gpu is not connected/).textContent).toContain("Connect first in Machines");
    // The Machines link closes the dialog and opens Machines.
    fireEvent.click(within(dlg).getByRole("button", { name: "Machines" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("Machines");

    // With the sidebar on build, it defaults to build.
    await switchMachine("build");
    dlg = await openDialog();
    expect(machineSelect(dlg).selectedOptions[0]!.textContent).toBe("build (Linux)");
  });

  it("browses folders through list_dir, marks repositories and picks one with a click", async () => {
    const { host } = seeded();
    start(host, async () => "/elsewhere");
    const dlg = await openDialog();
    // The host keeps the system dialog as a secondary link.
    expect(within(dlg).getByRole("button", { name: "System dialog…" })).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    const browser = await within(dlg).findByRole("group", { name: "Folders on laptop" });
    // Starts at home; folders only, hidden ones hidden.
    await waitFor(() => expect(names(dlg)).toEqual(["Documents", "src"]));
    expect(within(browser).getByRole("button", { name: "dev", current: "location" })).toBeTruthy();
    fireEvent.click(options(dlg)[1]!); // src: not a repo, opens
    await waitFor(() => expect(names(dlg)).toEqual(["aven", "notes", "scratch"]));
    await waitFor(() => expect(options(dlg)[0]!.textContent).toContain("git"));
    expect(options(dlg)[1]!.textContent).not.toContain("git");
    // A repository is chosen with one click.
    fireEvent.click(options(dlg)[0]!);
    await waitFor(() => expect(within(dlg).queryByRole("group", { name: "Folders on laptop" })).toBeNull());
    expect(within(dlg).getByLabelText("Repository path")).toHaveProperty("value", "/home/dev/src/aven");
    fireEvent.click(within(dlg).getByRole("button", { name: "Add project" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect([...host.projects.values()].map((p) => p.path)).toEqual(["/home/dev/src/aven"]);
    // The new project's main checkout opens.
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("main"));
  });

  it("works from the keyboard: filter, arrows, Enter, Backspace, hidden toggle", async () => {
    const { host } = seeded();
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(names(dlg)).toEqual(["Documents", "src"]));
    const input = filterInput(dlg);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options(dlg)[1]!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(options(dlg)[1]!.id);
    fireEvent.keyDown(input, { key: "Enter" }); // opens src
    await waitFor(() => expect(names(dlg)).toEqual(["aven", "notes", "scratch"]));
    // Type to filter, then Enter opens the only match.
    fireEvent.change(input, { target: { value: "scr" } });
    expect(names(dlg)).toEqual(["scratch"]);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(names(dlg)).toEqual(["inner"]));
    expect(input).toHaveProperty("value", "");
    // Backspace on an empty filter goes up.
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(names(dlg)).toEqual(["aven", "notes", "scratch"]));
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(names(dlg)).toEqual(["Documents", "src"]));
    fireEvent.click(within(dlg).getByLabelText("Show hidden"));
    await waitFor(() => expect(names(dlg)).toEqual([".config", "Documents", "src"]));
    // Enter on a repository picks it.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" }); // src
    await waitFor(() => expect(options(dlg)[0]?.textContent).toContain("git"));
    fireEvent.keyDown(input, { key: "Enter" }); // aven, a repo
    await waitFor(() => expect(within(dlg).getByLabelText("Repository path")).toHaveProperty("value", "/home/dev/src/aven"));
    // Escape in the browser closes only the browser.
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    fireEvent.keyDown(filterInput(dlg), { key: "Escape" });
    await waitFor(() => expect(within(dlg).queryByRole("group", { name: /Folders on/ })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Add project" })).toBeTruthy();
  });

  it("shows the not-a-repository error inline for a plain folder", async () => {
    const { host } = seeded();
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(names(dlg)).toEqual(["Documents", "src"]));
    fireEvent.click(options(dlg)[1]!);
    await waitFor(() => expect(names(dlg)).toEqual(["aven", "notes", "scratch"]));
    fireEvent.click(within(dlg).getByText("notes"));
    await waitFor(() => expect(names(dlg)).toEqual([]));
    fireEvent.click(within(dlg).getByRole("button", { name: "Use this folder" }));
    expect(within(dlg).getByLabelText("Repository path")).toHaveProperty("value", "/home/dev/src/notes");
    fireEvent.click(within(dlg).getByRole("button", { name: "Add project" }));
    // Not a repository: Aven offers to initialize git there instead of failing.
    const offer = await within(dlg).findByText(/is not a git repository/);
    expect(offer.textContent).toBe("~/src/notes is not a git repository.");
    expect(host.projects.size).toBe(0);
    // Editing the path drops the offer; going back brings the plain button.
    const field = within(dlg).getByLabelText("Repository path");
    fireEvent.change(field, { target: { value: "/home/dev/src/notes/" } });
    expect(within(dlg).queryByText(/is not a git repository/)).toBeNull();
    expect(within(dlg).getByRole("button", { name: "Add project" })).toBeTruthy();
    fireEvent.change(field, { target: { value: "/home/dev/src/notes" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Initialize git and add" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.callsOf("addProject").at(-1)).toMatchObject({ path: "/home/dev/src/notes", initGit: true });
    expect([...host.projects.values()].map((p) => p.path)).toEqual(["/home/dev/src/notes"]);
    expect(host.fs.exists("/home/dev/src/notes/.git")).toBe(true);
  });

  it("makes a new folder in the folder browser and opens it", async () => {
    const { host } = seeded();
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(names(dlg)).toEqual(["Documents", "src"]));
    fireEvent.click(within(dlg).getByRole("button", { name: "New folder" }));
    const field = within(dlg).getByLabelText("New folder name");
    const create = within(dlg).getByRole("button", { name: "Create" });
    expect(create).toHaveProperty("disabled", true);
    fireEvent.change(field, { target: { value: "a/b" } });
    expect(within(dlg).getByText("A name can’t contain / or \\.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "src" } });
    expect(within(dlg).getByText("A folder named “src” is already here.")).toBeTruthy();
    expect(create).toHaveProperty("disabled", true);
    // Escape closes the field only.
    fireEvent.keyDown(field, { key: "Escape" });
    expect(within(dlg).queryByLabelText("New folder name")).toBeNull();
    expect(within(dlg).getByRole("group", { name: "Folders on laptop" })).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "New folder" }));
    fireEvent.change(within(dlg).getByLabelText("New folder name"), { target: { value: "fresh" } });
    fireEvent.keyDown(within(dlg).getByLabelText("New folder name"), { key: "Enter" });
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "fresh", current: "location" })).toBeTruthy());
    expect(host.callsOf("makeDir")).toEqual([expect.objectContaining({ path: "/home/dev/fresh", parents: false })]);
    expect(host.fs.exists("/home/dev/fresh")).toBe(true);
    expect(within(dlg).queryByLabelText("New folder name")).toBeNull();
  });

  it("creates a new project from a name in the projects folder", async () => {
    const { host } = seeded();
    host.fs.mkdirp("/home/dev/aven/projects/taken");
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "New project" }));
    const field = within(dlg).getByLabelText("Project name");
    expect(within(dlg).getByText("~/aven/projects/")).toBeTruthy();
    const create = within(dlg).getByRole("button", { name: "Create project" });
    expect(create).toHaveProperty("disabled", true);
    fireEvent.change(field, { target: { value: "bad/name" } });
    expect(within(dlg).getByText("A name can’t contain / or \\.")).toBeTruthy();
    // A taken name says so and offers the existing folder.
    fireEvent.change(field, { target: { value: "taken" } });
    await within(dlg).findByText(/already exists/);
    expect(create).toHaveProperty("disabled", true);
    // The path shows live under the field.
    fireEvent.change(field, { target: { value: "my-app" } });
    await within(dlg).findByText("/home/dev/aven/projects/my-app");
    await waitFor(() => expect(create).toHaveProperty("disabled", false));
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.callsOf("createProject")).toEqual([expect.objectContaining({ name: "my-app", parentDir: "~/aven/projects" })]);
    expect([...host.projects.values()].map((p) => p.path)).toEqual(["/home/dev/aven/projects/my-app"]);
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("main"));
    // In the sidebar with its monogram.
    const row = within(sidebar()).getByText("my-app").closest("button")!;
    expect(row.querySelector("svg.project-icon text")?.textContent).toBe("MA");
  });

  it("offers adding a taken new-project folder as an existing folder", async () => {
    const { host } = seeded();
    host.fs.mkdirp("/home/dev/aven/projects/plain");
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "New project" }));
    fireEvent.change(within(dlg).getByLabelText("Project name"), { target: { value: "plain" } });
    fireEvent.click(await within(dlg).findByRole("button", { name: "Add that folder instead" }));
    expect(within(dlg).getByRole("tab", { name: "Existing folder" }).getAttribute("aria-selected")).toBe("true");
    expect(within(dlg).getByLabelText("Repository path")).toHaveProperty("value", "/home/dev/aven/projects/plain");
    fireEvent.click(within(dlg).getByRole("button", { name: "Add project" }));
    fireEvent.click(await within(dlg).findByRole("button", { name: "Initialize git and add" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect([...host.projects.values()].map((p) => p.name)).toEqual(["plain"]);
  });

  it("browses a remote machine's folders through its own daemon", async () => {
    const { host, build } = seeded();
    start(host);
    await switchMachine("build");
    const dlg = await openDialog();
    expect(within(dlg).queryByRole("button", { name: "System dialog…" })).toBeNull();
    fireEvent.click(within(dlg).getByRole("button", { name: "Browse" }));
    await within(dlg).findByRole("group", { name: "Folders on build" });
    // Starts at the remote's home (get_info.home_dir).
    await waitFor(() => expect(build.callsOf("listDir")).toContainEqual(expect.objectContaining({ path: "/home/ci" })));
    expect(host.callsOf("listDir")).toHaveLength(0);
  });

  it("clones with progress, then adds and opens the project", async () => {
    const { host } = seeded();
    host.cloneStepMs = 5;
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    const url = within(dlg).getByLabelText("Repository");
    fireEvent.change(url, { target: { value: "https://github.com/octocat/Hello-World.git" } });
    // Destination: <projects folder>/<repo>, editable.
    await waitFor(() => expect(within(dlg).getByLabelText("Folder name")).toHaveProperty("value", "Hello-World"));
    expect(within(dlg).getByText("~/aven/projects/")).toBeTruthy();
    fireEvent.click(await cloneButton(dlg));
    const progress = await within(dlg).findByRole("status");
    await waitFor(() => expect(progress.textContent).toMatch(/Receiving objects · \d+%/));
    expect(within(dlg).getByRole("button", { name: "Cancel clone" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.callsOf("cloneProject")).toEqual([expect.objectContaining({ url: "https://github.com/octocat/Hello-World.git", parentDir: "~/aven/projects", name: "" })]);
    expect([...host.projects.values()].map((p) => p.path)).toEqual(["/home/dev/aven/projects/Hello-World"]);
    await waitFor(() => expect(within(sidebar()).getByText("Hello-World")).toBeTruthy());
  });

  it("cancels a clone and removes the partial directory", async () => {
    const { host } = seeded();
    host.cloneStepMs = 60_000; // hangs after its first phase
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    fireEvent.change(within(dlg).getByLabelText("Repository"), { target: { value: "octocat/Hello-World" } });
    fireEvent.click(await cloneButton(dlg));
    await waitFor(() => expect(host.cloning).toBe("/home/dev/aven/projects/Hello-World"));
    // Machine and tab are locked while git runs.
    expect(machineSelect(dlg).disabled).toBe(true);
    fireEvent.click(within(dlg).getByRole("button", { name: "Cancel clone" }));
    expect(await within(dlg).findByText("Clone cancelled. The partial clone was removed.")).toBeTruthy();
    expect(host.fs.exists("/home/dev/aven/projects/Hello-World")).toBe(false);
    expect(host.projects.size).toBe(0);
    expect(within(dlg).getByRole("button", { name: "Clone" })).toBeTruthy();
  });

  it("shows clone errors with next steps", async () => {
    const { host } = seeded();
    host.cloneFailures.set("private", { kind: CloneFailureKind.AUTH, message: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" });
    host.cloneFailures.set("missing", { kind: CloneFailureKind.NOT_FOUND, message: "remote: Repository not found." });
    host.cloneFailures.set("offline", { kind: CloneFailureKind.NETWORK, message: "Could not resolve host: github.com" });
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    const url = within(dlg).getByLabelText("Repository");
    const clone = async (value: string) => {
      fireEvent.change(url, { target: { value } });
      fireEvent.click(await cloneButton(dlg));
      return within(dlg).findByRole("alert");
    };

    let alert = await clone("acme/private");
    expect(alert.textContent).toContain("Authentication failed on laptop.");
    expect(alert.textContent).toContain("Authenticate git on laptop: run gh auth login there, or add an SSH key.");
    expect(alert.textContent).toContain("terminal prompts disabled");
    alert = await clone("acme/missing");
    expect(alert.textContent).toContain("Repository not found.");
    alert = await clone("acme/offline");
    expect(alert.textContent).toContain("laptop could not reach the server.");
    expect(host.fs.exists("/home/dev/aven/projects/offline")).toBe(false);

    // Not a URL: no request, a hint.
    fireEvent.change(url, { target: { value: "just words" } });
    expect(within(dlg).getByText(/Not a repository URL/)).toBeTruthy();
    expect(within(dlg).getByRole("button", { name: "Clone" })).toHaveProperty("disabled", true);
  });

  it("offers Add existing folder when the destination is already a clone of the repository", async () => {
    const { host } = seeded();
    host.fs.put("/home/dev/aven/projects/Hello-World/.git/origin", "https://github.com/octocat/Hello-World.git");
    host.fs.mkdirp("/home/dev/aven/projects/other/.git");
    start(host);
    const dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    const url = within(dlg).getByLabelText("Repository");
    fireEvent.change(url, { target: { value: "octocat/Hello-World" } });
    fireEvent.change(within(dlg).getByLabelText("Folder name"), { target: { value: "other" } });
    fireEvent.click(await cloneButton(dlg));
    let alert = await within(dlg).findByRole("alert");
    expect(alert.textContent).toContain("~/aven/projects/other already exists.");
    expect(within(alert).queryByRole("button", { name: "Add existing folder" })).toBeNull();

    fireEvent.change(within(dlg).getByLabelText("Folder name"), { target: { value: "Hello-World" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Clone" }));
    await waitFor(() => expect(within(dlg).getByRole("alert").textContent).toContain("is a clone of this repository"));
    alert = within(dlg).getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Add existing folder" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.callsOf("addProject")).toEqual([expect.objectContaining({ path: "/home/dev/aven/projects/Hello-World" })]);
  });

  it("remembers the projects folder per machine", async () => {
    const { host, build } = seeded();
    start(host);
    let dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    fireEvent.change(within(dlg).getByLabelText("Repository"), { target: { value: "octocat/Hello-World" } });
    fireEvent.click(await within(dlg).findByRole("button", { name: "Change folder" }));
    const folder = within(dlg).getByLabelText("Projects folder on laptop");
    expect(folder).toHaveProperty("value", "~/aven/projects");
    fireEvent.change(folder, { target: { value: "~/code" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save folder" }));
    expect(await within(dlg).findByText("~/code/")).toBeTruthy();
    expect(host.callsOf("setProjectSettings")).toEqual([expect.objectContaining({ projectsDir: "~/code" })]);

    // Another machine keeps its own folder.
    fireEvent.change(machineSelect(dlg), { target: { value: [...host.machines.values()].find((m) => m.name === "build")!.id } });
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    expect(await within(dlg).findByText("~/aven/projects/")).toBeTruthy();
    expect(build.callsOf("getProjectSettings")).toHaveLength(1);
    fireEvent.click(within(dlg).getByRole("button", { name: "Close dialog" }));

    // Reopened on the host: the saved folder is back.
    dlg = await openDialog();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Clone from GitHub" }));
    expect(await within(dlg).findByText("~/code/")).toBeTruthy();
  });

  it("is the same dialog from Projects, Home, the Create menu and the palette", async () => {
    const { host } = seeded();
    start(host);
    const dialogFrom = async (open: () => Promise<void>) => {
      await open();
      const dlg = await screen.findByRole("dialog", { name: "Add project" });
      expect(within(dlg).getByRole("tab", { name: "Existing folder" })).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("button", { name: "Close dialog" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await dialogFrom(async () => {
      openPage("Projects");
      fireEvent.click(await within(main()).findByRole("button", { name: "Add project…" }));
    });
    await dialogFrom(async () => {
      fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
      fireEvent.click((await within(main()).findAllByRole("button", { name: "Add project…" }))[0]!);
    });
    await dialogFrom(async () => {
      fireEvent.click(within(sidebar()).getByRole("button", { name: /^Create/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Add project/ }));
    });
    await dialogFrom(async () => {
      fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
      const palette = await screen.findByRole("dialog", { name: /command/i });
      fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "add project" } });
      fireEvent.keyDown(within(palette).getByRole("combobox"), { key: "Enter" });
    });
  });

  it("sets each machine's projects folder in Settings", async () => {
    const { host, build } = seeded();
    start(host);
    await waitFor(() => expect(screen.getAllByText(/build/).length).toBeGreaterThan(0));
    await openFromSidebar("Settings");
    const panel = await screen.findByRole("region", { name: "Projects folder" });
    const laptop = await within(panel).findByLabelText("laptop");
    const remote = await within(panel).findByLabelText("build");
    await waitFor(() => expect(laptop).toHaveProperty("value", "~/aven/projects"));
    await waitFor(() => expect(remote).toHaveProperty("value", "~/aven/projects"));
    fireEvent.change(remote, { target: { value: "/srv/projects/" } });
    fireEvent.keyDown(remote, { key: "Enter" });
    expect(await within(panel).findByText("Saved: /srv/projects")).toBeTruthy();
    expect(build.projectsDir).toBe("/srv/projects");
    expect(host.projectsDir).toBe("");
  });

  it("browses for the projects folder, with New folder, and keeps ~", async () => {
    const { host } = seeded();
    start(host);
    await openFromSidebar("Settings");
    const panel = await screen.findByRole("region", { name: "Projects folder" });
    const laptop = await within(panel).findByLabelText("laptop");
    await waitFor(() => expect(laptop).toHaveProperty("value", "~/aven/projects"));
    fireEvent.click(within(panel).getAllByRole("button", { name: "Browse" })[0]!);
    const browser = await within(panel).findByRole("group", { name: "Folders on laptop" });
    // ~/aven/projects does not exist yet: it starts in its nearest existing folder, home.
    await waitFor(() => expect(names(browser)).toEqual(["Documents", "src"]));
    // A repository opens here instead of being picked.
    fireEvent.click(within(browser).getByText("src"));
    await waitFor(() => expect(names(browser)).toEqual(["aven", "notes", "scratch"]));
    fireEvent.click(within(browser).getByText("aven"));
    await waitFor(() => expect(within(browser).getByRole("button", { name: "aven", current: "location" })).toBeTruthy());
    fireEvent.click(within(browser).getByRole("button", { name: "src" }));
    fireEvent.click(within(browser).getByRole("button", { name: "New folder" }));
    fireEvent.change(within(browser).getByLabelText("New folder name"), { target: { value: "work" } });
    fireEvent.click(within(browser).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(within(browser).getByRole("button", { name: "work", current: "location" })).toBeTruthy());
    fireEvent.click(within(browser).getByRole("button", { name: "Use this folder" }));
    expect(laptop).toHaveProperty("value", "~/src/work");
    fireEvent.keyDown(laptop, { key: "Enter" });
    expect(await within(panel).findByText("Saved: /home/dev/src/work")).toBeTruthy();
  });

});

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

// jsdom has no canvas: the file → PNG step returns a fixed PNG.
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
vi.mock("./projectSettings/logoImage.js", () => ({
  LOGO_ACCEPT: "image/png",
  rasterizeLogo: vi.fn(async () => PNG),
}));

function start(d: FakeDaemon, openExternal = vi.fn()) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} openExternal={openExternal} />);
  return openExternal;
}

function seeded(originUrl = "git@github.com:tiennt235/aven.git") {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/home/dev/src/aven", originUrl });
  d.branches.set(p.id, ["develop", "main"]);
  return { d, p };
}

const main = () => screen.getByRole("main");
const projectRow = async (name: string) => (await within(sidebar()).findByText(name, { selector: ".nav-row.project span" })).closest("button")!;
const menuItem = async (project: string, item: string) => {
  fireEvent.contextMenu(await projectRow(project));
  return within(screen.getByRole("menu", { name: `Project ${project}` })).queryByRole("menuitem", { name: item });
};

async function openSettings(project = "aven") {
  fireEvent.click((await menuItem(project, "Project settings…"))!);
  await within(main()).findByRole("heading", { name: `${project} settings`, level: 1 });
}

afterEach(() => localStorage.clear());

describe("Project settings page", () => {
  it("opens from the project menu with General, Repository, Worktrees and Remove from Aven", async () => {
    const { d } = seeded();
    start(d);
    await openSettings();
    const index = within(main()).getByRole("navigation", { name: "aven settings sections" });
    expect(within(index).getAllByRole("link").map((a) => a.textContent)).toEqual(["General", "Repository", "Setup script", "Remove from Aven"]);
    const general = within(main()).getByRole("region", { name: "General" });
    expect((within(general).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("aven");
    expect(within(general).getByText("~/src/aven", { selector: "code" })).toBeTruthy();
    expect(within(general).getByRole("button", { name: "Copy path" })).toBeTruthy();
    expect(within(main()).getByRole("region", { name: "Setup script" })).toBeTruthy();
  });

  it("renames the project; the new name shows in the sidebar and the folder is untouched", async () => {
    const { d, p } = seeded();
    start(d);
    await openSettings();
    const general = within(main()).getByRole("region", { name: "General" });
    const name = within(general).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "  Aven desktop " } });
    fireEvent.click(within(general).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(d.projects.get(p.id)?.name).toBe("Aven desktop"));
    expect(d.projects.get(p.id)?.path).toBe("/home/dev/src/aven");
    expect(await projectRow("Aven desktop")).toBeTruthy();
    expect(await within(main()).findByRole("heading", { name: "Aven desktop settings", level: 1 })).toBeTruthy();
    expect(within(general).queryByRole("button", { name: "Save" })).toBeNull();

    // Escape puts the saved name back without a call.
    fireEvent.change(name, { target: { value: "nope" } });
    fireEvent.keyDown(name, { key: "Escape" });
    expect((name as HTMLInputElement).value).toBe("Aven desktop");
    expect(d.callsOf("updateProject")).toHaveLength(1);
  });

  it("sets a logo image, picks a monogram color and goes back to automatic", async () => {
    const { d, p } = seeded();
    start(d);
    await openSettings();
    const general = within(main()).getByRole("region", { name: "General" });
    const auto = within(general).getByRole("radio", { name: "Automatic: the GitHub avatar of tiennt235" }) as HTMLInputElement;
    expect(auto.checked).toBe(true);

    const file = within(general).getByLabelText("Logo image") as HTMLInputElement;
    fireEvent.change(file, { target: { files: [new File(["x"], "logo.svg", { type: "image/svg+xml" })] } });
    await waitFor(() => expect(Array.from(d.projects.get(p.id)!.logo)).toEqual(Array.from(PNG)));
    const image = (await within(general).findByRole("radio", { name: "Chosen image" })) as HTMLInputElement;
    expect(image.checked).toBe(true);
    // The sidebar row shows the image.
    expect((await projectRow("aven")).querySelector("img.project-icon.logo")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);

    fireEvent.click(within(general).getByRole("radio", { name: "Teal monogram" }));
    await waitFor(() => expect(d.projects.get(p.id)?.iconColor).toBe("teal"));
    expect(d.projects.get(p.id)?.logo.length).toBe(0);
    expect(within(general).queryByRole("radio", { name: "Chosen image" })).toBeNull();
    expect((await projectRow("aven")).querySelector("svg.project-icon.monogram")).toBeTruthy();

    fireEvent.click(within(general).getByRole("radio", { name: "Automatic: the GitHub avatar of tiennt235" }));
    await waitFor(() => expect(d.projects.get(p.id)?.iconColor).toBe(""));
    expect(d.callsOf("updateProject").at(-1)).toMatchObject({ projectId: p.id, iconColor: "" });
  });

  it("picks the default base branch from the project's branches", async () => {
    const { d, p } = seeded();
    start(d);
    await openSettings();
    const select = (await within(main()).findByRole("combobox", { name: "Default base branch" })) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["develop", "main"]);
    fireEvent.change(select, { target: { value: "develop" } });
    await waitFor(() => expect(d.projects.get(p.id)?.defaultBaseBranch).toBe("develop"));
  });

  it("shows the GitHub page of an ssh origin with Open on GitHub", async () => {
    const { d } = seeded("git@github.com:tiennt235/aven.git");
    const open = start(d);
    await openSettings();
    const repo = within(main()).getByRole("region", { name: "Repository" });
    expect(within(repo).getByText("git@github.com:tiennt235/aven.git")).toBeTruthy();
    expect(within(repo).getByRole("link", { name: "github.com/tiennt235/aven" }).getAttribute("href")).toBe("https://github.com/tiennt235/aven");
    fireEvent.click(within(repo).getByRole("button", { name: "Open on GitHub" }));
    expect(open).toHaveBeenCalledWith("https://github.com/tiennt235/aven");
  });

  it("shows a non-GitHub origin without a GitHub row, and no Repository section without an origin", async () => {
    const { d } = seeded("https://gitlab.com/acme/aven.git");
    d.addProject({ path: "/home/dev/src/local" });
    start(d);
    await openSettings();
    const repo = within(main()).getByRole("region", { name: "Repository" });
    expect(within(repo).getByText("https://gitlab.com/acme/aven.git")).toBeTruthy();
    expect(within(repo).queryByRole("button", { name: "Open on GitHub" })).toBeNull();

    await openSettings("local");
    expect(within(main()).queryByRole("region", { name: "Repository" })).toBeNull();
  });

  it("Remove from Aven… opens the confirm dialog and leaves the page once removed", async () => {
    const { d, p } = seeded();
    start(d);
    await openSettings();
    fireEvent.click(within(main()).getByRole("button", { name: "Remove from Aven…" }));
    const dialog = screen.getByRole("dialog", { name: "Remove aven from Aven?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from Aven" }));
    await waitFor(() => expect(d.projects.has(p.id)).toBe(false));
    await waitFor(() => expect(within(main()).queryByRole("heading", { name: "aven settings" })).toBeNull());
  });
});

describe("Project menu: Rename… and Open on GitHub", () => {
  it("renames in place: Enter saves, Escape keeps the old name", async () => {
    const { d, p } = seeded();
    start(d);
    fireEvent.click((await menuItem("aven", "Rename…"))!);
    let field = await within(sidebar()).findByRole("textbox", { name: "New name for aven" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    fireEvent.change(field, { target: { value: "Desk" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(within(sidebar()).queryByRole("textbox", { name: "New name for aven" })).toBeNull();
    expect(d.callsOf("updateProject")).toHaveLength(0);

    fireEvent.click((await menuItem("aven", "Rename…"))!);
    field = await within(sidebar()).findByRole("textbox", { name: "New name for aven" });
    fireEvent.change(field, { target: { value: "Desk" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() => expect(d.projects.get(p.id)?.name).toBe("Desk"));
    expect(await projectRow("Desk")).toBeTruthy();
  });

  it("keeps the field and what was typed when the daemon refuses the name", async () => {
    const { d, p } = seeded();
    start(d);
    fireEvent.click((await menuItem("aven", "Rename…"))!);
    const field = (await within(sidebar()).findByRole("textbox", { name: "New name for aven" })) as HTMLInputElement;
    const long = "x".repeat(101);
    fireEvent.change(field, { target: { value: long } });
    fireEvent.submit(field.closest("form")!);
    expect((await within(sidebar()).findByRole("alert")).textContent).toContain("Could not rename aven");
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe(long);
    expect(d.projects.get(p.id)?.name).toBe("aven");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(within(sidebar()).queryByRole("textbox", { name: "New name for aven" })).toBeNull();
  });

  it("offers Open on GitHub only for a GitHub origin", async () => {
    const { d } = seeded("https://github.com/tiennt235/aven.git");
    d.addProject({ path: "/home/dev/src/other", originUrl: "git@gitlab.com:acme/other.git" });
    const open = start(d);
    fireEvent.click((await menuItem("aven", "Open on GitHub"))!);
    expect(open).toHaveBeenCalledWith("https://github.com/tiennt235/aven");
    expect(await menuItem("other", "Open on GitHub")).toBeNull();
  });
});

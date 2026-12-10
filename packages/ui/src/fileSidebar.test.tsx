import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import type { CodeEditorProps } from "./editor/types.js";
import { activateFile, closeFile, movePath, noFileTabs, openFile, pinFile, setDirty } from "./fileTabs.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

// Monaco does not run in jsdom: a textarea stands in, showing where it was asked to reveal.
vi.mock("./editor/CodeEditor.js", () => ({
  default: ({ value, onChange, reveal }: CodeEditorProps) => (
    <textarea aria-label="Editor" data-reveal={reveal ? `${reveal.line}:${reveal.column}:${reveal.length}` : ""} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const REPO = "/home/dev/src/aven";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.fs.put(`${REPO}/README.md`, "# Aven\nSend a StartAgentRequest here.\n");
  d.fs.put(`${REPO}/src/main.ts`, "export type StartAgentRequest = {};\n");
  d.fs.put(`${REPO}/src/util.ts`, "export const util = 1;\n");
  d.fs.put(`${REPO}/node_modules/x/index.js`, "StartAgentRequest\n");
  d.fs.put(`${REPO}/debug.log`, "log\n");
  d.fs.put(`${REPO}/.git/HEAD`, "ref: refs/heads/main\n");
  const p = d.addProject({ path: REPO });
  const wt = [...d.worktrees.values()].find((w) => w.projectId === p.id)!;
  d.gitStatus.set(REPO, { "README.md": " M", "src/main.ts": "A ", "node_modules/": "!!", "debug.log": "!!" });
  return { d, wt };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const panel = () => screen.getByRole("complementary", { name: "Worktree details" });
const tree = () => within(panel()).findByRole("tree", { name: "Worktree files" });
const strip = () => within(main()).getByRole("tablist", { name: "Terminals" });
const fileTabNames = () => [...strip().querySelectorAll(".file-tab [role=tab]")].map((t) => t.getAttribute("aria-label")!.replace(", unsaved changes", ""));
const level1 = (t: HTMLElement) => within(t).getAllByRole("treeitem").filter((i) => i.getAttribute("aria-level") === "1").map((i) => i.getAttribute("aria-label"));
/** The clickable row of a tree item. */
const row = async (name: string | RegExp) => (await within(await tree()).findByRole("treeitem", { name })).querySelector(".tree-row") as HTMLElement;

async function openMain() {
  fireEvent.click(await within(sidebar()).findByText("main"));
  await screen.findByRole("tablist", { name: "Terminals" });
  await tree();
}

describe("Files tab: tree", () => {
  it("lists folders first, hides git-ignored entries and .git, marks git status, and refreshes live", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    const t = await tree();
    await waitFor(() => expect(level1(t)).toEqual(["src, contains changes", "README.md, modified"]));
    expect(within(t).getByText("M").getAttribute("title")).toBe("modified");

    fireEvent.click(within(panel()).getByRole("checkbox", { name: /Show ignored/ }));
    await waitFor(() => expect(level1(t)).toEqual(["node_modules, ignored", "src, contains changes", "debug.log, ignored", "README.md, modified"]));

    fireEvent.click(await row(/^src/));
    expect(await within(t).findByRole("treeitem", { name: "main.ts, added" })).toBeTruthy();
    expect(within(t).getByRole("treeitem", { name: /^src/ }).getAttribute("aria-expanded")).toBe("true");

    act(() => void d.fs.put(`${REPO}/NEW.txt`, "hi"));
    expect(await within(t).findByRole("treeitem", { name: "NEW.txt" })).toBeTruthy();
    act(() => void d.fs.put(`${REPO}/src/later.ts`, "x"));
    expect(await within(t).findByRole("treeitem", { name: "later.ts" })).toBeTruthy();
  });

  it("moves with the arrow keys, Home and End, and opens with Enter (WAI-ARIA tree)", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    const t = await tree();
    await waitFor(() => expect(level1(t)).toHaveLength(2));
    const item = (name: string | RegExp) => within(t).getByRole("treeitem", { name });
    item(/^src/).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item(/^README\.md/));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(item(/^src/));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    await within(t).findByRole("treeitem", { name: "main.ts, added" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement).toBe(item("main.ts, added")));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    await waitFor(() => expect(document.activeElement).toBe(item(/^src/)));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    await waitFor(() => expect(document.activeElement).toBe(item(/^README\.md/)));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(await screen.findByRole("region", { name: "File README.md" })).toBeTruthy();
    expect(fileTabNames()).toEqual(["README.md"]); // Enter keeps the tab
  });

  it("copies paths, downloads, and renames or deletes with open tabs following", async () => {
    const { d } = seeded();
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    start(d);
    await openMain();
    fireEvent.doubleClick(await row(/^README\.md/));
    await screen.findByRole("region", { name: "File README.md" });

    const menuOn = async (name: string | RegExp) => {
      fireEvent.contextMenu(await row(name));
      return screen.findByRole("menu", { name: /./ });
    };
    fireEvent.click(within(await menuOn(/^README\.md/)).getByRole("menuitem", { name: "Copy relative path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("README.md"));
    expect(await screen.findByText("Copied relative path")).toBeTruthy();
    fireEvent.click(within(await menuOn(/^README\.md/)).getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${REPO}/README.md`));

    fireEvent.click(within(await menuOn(/^README\.md/)).getByRole("menuitem", { name: "Rename" }));
    const input = within(panel()).getByLabelText("New name for README.md");
    fireEvent.change(input, { target: { value: "READ.md" } });
    fireEvent.submit(input);
    await waitFor(() => expect(fileTabNames()).toEqual(["READ.md"]));
    expect(d.fs.exists(`${REPO}/READ.md`)).toBe(true);

    fireEvent.click(within(await menuOn("READ.md")).getByRole("menuitem", { name: "Delete…" }));
    fireEvent.click(within(within(panel()).getByRole("alertdialog", { name: "Confirm delete" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(fileTabNames()).toEqual([]));
    expect(d.fs.exists(`${REPO}/READ.md`)).toBe(false);

    fireEvent.click(within(await menuOn(/^src/)).getByRole("menuitem", { name: "New file" }));
    const name = await within(panel()).findByLabelText("New file name");
    fireEvent.change(name, { target: { value: "fresh.ts" } });
    fireEvent.submit(name);
    expect(await screen.findByRole("region", { name: "File fresh.ts" })).toBeTruthy();
    expect(d.fs.exists(`${REPO}/src/fresh.ts`)).toBe(true);

    // The Files tab is the one file explorer: no "Reveal in Files" pointing elsewhere; files have Download.
    const folderMenu = await menuOn(/^src/);
    expect(within(folderMenu).queryByRole("menuitem", { name: "Reveal in Files" })).toBeNull();
    expect(within(folderMenu).queryByRole("menuitem", { name: "Download" })).toBeNull();
    fireEvent.keyDown(folderMenu, { key: "Escape" });
    expect(within(await menuOn("fresh.ts")).getByRole("menuitem", { name: "Download" })).toBeTruthy();
  });
});

describe("Files tab: file tabs", () => {
  it("opens a preview tab on click, replaced by the next one; a double click keeps it; a terminal tab goes back", async () => {
    const { d, wt } = seeded();
    d.addSession({ worktreeId: wt.id });
    start(d);
    await openMain();
    fireEvent.click(await row(/^README\.md/));
    expect(await screen.findByRole("region", { name: "File README.md" })).toBeTruthy();
    expect(fileTabNames()).toEqual(["README.md (preview)"]);
    expect(within(strip()).getByRole("tab", { name: "README.md (preview)" }).getAttribute("aria-selected")).toBe("true");
    expect(within(strip()).getByRole("tab", { name: "zsh" }).getAttribute("aria-selected")).toBe("false");
    // The file is in front: the terminal pane behind it is hidden.
    expect((main().querySelector(".terminal-pane") as HTMLElement).hidden).toBe(true);

    fireEvent.click(await row(/^src/));
    fireEvent.click(await row("util.ts"));
    await waitFor(() => expect(fileTabNames()).toEqual(["util.ts (preview)"]));
    fireEvent.doubleClick(await row("util.ts"));
    await waitFor(() => expect(fileTabNames()).toEqual(["util.ts"]));
    fireEvent.click(await row(/^README\.md/));
    await waitFor(() => expect(fileTabNames()).toEqual(["util.ts", "README.md (preview)"]));
    // The tree selects the file in front.
    expect((await within(await tree()).findByRole("treeitem", { name: /^README\.md/ })).getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(strip()).getByRole("tab", { name: "zsh" }));
    expect(within(strip()).getByRole("tab", { name: "zsh" }).getAttribute("aria-selected")).toBe("true");
    expect((main().querySelector(".terminal-pane") as HTMLElement).hidden).toBe(false);
    expect(fileTabNames()).toEqual(["util.ts", "README.md (preview)"]);

    fireEvent.click(within(strip()).getByRole("button", { name: "Close util.ts" }));
    expect(fileTabNames()).toEqual(["README.md (preview)"]);
    // Middle click closes too.
    fireEvent(strip().querySelector(".file-tab")!, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(fileTabNames()).toEqual([]);
  });

  it("an edit keeps the tab, and closing with unsaved changes asks Save, Discard or Cancel", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    fireEvent.click(await row(/^README\.md/));
    const file = await screen.findByRole("region", { name: "File README.md" });
    fireEvent.click(await within(file).findByRole("button", { name: "Edit" }));
    const editor = await within(file).findByLabelText("Editor");
    fireEvent.change(editor, { target: { value: "# Edited\n" } });
    await waitFor(() => expect(fileTabNames()).toEqual(["README.md"]));
    expect(within(strip()).getByRole("tab", { name: "README.md, unsaved changes" })).toBeTruthy();

    const close = () => fireEvent.click(within(strip()).getByRole("button", { name: "Close README.md" }));
    close();
    const ask = () => within(main()).getByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(ask()).getByRole("button", { name: "Cancel" }));
    expect(fileTabNames()).toEqual(["README.md"]);
    close();
    fireEvent.click(within(ask()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fileTabNames()).toEqual([]));
    expect(d.fs.text(`${REPO}/README.md`)).toBe("# Edited\n");

    fireEvent.click(await row(/^README\.md/));
    const again = await screen.findByRole("region", { name: "File README.md" });
    fireEvent.click(await within(again).findByRole("button", { name: "Edit" }));
    fireEvent.change(await within(again).findByLabelText("Editor"), { target: { value: "lost" } });
    await within(strip()).findByRole("tab", { name: "README.md, unsaved changes" });
    close();
    fireEvent.click(within(ask()).getByRole("button", { name: "Discard" }));
    expect(fileTabNames()).toEqual([]);
    expect(d.fs.text(`${REPO}/README.md`)).toBe("# Edited\n");
  });
});

describe("Files tab: search", () => {
  it("finds files by name with Ctrl+P, picks with the keyboard and opens with Enter", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    fireEvent.keyDown(window, { key: "p", code: "KeyP", ctrlKey: true });
    const input = await within(panel()).findByRole("combobox", { name: "Search file names" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "ts" } });
    const list = await within(panel()).findByRole("listbox", { name: "Matching files" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.title)).toEqual(["src/main.ts", "src/util.ts"]));
    expect(within(list).queryByTitle("node_modules/x/index.js")).toBeNull();
    // The tree hides while results show.
    expect(within(panel()).queryByRole("tree")).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(within(list).getAllByRole("option")[1]!.id);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("region", { name: "File util.ts" })).toBeTruthy();
    expect(fileTabNames()).toEqual(["util.ts"]);
    expect(d.callsOf("findFiles")).toContainEqual(expect.objectContaining({ root: REPO, query: "ts" }));

    // Clearing the query brings the tree back.
    fireEvent.change(input, { target: { value: "" } });
    expect(await within(panel()).findByRole("tree")).toBeTruthy();
  });

  it("searches text with Ctrl+Shift+F, groups results by file and opens a match at its line", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    fireEvent.keyDown(window, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    const input = await within(panel()).findByRole("searchbox", { name: "Search in files" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "startagentrequest" } });
    expect(await within(panel()).findByText("2 results in 2 files")).toBeTruthy();
    const groups = within(panel()).getAllByRole("region", { name: /results?$/ });
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["README.md, 1 result", "src/main.ts, 1 result"]);
    expect(groups[1]!.querySelector("mark")?.textContent).toBe("StartAgentRequest");

    fireEvent.click(within(groups[1]!).getByRole("button", { name: /line 1/ }));
    const viewer = await screen.findByRole("region", { name: "File main.ts" });
    expect((await within(viewer).findByLabelText("Editor")).getAttribute("data-reveal")).toBe("1:13:17");

    // Options go to the daemon.
    fireEvent.click(within(panel()).getByRole("button", { name: "Match case" }));
    expect(await within(panel()).findByText("No results.")).toBeTruthy();
    expect(d.callsOf("searchContent").at(-1)).toMatchObject({ root: REPO, query: "startagentrequest", caseSensitive: true });
    fireEvent.click(within(panel()).getByRole("button", { name: "Match case" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Files to include or exclude" }));
    fireEvent.change(within(panel()).getByLabelText("Files to include"), { target: { value: "*.ts, *.tsx" } });
    expect(await within(panel()).findByText("1 result in 1 file")).toBeTruthy();
    expect(d.callsOf("searchContent").at(-1)).toMatchObject({ include: ["*.ts", "*.tsx"], caseSensitive: false });
  });
});

describe("file tab state", () => {
  it("replaces the preview, pins on edit, closes to the neighbour and follows renames", () => {
    let s = openFile(noFileTabs, "/r/a", { preview: true });
    s = openFile(s, "/r/b", { preview: true });
    expect(s.tabs.map((t) => t.path)).toEqual(["/r/b"]);
    s = setDirty(s, "/r/b", true);
    expect(s.tabs[0]!.preview).toBe(false);
    s = openFile(s, "/r/c", { preview: true });
    s = openFile(s, "/r/d", { preview: false, line: 3, column: 2, length: 4 });
    expect(s.tabs.map((t) => [t.path, t.preview])).toEqual([["/r/b", false], ["/r/c", true], ["/r/d", false]]);
    expect(s.tabs[2]!.reveal).toMatchObject({ line: 3, column: 2, length: 4 });
    s = pinFile(s, "/r/c");
    s = activateFile(s, "/r/c");
    s = closeFile(s, "/r/c");
    expect(s.active).toBe("/r/d");
    s = movePath(s, "/r", "/q");
    expect(s.tabs.map((t) => t.path)).toEqual(["/q/b", "/q/d"]);
    expect(s.active).toBe("/q/d");
    // Deleting closes clean tabs only.
    s = movePath(s, "/q", null);
    expect(s.tabs.map((t) => t.path)).toEqual(["/q/b"]);
  });
});

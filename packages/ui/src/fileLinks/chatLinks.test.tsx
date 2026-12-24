import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChatRole } from "@aven/protocol";
import { App } from "../App.js";
import type { CodeEditorProps } from "../editor/types.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { changeOf } from "../changes/model.js";
import { stepFiles, targetParts } from "../chat/model.js";
import { openBeside, single, splitWith, groups, groupOf, normalize, type Layout } from "../layout/tree.js";

// Monaco does not run in jsdom: a stand-in that says where it was asked to go.
vi.mock("../editor/CodeEditor.js", () => ({
  default: ({ value, onChange, reveal }: CodeEditorProps) => (
    <textarea aria-label="Editor" data-line={reveal?.line ?? ""} data-to={reveal?.markTo ?? ""} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const realMatchMedia = window.matchMedia;
// jsdom has no layout: every observed element is this wide, room for a file beside the agent.
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        this.cb([{ target, contentRect: new DOMRect(0, 0, 1200, 800) } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  window.matchMedia = realMatchMedia;
  localStorage.clear();
  vi.unstubAllGlobals();
});

const W = "/w/fix-login";
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true }]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: W, branch: "fix-login" });
  d.fs.put(`${W}/src/login.ts`, "one\ntwo\nthree\nfour\n");
  d.fs.put(`${W}/src/guard.ts`, "guard\n");
  d.fs.put(`${W}/docs/notes.md`, "# Notes\n\nsecond\n");
  const a = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE, cwd: W });
  d.gitChanges.set(wt.id, { unstaged: [{ path: "src/login.ts", status: "M", code: " M" }] });
  d.setChat(a.id, {
    messages: [
      { index: 0, role: ChatRole.USER, text: "Look at src/guard.ts please" },
      { index: 1, role: ChatRole.TOOL, tool: { name: "Read", summary: "Read login.ts", input: `${W}/src/login.ts`, output: "one", done: true } },
      { index: 2, role: ChatRole.TOOL, tool: { name: "Edit", summary: "Edited login.ts", input: `${W}/src/login.ts\n- x\n+ three`, output: "ok", done: true } },
      { index: 3, role: ChatRole.ASSISTANT, text: "Fixed in `src/login.ts:2`. See docs/notes.md:3, login.ts and the src/ folder; src/gone.ts is gone." },
    ],
    state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
  });
  return { d, a, wt };
}

async function open(d: FakeDaemon, props: Partial<Parameters<typeof App>[0]> = {}) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} {...props} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  await waitFor(() => expect(main().querySelector(".markdown-body .file-link")).toBeTruthy());
  return main().querySelector<HTMLElement>(".chat:not([hidden])")!;
}
const link = (root: HTMLElement, name: string) => within(root).getByRole("link", { name });
const editor = async (name: string) => (await within(await screen.findByRole("region", { name: `File ${name}` })).findByLabelText("Editor")) as HTMLTextAreaElement;

describe("file links in the chat", () => {
  it("links what exists: the user's words, inline code, bare names, folders; the rest stays text", async () => {
    const { d } = seeded();
    const chat = await open(d);
    const names = [...chat.querySelectorAll(".markdown-body .file-link")].map((e) => e.textContent);
    expect(names).toEqual(["src/login.ts:2", "docs/notes.md:3", "login.ts", "src/"]);
    expect(link(chat, "src/guard.ts").closest(".chat-bubble")).toBeTruthy();
    expect(link(chat, "src/login.ts:2").title).toBe(`${W}/src/login.ts:2`);
  });

  it("opens at the line beside the agent, and the next file in the same group and preview tab", async () => {
    const { d } = seeded();
    const chat = await open(d);
    fireEvent.click(link(chat, "src/login.ts:2"));
    expect((await editor("login.ts")).dataset.line).toBe("2");
    expect(screen.getAllByRole("tablist", { name: /^Terminals, group/ })).toHaveLength(2);
    expect(chat.isConnected && !chat.hidden).toBe(true);
    // Markdown with a line opens in the editor, not rendered.
    fireEvent.click(link(chat, "docs/notes.md:3"));
    expect((await editor("notes.md")).dataset.line).toBe("3");
    expect(screen.getAllByRole("tablist", { name: /^Terminals, group/ })).toHaveLength(2);
    expect(screen.queryByRole("tab", { name: /login\.ts/ })).toBeNull();
  });

  it("an Edited row opens the file at the edit; the rest of the row still opens its details", async () => {
    const { d } = seeded();
    const chat = await open(d);
    const row = within(chat).getByRole("button", { name: /^Edited login\.ts/ });
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(row.closest("li")!).getByRole("link", { name: "login.ts" }));
    expect((await editor("login.ts")).dataset.line).toBe("3");
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  it("reads a file again when it changed since it was opened, but not over unsaved edits", async () => {
    const { d } = seeded();
    const chat = await open(d);
    fireEvent.click(link(chat, "src/login.ts:2"));
    await editor("login.ts");
    d.fs.put(`${W}/src/login.ts`, "new\n");
    fireEvent.click(link(chat, "src/login.ts:2"));
    await waitFor(async () => expect((await editor("login.ts")).value).toBe("new\n"));
    fireEvent.change(await editor("login.ts"), { target: { value: "mine" } });
    d.fs.put(`${W}/src/login.ts`, "theirs\n");
    fireEvent.click(link(chat, "src/login.ts:2"));
    await new Promise((r) => setTimeout(r, 50));
    expect((await editor("login.ts")).value).toBe("mine");
  });

  it("right-click: Open file, Open changes, Reveal in Files and the system app, Copy path", async () => {
    const { d } = seeded();
    const copyText = vi.fn(async () => undefined);
    const hostFiles = { open: vi.fn(async () => ""), reveal: vi.fn() };
    const chat = await open(d, { copyText, hostFiles });
    fireEvent.contextMenu(link(chat, "docs/notes.md:3"), { clientX: 20, clientY: 20 });
    const items = () => within(screen.getByRole("menu", { name: "File" })).getAllByRole("menuitem").map((i) => i.getAttribute("aria-label") ?? i.textContent);
    expect(items()).toEqual(["Copy path", "Open file", "Reveal in Files", "Open with system app"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(`${W}/docs/notes.md`));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open with system app" }));
    expect(hostFiles.open).toHaveBeenCalledWith(`${W}/docs/notes.md`);
    expect(screen.queryByRole("menu", { name: "File" })).toBeNull();
    fireEvent.contextMenu(link(chat, "src/login.ts:2"), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open changes" }));
    expect(await screen.findByRole("tab", { name: /login\.ts/ })).toBeTruthy();
    expect(screen.getAllByRole("tablist", { name: /^Terminals, group/ })).toHaveLength(2);
  });

  it("a folder shows in Files", async () => {
    const { d } = seeded();
    const chat = await open(d);
    fireEvent.click(link(chat, "src/"));
    const panel = await screen.findByRole("complementary", { name: "Worktree details" });
    expect(await within(panel).findByRole("treeitem", { name: /^login\.ts/ })).toBeTruthy();
  });

  it("says so when the file went away, and the link becomes text", async () => {
    const { d } = seeded();
    const chat = await open(d);
    d.fs.remove(`${W}/docs/notes.md`, false);
    fireEvent.click(link(chat, "docs/notes.md:3"));
    expect(await screen.findByText("notes.md is no longer there")).toBeTruthy();
    await waitFor(() => expect(within(chat).queryByRole("link", { name: "docs/notes.md:3" })).toBeNull());
    expect(screen.queryByRole("region", { name: /^File / })).toBeNull();
  });

  it("on a phone opens in the one group shown", async () => {
    window.matchMedia = ((q: string) => ({ ...realMatchMedia(q), matches: q.includes("max-width: 720px") || q.includes("pointer: coarse") })) as typeof window.matchMedia;
    const { d } = seeded();
    const chat = await open(d);
    fireEvent.click(link(chat, "src/login.ts:2"));
    await editor("login.ts");
    expect(screen.queryByRole("tablist", { name: /^Terminals, group/ })).toBeNull();
    expect(chat.hidden || chat.closest("[hidden]")).toBeTruthy();
  });
});

describe("the files a step names", () => {
  it("reads them from the tool's input", () => {
    expect(stepFiles("Read", "/w/a.ts")).toEqual([{ path: "/w/a.ts", find: undefined }]);
    expect(stepFiles("Edit", "a.ts\n- x\n+ \n+ y\n+ z\n- q\n+ r")).toEqual([{ path: "a.ts", find: "y\nz" }]);
    expect(stepFiles("Write", "a.ts\nbody")).toEqual([{ path: "a.ts", find: undefined }]);
    expect(stepFiles("Bash", "cat a.ts")).toEqual([]);
    const patch = "*** Begin Patch\n*** Update File: src/x.go\n@@\n-a\n+b\n*** Update File: src/x_test.go\n@@\n+c\n*** End Patch";
    const files = stepFiles("apply_patch", patch);
    expect(files).toEqual([
      { path: "src/x.go", find: "b" },
      { path: "src/x_test.go", find: "c" },
    ]);
    expect(targetParts("x.go and x_test.go", files).map((p) => [p.text, p.file?.path])).toEqual([
      ["x.go", "src/x.go"],
      [" and ", undefined],
      ["x_test.go", "src/x_test.go"],
    ]);
  });

  it("finds a path's uncommitted change, the work tree's side first", () => {
    const c = (path: string, status = "M") => ({ path, status, code: "", origPath: "" });
    const g = { conflicted: [], staged: [c("a.ts"), c("b.ts")], unstaged: [c("a.ts")], untracked: [] } as unknown as Parameters<typeof changeOf>[0];
    expect(changeOf(g, "/w", "/w/a.ts")?.staged).toBe(false);
    expect(changeOf(g, "/w", "/w/b.ts")?.staged).toBe(true);
    expect(changeOf(g, "/w", "/other/a.ts")).toBeNull();
  });
});

describe("placing a file beside its session", () => {
  const wide = { w: 1200, h: 800 };
  const shape = (l: Layout) => groups(l).map((g) => g.tabs.join(" "));

  it("splits right, then reuses that group and its size", () => {
    let l = openBeside(single(["s:a"]), "f:1", "s:a", wide);
    expect(shape(l)).toEqual(["s:a", "f:1"]);
    expect(l.focused).toBe(groupOf(l, "f:1")!.id);
    l = { ...l, root: { ...l.root, sizes: [0.7, 0.3] } as Layout["root"] };
    // The next preview replaces the first: placed before the old one goes, so the group and its size stay.
    l = normalize(openBeside(l, "f:2", "s:a", wide), ["s:a", "f:2"]);
    expect(shape(l)).toEqual(["s:a", "f:2"]);
    expect((l.root as { sizes: number[] }).sizes).toEqual([0.7, 0.3]);
  });

  it("uses the session's group without room, and moves a file out from over the session", () => {
    expect(shape(openBeside(single(["s:a"]), "f:1", "s:a", { w: 600, h: 800 }))).toEqual(["s:a f:1"]);
    expect(shape(openBeside(single(["s:a"]), "f:1", "s:a"))).toEqual(["s:a f:1"]);
    expect(shape(openBeside(single(["s:a", "f:1"]), "f:1", "s:a", wide))).toEqual(["s:a", "f:1"]);
  });

  it("leaves other sessions' groups alone, and shows a file where it is already open", () => {
    const l = splitWith(single(["s:a", "s:b"]), "s:b", "g1", "right");
    expect(shape(openBeside(l, "f:1", "s:a", { w: 1600, h: 800 }))).toEqual(["s:a", "f:1", "s:b"]);
    const m = splitWith(single(["s:a", "f:1"]), "f:1", "g1", "bottom");
    const n = openBeside(m, "f:1", "s:a", wide);
    expect(shape(n)).toEqual(["s:a", "f:1"]);
    expect(n.focused).toBe(groupOf(n, "f:1")!.id);
  });
});

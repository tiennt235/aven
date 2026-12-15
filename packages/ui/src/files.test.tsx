import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TransferState, type ReadFileRequest, type WriteFileRequest } from "@aven/protocol";
import { App } from "./App.js";
import type { CodeEditorProps } from "./editor/types.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { switchMachine } from "./test/nav.js";

// Monaco does not run in jsdom: a textarea stands in for the lazy editor
// chunk. Saving, conflicts and the file I/O around it are the real code.
vi.mock("./editor/CodeEditor.js", () => ({
  default: ({ value, onChange, onSave }: CodeEditorProps) => (
    <textarea
      aria-label="Editor"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "s") {
          e.preventDefault();
          e.stopPropagation();
          onSave();
        }
      }}
    />
  ),
}));

beforeAll(() => {
  let n = 0;
  URL.createObjectURL = () => `blob:test/${++n}`;
  URL.revokeObjectURL = () => {};
});

/** jsdom has no DataTransfer; this one carries data between dragstart and drop. */
function dataTransfer(files: File[] = []) {
  const data = new Map<string, string>();
  return {
    data,
    files,
    get types() {
      return files.length > 0 ? ["Files"] : [...data.keys()];
    },
    setData: (t: string, v: string) => void data.set(t, v),
    getData: (t: string) => data.get(t) ?? "",
    dropEffect: "none",
    effectAllowed: "all",
  };
}

const REPO = "/home/dev/src/aven";

function seeded(opts: { remote?: boolean } = {}) {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.fs.put(`${REPO}/README.md`, "# Aven\n\nAgent workspace.\n");
  d.fs.put(`${REPO}/go.mod`, "module aven\n");
  d.fs.put(`${REPO}/.env`, "TOKEN=x\n");
  d.fs.put(`${REPO}/src/main.ts`, "export {};\n");
  d.fs.put(`${REPO}/src/util/a.ts`, "export const a = 1;\n");
  d.fs.mkdirp(`${REPO}/docs`);
  d.addProject({ path: REPO });
  let remote: FakeDaemon | undefined;
  let machineId = "";
  if (opts.remote) {
    remote = new FakeDaemon({ hostname: "build-01" });
    remote.fs.mkdirp("/home/dev/inbox");
    remote.fs.put("/home/dev/proj/README.md", "remote\n");
    remote.addProject({ path: "/home/dev/proj" });
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    machineId = m.id;
  }
  return { d, remote: remote!, machineId };
}

function start(d: FakeDaemon, hostPathForFile?: (f: File) => string | null) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} hostPathForFile={hostPathForFile} />);
  return conn;
}

const sidebar = () => document.querySelector(".sidebar") as HTMLElement;
const panel = () => screen.getByRole("complementary", { name: "Worktree details" });
const tree = () => within(panel()).findByRole("tree", { name: "Worktree files" });
/** The clickable (and draggable) row of a tree item. */
const row = async (name: string) => (await within(await tree()).findByRole("treeitem", { name: new RegExp(`^${name.replace(".", "\\.")}(,|$)`) })).querySelector(".tree-row") as HTMLElement;
/** Opens a file from the Files tab: a preview tab beside the terminals. */
const openFile = async (name: string) => fireEvent.click(await row(name));

/** Opens the main checkout's worktree; the Files tab (the file explorer) shows its tree. */
async function openFiles() {
  fireEvent.click(await within(sidebar()).findByText("main"));
  await row("README.md");
}

describe("file viewer", () => {
  it("edits and saves with the loaded mtime, and handles a conflict", async () => {
    const { d } = seeded();
    start(d);
    await openFiles();
    const mtime0 = d.fs.stat(`${REPO}/README.md`).mtimeUnixMs;
    await openFile("README.md");
    // Markdown opens rendered; Edit switches to the editor.
    expect(await screen.findByText("Agent workspace.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const editor = (await screen.findByLabelText("Editor")) as HTMLTextAreaElement;
    expect(editor.value).toBe("# Aven\n\nAgent workspace.\n");
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);

    fireEvent.change(editor, { target: { value: "# Aven\n\nEdited.\n" } });
    expect(screen.getByLabelText("unsaved changes")).toBeTruthy();
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await screen.findByText("Saved");
    expect(d.fs.text(`${REPO}/README.md`)).toBe("# Aven\n\nEdited.\n");
    const w1 = d.callsOf("writeFile").at(-1) as WriteFileRequest;
    expect(w1.expectedMtimeUnixMs).toBe(mtime0);
    expect(w1.truncate).toBe(true);

    // Someone else changes the file; the next save is refused.
    act(() => void d.fs.put(`${REPO}/README.md`, "# Theirs\n"));
    fireEvent.change(editor, { target: { value: "# Mine\n" } });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("changed on disk");
    expect(d.fs.text(`${REPO}/README.md`)).toBe("# Theirs\n");

    // Reload takes theirs.
    fireEvent.click(within(banner).getByRole("button", { name: /Reload/ }));
    await waitFor(() => expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).toBe("# Theirs\n"));
    expect(screen.queryByText(/changed on disk/)).toBeNull();

    // Again, and this time overwrite.
    act(() => void d.fs.put(`${REPO}/README.md`, "# Theirs 2\n"));
    fireEvent.change(screen.getByLabelText("Editor"), { target: { value: "# Mine 2\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(d.fs.text(`${REPO}/README.md`)).toBe("# Mine 2\n"));
    expect((d.callsOf("writeFile").at(-1) as WriteFileRequest).expectedMtimeUnixMs).toBe(0n);
  });

  it("previews markdown, sanitized", async () => {
    const { d } = seeded();
    d.fs.put(`${REPO}/NOTES.md`, "# Title\n\n<script>window.pwned = 1</script>\n\n[x](javascript:alert(1)) **bold**\n");
    start(d);
    await openFiles();
    await openFile("NOTES.md");
    // Markdown opens as the preview, no click needed.
    expect(screen.queryByLabelText("Editor")).toBeNull();
    const article = await waitFor(() => {
      const a = document.querySelector("article.markdown");
      expect(a?.querySelector("h1")?.textContent).toBe("Title");
      return a!;
    });
    expect(article.querySelector("strong")?.textContent).toBe("bold");
    expect(article.querySelector("script")).toBeNull();
    expect(article.innerHTML).not.toContain("javascript:");
  });

  it("opens a markdown file whose first 8 KiB end inside a character", async () => {
    const { d } = seeded();
    // 15 KB of Vietnamese: byte 8192 falls inside a multi-byte character, as in the owner's profile file.
    let body = "# Governance profile\n\n" + "Dữ liệu được kiểm tra thế nào. ".repeat(500);
    const enc = new TextEncoder();
    while ((enc.encode(body)[8192]! & 0xc0) !== 0x80) body = " " + body;
    d.fs.put(`${REPO}/profile.studio-profile.md`, body);
    start(d);
    await openFiles();
    await openFile("profile.studio-profile.md");
    await waitFor(() => expect(document.querySelector("main")?.textContent).toContain("Governance profile"));
    expect(screen.queryByText("No preview for this type.")).toBeNull();
  });

  it("reads in 1 MiB chunks, and refuses binary and large files", async () => {
    const { d } = seeded();
    d.fs.put(`${REPO}/big.log`, "x".repeat(2.5 * 1024 * 1024));
    d.fs.put(`${REPO}/huge.log`, new Uint8Array(6 * 1024 * 1024).fill(65));
    d.fs.put(`${REPO}/app.bin`, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]));
    d.fs.put(`${REPO}/logo.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    start(d);
    await openFiles();

    await openFile("big.log");
    await screen.findByLabelText("Editor");
    const reads = (d.callsOf("readFile") as ReadFileRequest[]).filter((r) => r.path.endsWith("big.log"));
    // The first 8 KiB tells its type (text: no known extension), then the whole file.
    expect(reads.map((r) => [Number(r.offset), r.length])).toEqual([
      [0, 8192],
      [0, 1 << 20],
      [1 << 20, 1 << 20],
      [2 << 20, 1 << 20],
    ]);

    await openFile("huge.log");
    expect(await screen.findByText(/Too large to open here/)).toBeTruthy();
    // Only its first 8 KiB, to tell its type.
    expect((d.callsOf("readFile") as ReadFileRequest[]).filter((r) => r.path.endsWith("huge.log")).map((r) => [Number(r.offset), r.length])).toEqual([[0, 8192]]);

    await openFile("app.bin");
    expect(await screen.findByText("No preview for this type.")).toBeTruthy();
    expect(screen.getByText(/ELF program/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Download" }).length).toBeGreaterThan(0);

    await openFile("logo.png");
    const img = (await screen.findByRole("img", { name: "logo.png" })) as HTMLImageElement;
    expect(img.src).toMatch(/^blob:/);
  });
});

describe("transfers", () => {
  it("copies a file dragged from the Files tab onto another machine and shows progress", async () => {
    const { d, remote } = seeded({ remote: true });
    d.fs.put(`${REPO}/data.bin`, new Uint8Array(400 * 1024).fill(1));
    d.transferChunk = 100 * 1024;
    d.transferStepMs = 40;
    start(d);
    await openFiles();

    const dt = dataTransfer();
    fireEvent.dragStart(await row("data.bin"), { dataTransfer: dt });
    const target = within(sidebar()).getByText("build-01").closest("button")!;
    fireEvent.dragOver(target, { dataTransfer: dt });
    fireEvent.drop(target, { dataTransfer: dt });

    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: "", srcPath: `${REPO}/data.bin`, dstPath: "~/data.bin" });
    const transfers = await screen.findByRole("region", { name: "Transfers" });
    const item = within(transfers).getByRole("listitem", { name: "Transfer data.bin" });
    // Some progress before the end.
    await waitFor(() => expect(item.textContent).toMatch(/copying.*(100|200|300) KB \/ 400 KB/));
    await waitFor(() => expect(item.textContent).toContain("done"));
    expect(item.textContent).toContain("laptop → build-01");
    expect(remote.fs.stat("~/data.bin").size).toBe(400n * 1024n);
  });

  it("cancels a running transfer and shows failures", async () => {
    const { d, remote } = seeded({ remote: true });
    d.fs.put(`${REPO}/slow.bin`, new Uint8Array(1 << 20));
    remote.fs.put("~/go.mod", "exists\n");
    d.transferChunk = 1024;
    d.transferStepMs = 50;
    start(d);
    await openFiles();

    const drag = async (name: string) => {
      const dt = dataTransfer();
      fireEvent.dragStart(await row(name), { dataTransfer: dt });
      const target = within(sidebar()).getByText("build-01").closest("button")!;
      fireEvent.dragOver(target, { dataTransfer: dt });
      fireEvent.drop(target, { dataTransfer: dt });
    };
    await drag("slow.bin");
    const transfers = await screen.findByRole("region", { name: "Transfers" });
    const slow = await within(transfers).findByRole("listitem", { name: "Transfer slow.bin" });
    await waitFor(() => expect(slow.textContent).toContain("copying"));
    fireEvent.click(within(slow).getByRole("button", { name: "Cancel transfer of slow.bin" }));
    await waitFor(() => expect(slow.textContent).toContain("cancelled"));
    expect([...d.transfers.values()][0]!.state).toBe(TransferState.CANCELLED);
    expect(remote.fs.exists("~/slow.bin")).toBe(false);

    await drag("go.mod");
    const failed = await within(transfers).findByRole("listitem", { name: "Transfer go.mod" });
    await waitFor(() => expect(failed.textContent).toContain("failed"));
    expect(failed.textContent).toContain("~/go.mod: already exists");
  });

  it("copies a path dragged from another machine into the folder it is dropped on", async () => {
    const { d, remote, machineId } = seeded({ remote: true });
    remote.fs.put("/home/dev/inbox/notes.txt", "hi\n");
    start(d);
    await openFiles();
    const docs = await row("docs");
    const dt = dataTransfer();
    dt.setData("application/x-aven-path", JSON.stringify({ machine: machineId, path: "/home/dev/inbox/notes.txt", name: "notes.txt", dir: false }));
    fireEvent.dragOver(docs, { dataTransfer: dt });
    expect(docs.classList.contains("drop")).toBe(true);
    fireEvent.drop(docs, { dataTransfer: dt });
    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: machineId, srcPath: "/home/dev/inbox/notes.txt", dstMachine: "", dstPath: `${REPO}/docs/notes.txt` });
    expect(await within(panel()).findByText("Copying notes.txt to laptop: progress in Transfers")).toBeTruthy();
    await waitFor(() => expect(d.fs.exists(`${REPO}/docs/notes.txt`)).toBe(true));
  });

  it("drops OS files: host transfer on desktop, chunked upload otherwise", async () => {
    // Desktop: the host knows the dropped file's path.
    const a = seeded({ remote: true });
    const conn = start(a.d, (f) => `/home/dev/Desktop/${f.name}`);
    await switchMachine("build-01");
    await openFiles();
    a.d.fs.put("/home/dev/Desktop/report.pdf", "%PDF");
    const file = new File(["%PDF"], "report.pdf");
    const body = panel().querySelector(".tree-scroll")!;
    fireEvent.dragOver(body, { dataTransfer: dataTransfer([file]) });
    fireEvent.drop(body, { dataTransfer: dataTransfer([file]) });
    await waitFor(() => expect(a.d.callsOf("startTransfer")).toHaveLength(1));
    expect(a.d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: "", srcPath: "/home/dev/Desktop/report.pdf", dstPath: "/home/dev/proj/report.pdf" });
    conn.disconnect();
  });

  it("uploads dropped files in 1 MiB writes without host paths", async () => {
    const { d, remote } = seeded({ remote: true });
    start(d);
    await switchMachine("build-01");
    await openFiles();
    const bytes = new Uint8Array(2.2 * 1024 * 1024).fill(7);
    const file = new File([bytes], "dump.bin");
    const body = panel().querySelector(".tree-scroll")!;
    fireEvent.drop(body, { dataTransfer: dataTransfer([file]) });
    await row("dump.bin");
    const writes = remote.callsOf("writeFile") as WriteFileRequest[];
    expect(writes.map((w) => [Number(w.offset), w.data.length, w.truncate])).toEqual([
      [0, 1 << 20, true],
      [1 << 20, 1 << 20, false],
      [2 << 20, bytes.length - (2 << 20), false],
    ]);
    expect(remote.fs.stat("/home/dev/proj/dump.bin").size).toBe(BigInt(bytes.length));
    expect(d.callsOf("startTransfer")).toHaveLength(0);
  });

  it("downloads a remote file to the host's ~/Downloads on the desktop", async () => {
    const { d, remote } = seeded({ remote: true });
    remote.fs.put("/home/dev/proj/out.tar", new Uint8Array([0, 1, 2]));
    start(d, () => null);
    await switchMachine("build-01");
    await openFiles();
    fireEvent.contextMenu(await row("out.tar"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ dstMachine: "", dstPath: "~/Downloads/out.tar", srcPath: "/home/dev/proj/out.tar" });
    await waitFor(() => expect(d.fs.exists("~/Downloads/out.tar")).toBe(true));
  });
});

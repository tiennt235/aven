import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TransferState, type ReadFileRequest, type WriteFileRequest } from "@aven/protocol";
import { App } from "./App.js";
import type { CodeEditorProps } from "./editor/types.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { openFromWorkspace, switchMachine } from "./test/nav.js";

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
const pane = (name = "laptop") => screen.getByRole("region", { name: `Files on ${name}` });
const header = () => waitFor(() => document.querySelector(".wt-strip-actions") as HTMLElement & { tagName: string });
const rowNames = (el: HTMLElement) => within(el).getAllByRole("row").map((r) => r.getAttribute("aria-label"));

/** Opens the main checkout's worktree, then its Files view. */
async function openFiles() {
  fireEvent.click(await within(sidebar()).findByText("main"));
  fireEvent.click(await within(await header()).findByRole("button", { name: "Open in Files" }));
  await within(pane()).findByRole("row", { name: "README.md" });
}

describe("Files view", () => {
  it("starts at the worktree, lists folders first, and navigates", async () => {
    const { d } = seeded();
    start(d);
    await openFiles();
    expect(rowNames(pane())).toEqual(["docs", "src", "go.mod", "README.md"]);
    // The worktree panel's tree lists with hidden files; the Files view without.
    expect((d.callsOf("listDir") as { showHidden: boolean }[]).filter((c) => !c.showHidden)[0]).toMatchObject({ path: REPO, showHidden: false });

    // Hidden files.
    fireEvent.click(within(pane()).getByLabelText("Hidden"));
    await within(pane()).findByRole("row", { name: ".env" });

    // Expand a folder in place, then open it.
    fireEvent.click(within(pane()).getByRole("button", { name: "Expand src" }));
    await within(pane()).findByRole("row", { name: "main.ts" });
    fireEvent.click(within(within(pane()).getByRole("row", { name: "src" })).getByRole("button", { name: "src" }));
    await waitFor(() => expect(rowNames(pane())).toEqual(["util", "main.ts"]));
    const crumbs = within(pane()).getByRole("navigation", { name: "Path" });
    expect(within(crumbs).getAllByRole("button").map((b) => b.textContent)).toEqual(["/", "home", "dev", "src", "aven", "src", ""]);

    // Breadcrumb back up, then type a path.
    fireEvent.click(within(crumbs).getByRole("button", { name: "aven" }));
    await within(pane()).findByRole("row", { name: "README.md" });
    fireEvent.click(within(pane()).getByRole("button", { name: "Edit path" }));
    const input = within(pane()).getByLabelText("Path");
    fireEvent.change(input, { target: { value: `${REPO}/src/util` } });
    fireEvent.submit(input);
    await within(pane()).findByRole("row", { name: "a.ts" });
  });

  it("refreshes live when the open directory changes", async () => {
    const { d } = seeded();
    start(d);
    await openFiles();
    await waitFor(() => expect(d.callsOf("watchPath")).toContainEqual(expect.objectContaining({ path: REPO, recursive: false })));
    act(() => void d.fs.put(`${REPO}/NEW.txt`, "hi"));
    expect(await within(pane()).findByRole("row", { name: "NEW.txt" })).toBeTruthy();
    act(() => d.fs.remove(`${REPO}/go.mod`, false));
    await waitFor(() => expect(within(pane()).queryByRole("row", { name: "go.mod" })).toBeNull());
  });

  it("creates, renames and deletes, and copies a path", async () => {
    const { d } = seeded();
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    start(d);
    await openFiles();

    fireEvent.click(within(pane()).getByRole("button", { name: "New folder" }));
    const folderName = within(pane()).getByLabelText("New folder name");
    fireEvent.change(folderName, { target: { value: "tmp" } });
    fireEvent.submit(folderName);
    await within(pane()).findByRole("row", { name: "tmp" });

    fireEvent.click(within(pane()).getByRole("button", { name: "New file" }));
    const fileName = within(pane()).getByLabelText("New file name");
    fireEvent.change(fileName, { target: { value: "notes.txt" } });
    fireEvent.submit(fileName);
    await within(pane()).findByRole("row", { name: "notes.txt" });
    expect(d.fs.text(`${REPO}/notes.txt`)).toBe("");

    // Rename via the context menu.
    fireEvent.contextMenu(within(pane()).getByRole("row", { name: "notes.txt" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const rename = within(pane()).getByLabelText("New name for notes.txt");
    fireEvent.change(rename, { target: { value: "todo.txt" } });
    fireEvent.submit(rename);
    await within(pane()).findByRole("row", { name: "todo.txt" });
    expect(d.fs.exists(`${REPO}/notes.txt`)).toBe(false);
    expect(d.callsOf("renamePath")).toEqual([expect.objectContaining({ from: `${REPO}/notes.txt`, to: `${REPO}/todo.txt` })]);

    // Copy path.
    fireEvent.contextMenu(within(pane()).getByRole("row", { name: "todo.txt" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${REPO}/todo.txt`));

    // Delete a non-empty folder: confirm, recursive.
    fireEvent.contextMenu(within(pane()).getByRole("row", { name: "src" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
    const confirm = screen.getByRole("alertdialog", { name: "Confirm delete" });
    expect(confirm.textContent).toContain("and everything in it");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(pane()).queryByRole("row", { name: "src" })).toBeNull());
    expect(d.callsOf("deletePath")).toEqual([expect.objectContaining({ path: `${REPO}/src`, recursive: true })]);
    expect(d.fs.exists(`${REPO}/src/util/a.ts`)).toBe(false);
  });

  it("shows listing errors with a retry", async () => {
    const { d } = seeded();
    d.unimplemented.add("listDir");
    d.unimplemented.add("watchPath");
    start(d);
    fireEvent.click(await within(sidebar()).findByText("main"));
    fireEvent.click(await within(await header()).findByRole("button", { name: "Open in Files" }));
    expect(await within(pane()).findByText(/Not available yet/)).toBeTruthy();
    // Retry lists again once the daemon answers.
    d.unimplemented.delete("listDir");
    fireEvent.click(within(pane()).getByRole("button", { name: "Retry" }));
    expect(await within(pane()).findByRole("row", { name: "src" })).toBeTruthy();
  });
});

describe("file viewer", () => {
  it("edits and saves with the loaded mtime, and handles a conflict", async () => {
    const { d } = seeded();
    start(d);
    await openFiles();
    const mtime0 = d.fs.stat(`${REPO}/README.md`).mtimeUnixMs;
    fireEvent.click(within(pane()).getByRole("button", { name: "README.md" }));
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
    fireEvent.click(within(pane()).getByRole("button", { name: "NOTES.md" }));
    await screen.findByLabelText("Editor");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const article = await waitFor(() => {
      const a = document.querySelector("article.markdown");
      expect(a?.querySelector("h1")?.textContent).toBe("Title");
      return a!;
    });
    expect(article.querySelector("strong")?.textContent).toBe("bold");
    expect(article.querySelector("script")).toBeNull();
    expect(article.innerHTML).not.toContain("javascript:");
  });

  it("reads in 1 MiB chunks, and refuses binary and large files", async () => {
    const { d } = seeded();
    d.fs.put(`${REPO}/big.log`, "x".repeat(2.5 * 1024 * 1024));
    d.fs.put(`${REPO}/huge.log`, new Uint8Array(6 * 1024 * 1024).fill(65));
    d.fs.put(`${REPO}/app.bin`, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]));
    d.fs.put(`${REPO}/logo.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    start(d);
    await openFiles();

    fireEvent.click(within(pane()).getByRole("button", { name: "big.log" }));
    await screen.findByLabelText("Editor");
    const reads = (d.callsOf("readFile") as ReadFileRequest[]).filter((r) => r.path.endsWith("big.log"));
    expect(reads.map((r) => [Number(r.offset), r.length])).toEqual([
      [0, 1 << 20],
      [1 << 20, 1 << 20],
      [2 << 20, 1 << 20],
    ]);

    fireEvent.click(within(pane()).getByRole("button", { name: "huge.log" }));
    expect(await screen.findByText(/Too large to open here/)).toBeTruthy();
    expect((d.callsOf("readFile") as ReadFileRequest[]).some((r) => r.path.endsWith("huge.log"))).toBe(false);

    fireEvent.click(within(pane()).getByRole("button", { name: "app.bin" }));
    expect(await screen.findByText("Binary file: no preview.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Download" }).length).toBeGreaterThan(0);

    fireEvent.click(within(pane()).getByRole("button", { name: "logo.png" }));
    const img = (await screen.findByRole("img", { name: "logo.png" })) as HTMLImageElement;
    expect(img.src).toMatch(/^blob:/);
  });
});

describe("transfers", () => {
  it("copies a file dropped on another machine and shows progress", async () => {
    const { d, remote } = seeded({ remote: true });
    d.fs.put(`${REPO}/data.bin`, new Uint8Array(400 * 1024).fill(1));
    d.transferChunk = 100 * 1024;
    d.transferStepMs = 40;
    start(d);
    await openFiles();

    const dt = dataTransfer();
    fireEvent.dragStart(within(pane()).getByRole("row", { name: "data.bin" }), { dataTransfer: dt });
    const target = within(sidebar()).getByText("build-01").closest("button")!;
    fireEvent.dragOver(target, { dataTransfer: dt });
    fireEvent.drop(target, { dataTransfer: dt });

    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: "", srcPath: `${REPO}/data.bin`, dstPath: "~/data.bin" });
    const panel = await screen.findByRole("region", { name: "Transfers" });
    const item = within(panel).getByRole("listitem", { name: "Transfer data.bin" });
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

    const drag = (name: string) => {
      const dt = dataTransfer();
      fireEvent.dragStart(within(pane()).getByRole("row", { name }), { dataTransfer: dt });
      const target = within(sidebar()).getByText("build-01").closest("button")!;
      fireEvent.dragOver(target, { dataTransfer: dt });
      fireEvent.drop(target, { dataTransfer: dt });
    };
    drag("slow.bin");
    const panel = await screen.findByRole("region", { name: "Transfers" });
    const slow = await within(panel).findByRole("listitem", { name: "Transfer slow.bin" });
    await waitFor(() => expect(slow.textContent).toContain("copying"));
    fireEvent.click(within(slow).getByRole("button", { name: "Cancel transfer of slow.bin" }));
    await waitFor(() => expect(slow.textContent).toContain("cancelled"));
    expect([...d.transfers.values()][0]!.state).toBe(TransferState.CANCELLED);
    expect(remote.fs.exists("~/slow.bin")).toBe(false);

    drag("go.mod");
    const failed = await within(panel).findByRole("listitem", { name: "Transfer go.mod" });
    await waitFor(() => expect(failed.textContent).toContain("failed"));
    expect(failed.textContent).toContain("~/go.mod: already exists");
  });

  it("copies between two panes on different machines", async () => {
    const { d, remote, machineId } = seeded({ remote: true });
    start(d);
    await openFiles();
    fireEvent.click(within(pane()).getByRole("button", { name: "Open a second pane" }));
    const second = screen.getAllByRole("region", { name: "Files on laptop" })[1]!;
    fireEvent.change(within(second).getByLabelText("Machine"), { target: { value: machineId } });
    const right = await screen.findByRole("region", { name: "Files on build-01" });
    const inbox = await within(right).findByRole("row", { name: "inbox" });

    const dt = dataTransfer();
    fireEvent.dragStart(within(pane()).getByRole("row", { name: "docs" }), { dataTransfer: dt });
    fireEvent.dragOver(inbox, { dataTransfer: dt });
    fireEvent.drop(inbox, { dataTransfer: dt });
    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: "", srcPath: `${REPO}/docs`, dstMachine: machineId, dstPath: "/home/dev/inbox/docs" });
    await waitFor(() => expect(remote.fs.exists("/home/dev/inbox/docs")).toBe(true));
  });

  it("replaces the pane's Copying note when the transfer ends, and lists the copy", async () => {
    const { d, remote, machineId } = seeded({ remote: true });
    d.fs.put(`${REPO}/data.bin`, new Uint8Array(200 * 1024).fill(1));
    remote.fs.put("/home/dev/notes.txt", "hi\n");
    remote.fs.put("/home/dev/go.mod", "exists\n");
    d.transferChunk = 50 * 1024;
    d.transferStepMs = 30;
    start(d);
    await openFiles();
    fireEvent.click(within(pane()).getByRole("button", { name: "Open a second pane" }));
    const second = screen.getAllByRole("region", { name: "Files on laptop" })[1]!;
    fireEvent.change(within(second).getByLabelText("Machine"), { target: { value: machineId } });
    const right = await screen.findByRole("region", { name: "Files on build-01" });
    const dropOnRight = async (name: string) => {
      const dt = dataTransfer();
      fireEvent.dragStart(within(pane()).getByRole("row", { name }), { dataTransfer: dt });
      const onto = await within(right).findByRole("row", { name: "notes.txt" });
      fireEvent.dragOver(onto, { dataTransfer: dt });
      fireEvent.drop(onto, { dataTransfer: dt });
    };

    await dropOnRight("data.bin");
    expect(await within(right).findByText("Copying data.bin to build-01")).toBeTruthy();
    expect(await within(right).findByText("Copied data.bin to build-01")).toBeTruthy();
    expect(within(right).queryByText(/^Copying/)).toBeNull();
    expect(await within(right).findByRole("row", { name: "data.bin" })).toBeTruthy();

    await dropOnRight("go.mod");
    const alert = await within(right).findByRole("alert");
    await waitFor(() => expect(alert.textContent).toMatch(/^Copying go.mod to build-01 failed: .*already exists/));
  });

  it("drops OS files: host transfer on desktop, chunked upload otherwise", async () => {
    // Desktop: the host knows the dropped file's path.
    const a = seeded({ remote: true });
    const conn = start(a.d, (f) => `/home/dev/Desktop/${f.name}`);
    await switchMachine("build-01");
    await openFromWorkspace("Files");
    const remotePane = await screen.findByRole("region", { name: "Files on build-01" });
    await within(remotePane).findByRole("row", { name: "inbox" });
    a.d.fs.put("/home/dev/Desktop/report.pdf", "%PDF");
    const file = new File(["%PDF"], "report.pdf");
    const body = remotePane.querySelector(".file-body")!;
    fireEvent.dragOver(body, { dataTransfer: dataTransfer([file]) });
    fireEvent.drop(body, { dataTransfer: dataTransfer([file]) });
    await waitFor(() => expect(a.d.callsOf("startTransfer")).toHaveLength(1));
    expect(a.d.callsOf("startTransfer")[0]).toMatchObject({ srcMachine: "", srcPath: "/home/dev/Desktop/report.pdf", dstPath: "/home/dev/report.pdf" });
    conn.disconnect();
  });

  it("uploads dropped files in 1 MiB writes without host paths", async () => {
    const { d, remote } = seeded({ remote: true });
    start(d);
    await switchMachine("build-01");
    await openFromWorkspace("Files");
    const remotePane = await screen.findByRole("region", { name: "Files on build-01" });
    await within(remotePane).findByRole("row", { name: "inbox" });
    const bytes = new Uint8Array(2.2 * 1024 * 1024).fill(7);
    const file = new File([bytes], "dump.bin");
    const body = remotePane.querySelector(".file-body")!;
    fireEvent.drop(body, { dataTransfer: dataTransfer([file]) });
    await within(remotePane).findByRole("row", { name: "dump.bin" });
    const writes = remote.callsOf("writeFile") as WriteFileRequest[];
    expect(writes.map((w) => [Number(w.offset), w.data.length, w.truncate])).toEqual([
      [0, 1 << 20, true],
      [1 << 20, 1 << 20, false],
      [2 << 20, bytes.length - (2 << 20), false],
    ]);
    expect(remote.fs.stat("/home/dev/dump.bin").size).toBe(BigInt(bytes.length));
    expect(d.callsOf("startTransfer")).toHaveLength(0);
  });

  it("downloads a remote file to the host's ~/Downloads on the desktop", async () => {
    const { d, remote } = seeded({ remote: true });
    remote.fs.put("/home/dev/inbox/out.tar", new Uint8Array([0, 1, 2]));
    start(d, () => null);
    await switchMachine("build-01");
    await openFromWorkspace("Files");
    const remotePane = await screen.findByRole("region", { name: "Files on build-01" });
    fireEvent.click(await within(remotePane).findByRole("button", { name: "inbox" }));
    fireEvent.contextMenu(await within(remotePane).findByRole("row", { name: "out.tar" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    await waitFor(() => expect(d.callsOf("startTransfer")).toHaveLength(1));
    expect(d.callsOf("startTransfer")[0]).toMatchObject({ dstMachine: "", dstPath: "~/Downloads/out.tar", srcPath: "/home/dev/inbox/out.tar" });
    await waitFor(() => expect(d.fs.exists("~/Downloads/out.tar")).toBe(true));
  });
});

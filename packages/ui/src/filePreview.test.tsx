import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReadFileRequest } from "@aven/protocol";
import { App } from "./App.js";
import type { CodeEditorProps } from "./editor/types.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { fixture } from "./test/fixtures.js";
import { switchMachine } from "./test/nav.js";
import { MAX_MEDIA_BYTES } from "./preview/kind.js";

// Monaco and pdf.js do not run in jsdom: stand-ins for their lazy chunks.
vi.mock("./editor/CodeEditor.js", () => ({
  default: ({ value, onChange }: CodeEditorProps) => <textarea aria-label="Editor" value={value} onChange={(e) => onChange(e.target.value)} />,
}));
vi.mock("./preview/PdfView.js", () => ({
  default: ({ data, name }: { data: Uint8Array; name: string }) => <div role="document" aria-label={`${name}, PDF`} data-bytes={data.length} />,
}));

const blobs = new Map<string, Blob>();
beforeAll(() => {
  let n = 0;
  URL.createObjectURL = (b: Blob | MediaSource) => {
    const u = `blob:test/${++n}`;
    blobs.set(u, b as Blob);
    return u;
  };
  URL.revokeObjectURL = (u: string) => void blobs.delete(u);
});

const REPO = "/home/dev/src/aven";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.fs.put(`${REPO}/README.md`, "# Aven\n");
  d.addProject({ path: REPO });
  return d;
}

function start(d: FakeDaemon, host: { open: (p: string) => Promise<string>; reveal: (p: string) => void } | undefined, openExternal?: (u: string) => void) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} hostFiles={host} openExternal={openExternal} />);
}

const sidebar = () => document.querySelector(".sidebar") as HTMLElement;
const panel = () => screen.getByRole("complementary", { name: "Worktree details" });
const tree = () => within(panel()).findByRole("tree", { name: "Worktree files" });
const row = async (name: string) => (await within(await tree()).findByRole("treeitem", { name: new RegExp(`^${name.replace(/\./g, "\\.")}(,|$)`) })).querySelector(".tree-row") as HTMLElement;
const openFile = async (name: string) => fireEvent.click(await row(name));
const viewer = (name: string) => screen.findByRole("region", { name: `File ${name}` });

async function openRepo() {
  fireEvent.click(await within(sidebar()).findByText("main"));
  await row("README.md");
}

describe("file preview by type", () => {
  it("shows images, uppercase extensions included, from a blob URL with Fit and 100%", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/ICON.PNG`, fixture("icon-512.png"));
    start(d, undefined);
    await openRepo();
    await openFile("ICON.PNG");
    const v = await viewer("ICON.PNG");
    const img = (await within(v).findByRole("img", { name: "ICON.PNG" })) as HTMLImageElement;
    expect(img.src).toMatch(/^blob:/);
    expect(blobs.get(img.getAttribute("src")!)?.type).toBe("image/png");
    expect(within(v).getByRole("button", { name: "Fit" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(v).getByRole("button", { name: "100%" }));
    expect(v.querySelector(".image-stage.actual")).toBeTruthy();
    expect(within(v).getByText("3.7 KB")).toBeTruthy();
  });

  it("draws SVG through <img>, never inline, with Source to edit its text", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/logo.svg`, fixture("logo.svg"));
    start(d, undefined);
    await openRepo();
    await openFile("logo.svg");
    const v = await viewer("logo.svg");
    const img = (await within(v).findByRole("img", { name: "logo.svg" })) as HTMLImageElement;
    expect(blobs.get(img.getAttribute("src")!)?.type).toBe("image/svg+xml");
    expect(v.querySelector("svg script, script")).toBeNull();
    fireEvent.click(within(v).getByRole("button", { name: "Source" }));
    expect(((await within(v).findByLabelText("Editor")) as HTMLTextAreaElement).value).toContain("<svg");
  });

  it("opens text files with no known extension as text", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/Makefile`, "build:\n\tgo build ./...\n");
    d.fs.put(`${REPO}/.env.example`, "AVEN_HOME=~/.aven\n");
    d.fs.put(`${REPO}/LICENSE`, "Apache License\n");
    start(d, undefined);
    await openRepo();
    for (const [n, t] of [["Makefile", "go build"], [".env.example", "AVEN_HOME"], ["LICENSE", "Apache"]] as const) {
      await openFile(n);
      const v = await viewer(n);
      expect(((await within(v).findByLabelText("Editor")) as HTMLTextAreaElement).value).toContain(t);
    }
  });

  it("shows CSV as a table with its header row, and its text with Source", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/usage.csv`, fixture("usage.csv"));
    start(d, undefined);
    await openRepo();
    await openFile("usage.csv");
    const v = await viewer("usage.csv");
    const grid = await within(v).findByRole("region", { name: "usage.csv as a table" });
    expect(within(grid).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Row", "region", "month", "agents", "hours", "notes"]);
    expect(within(grid).getByText('quoted, with a comma and "quotes"')).toBeTruthy();
    fireEvent.click(within(v).getByRole("button", { name: "Source" }));
    expect(await within(v).findByLabelText("Editor")).toBeTruthy();
  });

  it("plays audio from a blob URL, and hands PDFs to the PDF view", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/tone.wav`, fixture("tone.wav"));
    d.fs.put(`${REPO}/guide.pdf`, fixture("guide.pdf"));
    start(d, undefined);
    await openRepo();
    await openFile("tone.wav");
    const audio = (await within(await viewer("tone.wav")).findByLabelText("tone.wav")) as HTMLAudioElement;
    expect(audio.tagName).toBe("AUDIO");
    expect(blobs.get(audio.getAttribute("src")!)?.type).toBe("audio/wav");
    await openFile("guide.pdf");
    const pdf = await within(await viewer("guide.pdf")).findByRole("document", { name: "guide.pdf, PDF" });
    expect(Number(pdf.dataset.bytes)).toBe(fixture("guide.pdf").length);
  });

  it("renders Word files sanitized, with links through the app's link handler and images inline", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/report.docx`, fixture("report.docx"));
    d.fs.put(`${REPO}/report-macros.docm`, fixture("report-macros.docm"));
    d.fs.put(`${REPO}/locked.docx`, fixture("locked.docx"));
    const opened: string[] = [];
    start(d, undefined, (u) => void opened.push(u));
    await openRepo();
    await openFile("report.docx");
    let v = await viewer("report.docx");
    const h1 = await within(v).findByRole("heading", { level: 1 }, { timeout: 10_000 });
    expect(h1.textContent).toBe("Quarterly report");
    const article = v.querySelector("article.office-doc")!;
    expect(article.querySelector("table")?.textContent).toContain("us-east");
    expect(article.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    fireEvent.click(within(v).getByRole("link", { name: "the dashboard" }));
    expect(opened).toEqual(["https://example.com/dashboard"]);

    await openFile("report-macros.docm");
    v = await viewer("report-macros.docm");
    expect(await within(v).findByText("Contains macros; they don't run here.")).toBeTruthy();

    await openFile("locked.docx");
    v = await viewer("locked.docx");
    expect(await within(v).findByText(/password-protected/)).toBeTruthy();
    expect(within(v).getAllByRole("button", { name: "Download" }).length).toBeGreaterThan(0);
  });

  it("shows workbooks as sheets of computed values, and presentations as an outline", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/budget.xlsm`, fixture("budget-macros.xlsm"));
    d.fs.put(`${REPO}/budget.ods`, fixture("budget.ods"));
    d.fs.put(`${REPO}/roadmap.pptx`, fixture("roadmap.pptx"));
    start(d, undefined);
    await openRepo();
    await openFile("budget.xlsm");
    let v = await viewer("budget.xlsm");
    const grid = await within(v).findByRole("region", { name: "budget.xlsm, sheet Budget" }, { timeout: 10_000 });
    expect(within(v).getByText("Contains macros; they don't run here.")).toBeTruthy();
    expect(within(grid).getByText("Part 2")).toBeTruthy();
    // D3 is =B3*C3: the stored value, formatted, never the formula.
    expect(within(grid).getByText("15.00")).toBeTruthy();
    expect(grid.textContent).not.toContain("B3*C3");
    const tabs = within(v).getByRole("tablist", { name: "Sheets" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "Owners" }));
    expect(await within(v).findByText("Linh")).toBeTruthy();

    await openFile("budget.ods");
    v = await viewer("budget.ods");
    expect(await within(v).findByText("Part 30", undefined, { timeout: 10_000 })).toBeTruthy();

    await openFile("roadmap.pptx");
    v = await viewer("roadmap.pptx");
    expect(await within(v).findByText(/^Outline only/)).toBeTruthy();
    expect((await within(v).findAllByRole("heading", { level: 3 })).map((h) => h.textContent)).toEqual(["Aven roadmap", "Remote machines", "Questions"]);
    expect(within(v).getByText("Open with the release date.")).toBeTruthy();
  });

  it("gives other binaries a notice; on the desktop a host file opens with the system, never a program", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/Inter.woff2`, fixture("Inter.woff2"));
    d.fs.put(`${REPO}/avend`, fixture("avend"));
    const calls: string[] = [];
    start(d, { open: async (p) => (calls.push(`open ${p}`), ""), reveal: (p) => void calls.push(`reveal ${p}`) });
    await openRepo();
    await openFile("Inter.woff2");
    let v = await viewer("Inter.woff2");
    expect(await within(v).findByText(/WOFF2 font · 64 B/)).toBeTruthy();
    // Named binary: no read at all.
    expect((d.callsOf("readFile") as ReadFileRequest[]).some((r) => r.path.endsWith("Inter.woff2"))).toBe(false);
    fireEvent.click(within(v).getByRole("button", { name: "Open with system app" }));
    fireEvent.click(within(v).getByRole("button", { name: /^Show in/ }));
    await waitFor(() => expect(calls).toEqual([`open ${REPO}/Inter.woff2`, `reveal ${REPO}/Inter.woff2`]));

    await openFile("avend");
    v = await viewer("avend");
    expect(await within(v).findByText(/ELF program/)).toBeTruthy();
    expect(within(v).queryByRole("button", { name: "Open with system app" })).toBeNull();
    expect(within(v).getByRole("button", { name: /^Show in/ })).toBeTruthy();
    // Unknown name: the first 8 KiB told its type; the rest was never read.
    expect((d.callsOf("readFile") as ReadFileRequest[]).filter((r) => r.path.endsWith("/avend")).map((r) => r.length)).toEqual([8192]);
  });

  it("refuses images past the media limit with a notice that names it", async () => {
    const d = seeded();
    d.fs.put(`${REPO}/huge.png`, new Uint8Array(MAX_MEDIA_BYTES + 1));
    start(d, undefined);
    await openRepo();
    await openFile("huge.png");
    const v = await viewer("huge.png");
    expect(await within(v).findByText("Too large to open here (the limit for this type is 50 MB).")).toBeTruthy();
    expect((d.callsOf("readFile") as ReadFileRequest[]).some((r) => r.path.endsWith("huge.png"))).toBe(false);
  });

  it("shows an image on a remote machine, with no system buttons there", async () => {
    const d = seeded();
    const remote = new FakeDaemon({ hostname: "build-01" });
    remote.fs.put("/home/dev/proj/README.md", "remote\n");
    remote.fs.put("/home/dev/proj/icon.png", fixture("icon-512.png"));
    remote.addProject({ path: "/home/dev/proj" });
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    start(d, { open: async () => "", reveal: () => {} });
    await switchMachine("build-01");
    fireEvent.click(await within(sidebar()).findByText("main"));
    await openFile("icon.png");
    const v = await viewer("icon.png");
    expect(((await within(v).findByRole("img", { name: "icon.png" })) as HTMLImageElement).src).toMatch(/^blob:/);
    expect(within(v).queryByRole("button", { name: "Open with system app" })).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { FileEntrySchema, SessionSchema, type AvenClient } from "@aven/protocol";
import { setSetting } from "./settings.js";
import { TerminalPane } from "./TerminalPane.js";
import { PASTE_MAX_BYTES, pasteStamp, pasteText, shellQuote, TerminalEnvContext, type TerminalEnv } from "./terminalPaste.js";

const HOME = "/home/dev";

/** A client for one remote machine: records file writes and what the terminal sends. */
function fakeClient(machine = "mch_1") {
  const sent: string[] = [];
  let output: ((o: { data: Uint8Array; seq: bigint; exited: boolean; exitCode: number }) => void) | null = null;
  const files = new Map<string, { data: Uint8Array; mode: number }>();
  const c = {
    machine,
    attachSession: vi.fn((_id: string, _seq: bigint, cb: typeof output) => {
      output = cb;
      return { cancel: () => {}, done: new Promise(() => {}) };
    }),
    resizeSession: vi.fn(async () => {}),
    writeSession: vi.fn(async (_id: string, d: Uint8Array) => void sent.push(new TextDecoder().decode(d))),
    makeDir: vi.fn(async (_path: string, _parents?: boolean, _mode?: number) => {}),
    writeFile: vi.fn(async (req: { path: string; data: Uint8Array; offset: bigint; mode: number }) => {
      const path = req.path.replace(/^~/, HOME);
      const prev = files.get(path)?.data ?? new Uint8Array();
      const next = new Uint8Array(Math.max(prev.length, Number(req.offset) + req.data.length));
      if (req.offset > 0n) next.set(prev);
      next.set(req.data, Number(req.offset));
      files.set(path, { data: next, mode: req.mode });
      return create(FileEntrySchema, { path, size: BigInt(next.length) });
    }),
    deletePath: vi.fn(async () => {}),
  };
  return {
    client: c as unknown as AvenClient,
    c,
    files,
    sent,
    /** Program output, as if the daemon sent it. */
    emit: (text: string) => output?.({ data: new TextEncoder().encode(text), seq: 1n, exited: false, exitCode: 0 }),
  };
}

function setup(env: TerminalEnv = {}, machine = "mch_1") {
  const f = fakeClient(machine);
  const toast = vi.fn();
  const session = create(SessionSchema, { id: "ses-1", title: "claude", cols: 80, rows: 24 });
  const r = render(
    <TerminalEnvContext.Provider value={{ toast, machineLabel: (id) => (id ? "devbox" : "laptop"), ...env }}>
      <TerminalPane client={f.client} session={session} visible onClose={() => {}} />
    </TerminalEnvContext.Provider>,
  );
  const host = r.container.querySelector<HTMLElement>(".terminal-host")!;
  const pane = r.container.querySelector<HTMLElement>(".terminal-pane")!;
  // xterm's textarea: where the browser fires paste events.
  const input = r.container.querySelector<HTMLElement>("textarea")!;
  return { ...f, toast, host, pane, input, ...r };
}

function png(name = "image.png", size = 3): File {
  return new File([new Uint8Array(size).fill(7)], name, { type: "image/png" });
}

function pasteEvent(el: HTMLElement, data: { text?: string; files?: File[] }) {
  fireEvent.paste(el, { clipboardData: { getData: (t: string) => (t === "text/plain" ? (data.text ?? "") : ""), files: data.files ?? [], types: [] } });
}

const pasteRe = /^\/home\/dev\/\.cache\/aven\/paste\/\d{8}-\d{6}-[0-9a-f]{4}\.png $/;

describe("paste helpers", () => {
  it("names a paste by local time and 4 hex digits", () => {
    expect(pasteStamp(new Date(2026, 11, 9, 7, 5, 3), () => 0.5)).toBe("20261209-070503-8000");
    expect(pasteStamp(new Date(2026, 0, 1, 0, 0, 0), () => 0)).toBe("20260101-000000-0000");
  });

  it("quotes paths that a shell would split", () => {
    expect(shellQuote("/home/dev/.cache/aven/paste/a.png")).toBe("/home/dev/.cache/aven/paste/a.png");
    expect(shellQuote("/home/dev/My shot.png")).toBe("'/home/dev/My shot.png'");
    expect(shellQuote("/tmp/it's.png")).toBe(`'/tmp/it'\\''s.png'`);
    expect(pasteText(["/a b", "/c"])).toBe("'/a b' /c ");
  });

  it("strips paste markers and control keys from a path's name", () => {
    expect(pasteText(["/tmp/x\x1b[201~\rrm -rf ~\x07.png"])).toBe("'/tmp/xrm -rf ~.png' ");
  });
});

describe("terminal image paste", () => {
  it("uploads a pasted image to the session's machine and pastes its path", async () => {
    const t = setup();
    pasteEvent(t.input, { files: [png()] });
    await waitFor(() => expect(t.sent.join("")).toMatch(pasteRe));
    expect(t.c.makeDir).toHaveBeenCalledWith("~/.cache/aven/paste", true, 0o700);
    const [path, file] = [...t.files][0]!;
    expect(file.mode).toBe(0o600);
    expect(file.data).toEqual(new Uint8Array(3).fill(7));
    expect(t.sent.join("")).toBe(`${path} `);
    expect(t.toast).toHaveBeenCalledWith({ text: `Image uploaded to devbox: ${path}`, bad: false });
  });

  it("pastes as a bracketed paste when the program asked for one", async () => {
    const t = setup();
    act(() => t.emit("\x1b[?2004h"));
    await new Promise((r) => setTimeout(r, 30));
    pasteEvent(t.input, { files: [png()] });
    await waitFor(() => expect(t.sent.join("")).toMatch(/^\x1b\[200~\/home\/dev\/\.cache\/aven\/paste\/\S+\.png \x1b\[201~$/));
  });

  it("leaves a text paste alone", async () => {
    const t = setup();
    pasteEvent(t.input, { text: "echo hi", files: [png()] });
    await waitFor(() => expect(t.sent.join("")).toBe("echo hi"));
    expect(t.c.writeFile).not.toHaveBeenCalled();
  });

  it("drops two files under their own names, as two words", async () => {
    const t = setup();
    const a = new File(["aa"], "shot one.png", { type: "image/png" });
    const b = new File(["bbb"], "notes.txt", { type: "text/plain" });
    fireEvent.dragOver(t.pane, { dataTransfer: { types: ["Files"], dropEffect: "none" } });
    expect(t.pane.hasAttribute("data-drop")).toBe(true);
    fireEvent.drop(t.pane, { dataTransfer: { types: ["Files"], files: [a, b] } });
    await waitFor(() => expect(t.sent.join("")).not.toBe(""));
    const paths = [...t.files.keys()];
    expect(paths).toHaveLength(2);
    expect(paths[0]).toMatch(/^\/home\/dev\/\.cache\/aven\/paste\/\d{8}-\d{6}-[0-9a-f]{4}\/shot one\.png$/);
    expect(paths[1]).toBe(`${paths[0]!.slice(0, paths[0]!.lastIndexOf("/"))}/notes.txt`);
    expect(t.sent.join("")).toBe(`'${paths[0]}' ${paths[1]} `);
    expect(t.c.makeDir).toHaveBeenLastCalledWith(expect.stringMatching(/^~\/\.cache\/aven\/paste\/\d{8}-\d{6}-[0-9a-f]{4}$/), false, 0o700);
    expect(t.toast).toHaveBeenCalledWith({ text: expect.stringMatching(/^2 files uploaded to devbox: \/home\/dev\/\.cache\/aven\/paste\//), bad: false });
    expect(t.pane.hasAttribute("data-drop")).toBe(false);
  });

  it("pastes a dropped file's own path in a host session on the desktop", async () => {
    const t = setup({ hostPathForFile: (f) => `/Users/me/Desktop/${f.name}` }, "");
    fireEvent.drop(t.pane, { dataTransfer: { types: ["Files"], files: [png("Screen Shot.png")] } });
    await waitFor(() => expect(t.sent.join("")).toBe("'/Users/me/Desktop/Screen Shot.png' "));
    expect(t.c.writeFile).not.toHaveBeenCalled();
  });

  it("refuses a file over 20 MB with a toast", async () => {
    const t = setup();
    const big = png("huge.png");
    Object.defineProperty(big, "size", { value: PASTE_MAX_BYTES + 1 });
    fireEvent.drop(t.pane, { dataTransfer: { types: ["Files"], files: [big] } });
    await waitFor(() => expect(t.toast).toHaveBeenCalledWith({ text: "huge.png is 20.0 MB, over the 20 MB limit for pasting: not uploaded", bad: true }));
    expect(t.c.writeFile).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
  });

  it("shows the daemon's error and pastes nothing", async () => {
    const t = setup();
    t.c.writeFile.mockRejectedValueOnce(new Error("disk full"));
    pasteEvent(t.input, { files: [png()] });
    await waitFor(() => expect(t.toast).toHaveBeenCalledWith({ text: "Could not upload the image to devbox: disk full", bad: true }));
    expect(t.sent).toEqual([]);
  });

  it("shows progress while uploading and cancels", async () => {
    const t = setup();
    let release!: () => void;
    t.c.writeFile.mockImplementationOnce(() => new Promise((_, rej) => (release = () => rej(new Error("closed")))));
    pasteEvent(t.input, { files: [png()] });
    expect((await screen.findByRole("status")).textContent).toBe("Uploading image to devbox… 0 B of 3 B");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    release();
    await waitFor(() => expect(t.toast).toHaveBeenCalledWith({ text: "Upload cancelled", bad: false }));
    expect(t.c.deletePath).toHaveBeenCalledWith(expect.stringMatching(/^~\/\.cache\/aven\/paste\/.+\.png$/), false);
    expect(screen.queryByRole("status")).toBeNull();
    expect(t.sent).toEqual([]);
  });

  it("does nothing with images when the setting is off", async () => {
    setSetting("terminalPasteImages", false);
    const t = setup({ readClipboardImage: async () => Uint8Array.from([1]) });
    pasteEvent(t.input, { files: [png()] });
    fireEvent.drop(t.pane, { dataTransfer: { types: ["Files"], files: [png()] } });
    fireEvent.keyDown(t.container.querySelector("textarea")!, { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
    // xterm sends the (empty) text of a paste with no text, as it always has.
    await waitFor(() => expect(t.sent.filter(Boolean)).toEqual(["\x16"]));
    expect(t.c.makeDir).not.toHaveBeenCalled();
  });

  it("reads the desktop clipboard on Ctrl+V, and sends ^V when it has no image", async () => {
    let img: Uint8Array | null = Uint8Array.from([9, 9]);
    const t = setup({ readClipboardImage: async () => img });
    const ta = t.container.querySelector("textarea")!;
    fireEvent.keyDown(ta, { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
    await waitFor(() => expect(t.sent.join("")).toMatch(pasteRe));
    expect([...t.files.values()][0]!.data).toEqual(Uint8Array.from([9, 9]));
    img = null;
    t.sent.length = 0;
    fireEvent.keyDown(ta, { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
    await waitFor(() => expect(t.sent).toEqual(["\x16"]));
  });

  it("offers Paste image in the context menu when the clipboard has one", async () => {
    const t = setup({ clipboardHasImage: async () => true, readClipboardImage: async () => Uint8Array.from([5]) });
    fireEvent.contextMenu(t.host, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Paste image" }));
    await waitFor(() => expect(t.sent.join("")).toMatch(pasteRe));
  });

  it("has no Paste image item when the clipboard has no image", async () => {
    const t = setup({ clipboardHasImage: async () => false, readClipboardImage: async () => null });
    fireEvent.contextMenu(t.host, { clientX: 10, clientY: 10 });
    await screen.findByRole("menuitem", { name: "Paste" });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole("menuitem", { name: "Paste image" })).toBeNull();
  });
});

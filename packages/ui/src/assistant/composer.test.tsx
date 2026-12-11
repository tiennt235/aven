import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChecksState, type AssistantSendRequest } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { sidebar } from "../test/nav.js";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.345" }]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  return { d, p, login };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  return render(<App connection={conn} />);
}

const panel = () => within(screen.getByRole("complementary", { name: "Aven assistant" }));
const composer = () => panel().getByRole("textbox", { name: "Message Aven" }) as HTMLTextAreaElement;
const sends = (d: FakeDaemon) => d.callsOf("assistantSend") as AssistantSendRequest[];
const picker = () => panel().queryByRole("listbox", { name: "Mention" });
const options = () => within(picker()!).getAllByRole("option");
const activeOption = () => options().find((o) => o.getAttribute("aria-selected") === "true");

/** Types value with the caret at its end, as a keyboard would. */
function type(value: string) {
  const el = composer();
  fireEvent.change(el, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
}

async function openPanel() {
  await within(sidebar()).findByText("fix-login");
  fireEvent.click(within(sidebar()).getByRole("button", { name: /^Ask Aven/ }));
  await waitFor(() => expect(screen.getByRole("complementary", { name: "Aven assistant" })).toBeTruthy());
}

let urls = 0;
beforeEach(() => {
  URL.createObjectURL = () => `blob:test/${++urls}`;
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  urls = 0;
});

describe("Ask Aven mentions", () => {
  it("opens the picker on @, filters as you type, moves with the arrows and picks with Enter", async () => {
    const { d, login } = seeded();
    d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.WORKING });
    d.setPr(login.id, { number: 12, title: "Fix login", checksState: ChecksState.FAILURE, checksFailed: 1, checksTotal: 2, unfinishedOrFailedChecks: [{ name: "test", state: "FAILURE" }] });
    start(d);
    await openPanel();

    type("why @");
    await waitFor(() => expect(picker()).not.toBeNull());
    // Sections by type, in order.
    const heads = [...picker()!.querySelectorAll(".asst-mentions-head")].map((h) => h.textContent);
    expect(heads).toEqual(["Agents and terminals", "Worktrees and projects", "Pull requests and checks", "Machines"]);
    expect(options().map((o) => o.querySelector(".asst-mention-label")?.textContent)).toEqual(["Claude Code · fix-login", "fix-login", "main", "aven", "#12", "test (#12)", "laptop"]);
    expect(composer().getAttribute("aria-activedescendant")).toBe(activeOption()!.id);

    type("why @fix");
    await waitFor(() => expect(options().map((o) => o.querySelector(".asst-mention-label")?.textContent)).toEqual(["Claude Code · fix-login", "fix-login", "#12"]));
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    expect(activeOption()!.textContent).toContain("fix-login");
    fireEvent.keyDown(composer(), { key: "ArrowUp" });
    fireEvent.keyDown(composer(), { key: "ArrowUp" });
    expect(activeOption()!.textContent).toContain("#12");
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect(composer().value).toBe("why @fix-login ");
    expect(picker()).toBeNull();
    // Drawn as a chip behind the text.
    expect(panel().getByText("@fix-login", { selector: "mark.asst-mention" })).toBeTruthy();
    // Nothing was sent by that Enter.
    expect(sends(d)).toHaveLength(0);

    // Tab picks too.
    type("why @fix-login and @lap");
    await waitFor(() => expect(picker()).not.toBeNull());
    fireEvent.keyDown(composer(), { key: "Tab" });
    expect(composer().value).toBe("why @fix-login and @laptop ");

    // Send: the mentions go as references.
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    const req = sends(d)[0]!;
    expect(req.text).toBe("why @fix-login and @laptop");
    expect(req.references.map((r) => [r.kind, r.id, r.machineId, r.label])).toEqual([
      ["worktree", login.id, "", "fix-login"],
      ["machine", "", "", "laptop"],
    ]);
    // The bubble shows them as inline chips.
    const bubble = await waitFor(() => panel().getByText("@fix-login", { selector: ".asst-bubble .asst-mention" }));
    expect(bubble.closest(".asst-bubble")!.textContent).toBe("why @fix-login and @laptop");
  });

  it("Escape closes only the picker, and that @ stays closed", async () => {
    const { d } = seeded();
    start(d);
    await openPanel();
    type("@");
    await waitFor(() => expect(picker()).not.toBeNull());
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(picker()).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Aven assistant" })).not.toBeNull();
    type("@a");
    expect(picker()).toBeNull();
    // A new @ opens it again.
    type("@a @");
    await waitFor(() => expect(picker()).not.toBeNull());
    // Escape with the picker closed closes the panel.
    fireEvent.keyDown(composer(), { key: "Escape" });
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Aven assistant" })).toBeNull();
  });

  it("removes a mention chip whole with Backspace, and a partial edit drops it too", async () => {
    const { d } = seeded();
    start(d);
    await openPanel();
    type("see @fix");
    await waitFor(() => expect(picker()).not.toBeNull());
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect(composer().value).toBe("see @fix-login ");
    // Backspace after the space eats the space (the textarea's own); at the chip's end it takes the chip.
    composer().setSelectionRange(14, 14);
    fireEvent.keyDown(composer(), { key: "Backspace" });
    expect(composer().value).toBe("see  ");
    expect(panel().queryByText("@fix-login", { selector: "mark" })).toBeNull();

    // On a phone the delete arrives as an input without a keydown: the rest of the chip goes too.
    type("see @fix");
    await waitFor(() => expect(picker()).not.toBeNull());
    fireEvent.keyDown(composer(), { key: "ArrowDown" });
    fireEvent.keyDown(composer(), { key: "Enter" });
    fireEvent.change(composer(), { target: { value: "see @fix-logi ", selectionStart: 13, selectionEnd: 13 } });
    expect(composer().value).toBe("see  ");
    fireEvent.change(composer(), { target: { value: "see it", selectionStart: 6, selectionEnd: 6 } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    expect(sends(d)[0]!.references).toEqual([]);
  });

  it("lists the current worktree's files from the daemon, fuzzy matched", async () => {
    const { d, login } = seeded();
    d.fs.write("/w/fix-login/src/auth/login.ts", new TextEncoder().encode("export {}"), 0, true, true, 0);
    d.fs.write("/w/fix-login/README.md", new TextEncoder().encode("# hi"), 0, true, true, 0);
    start(d);
    await openPanel();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    type("@login.t");
    const row = await waitFor(() => {
      const r = options().find((o) => o.textContent?.includes("login.ts"));
      expect(r).toBeTruthy();
      return r!;
    });
    expect(row.textContent).toContain("src/auth");
    expect([...picker()!.querySelectorAll(".asst-mentions-head")].map((h) => h.textContent)).toContain("Files");
    fireEvent.click(row);
    expect(composer().value).toBe("@login.ts ");
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    expect(sends(d)[0]!.references.map((r) => [r.kind, r.id, r.path])).toEqual([["file", login.id, "src/auth/login.ts"]]);
  });

  it("takes a pasted image and a dropped text file as chips, refuses the rest, and sends them", async () => {
    const { d } = seeded();
    start(d);
    await openPanel();
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    fireEvent.paste(composer(), { clipboardData: { files: [png], types: ["Files"] } });
    await panel().findByText("shot.png");
    const form = composer().closest("form")!;
    const notes = new File(["retry budget: 3"], "notes.md", { type: "text/markdown" });
    const bin = new File([new Uint8Array([0, 1, 2])], "core.bin", { type: "application/octet-stream" });
    fireEvent.drop(form, { dataTransfer: { files: [notes, bin], types: ["Files"] } });
    await panel().findByText("notes.md");
    expect(panel().getByRole("status").textContent).toBe("core.bin is not a text file or an image, so it cannot be attached.");
    // Remove one, send with no text: the attachments alone make a message.
    type("");
    fireEvent.click(panel().getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    const req = sends(d)[0]!;
    expect(req.text).toBe("");
    expect(req.images.map((i) => [i.name, i.mediaType, [...i.data]])).toEqual([["shot.png", "image/png", [0x89, 0x50, 0x4e, 0x47]]]);
    expect(req.references.map((r) => [r.kind, r.label, r.text])).toEqual([["file", "notes.md", "retry budget: 3"]]);
    // The bubble lists them as chips; the composer is empty again.
    await waitFor(() => expect(panel().getAllByText("shot.png").length).toBe(1));
    expect(panel().getByLabelText("Attached").textContent).toContain("notes.md");
    expect(panel().queryByRole("group", { name: "Sent with your message" })?.textContent ?? "").not.toContain("notes.md");
  });

  it("shows the daemon's notes on sent attachments", async () => {
    const { d } = seeded();
    d.assistant.refNote = (r) => (r.label === "notes.md" ? "trimmed: first 16 KiB of 40 KiB" : "");
    start(d);
    await openPanel();
    fireEvent.drop(composer().closest("form")!, { dataTransfer: { files: [new File(["x"], "notes.md", { type: "text/markdown" })], types: ["Files"] } });
    await panel().findByText("notes.md");
    type("read it");
    fireEvent.keyDown(composer(), { key: "Enter" });
    const chip = await waitFor(() => {
      const c = panel().getByLabelText("Attached").querySelector(".asst-chip.warn");
      expect(c).toBeTruthy();
      return c!;
    });
    expect(chip.getAttribute("title")).toBe("notes.md: trimmed: first 16 KiB of 40 KiB");
    expect(chip.textContent).toContain("trimmed");
  });

  it("Ask Aven about this: right-click selected terminal text opens Ask Aven with it quoted and the terminal attached", async () => {
    const { d, login } = seeded();
    const s = d.addSession({ worktreeId: login.id }, "$ go test ./...\r\nFAIL cache_test.go:41 stale entry\r\n$ ");
    start(d);
    await within(sidebar()).findByText("fix-login");
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    const host = await waitFor(() => {
      const el = document.querySelector(".terminal-pane:not([hidden]) .terminal-host") as HTMLElement;
      expect(el?.textContent).toContain("stale entry");
      return el;
    });
    fireEvent.contextMenu(host, { clientX: 200, clientY: 200 });
    let menu = await screen.findByRole("menu", { name: "Terminal" });
    expect((within(menu).getByRole("menuitem", { name: "Ask Aven about this" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select all" }));
    fireEvent.contextMenu(host, { clientX: 200, clientY: 200 });
    menu = await screen.findByRole("menu", { name: "Terminal" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Ask Aven about this" }));

    const chips = await waitFor(() => panel().getByRole("group", { name: "Sent with your message" }));
    expect(within(chips).getByText(/^Selection \(\d+ lines?\)$/)).toBeTruthy();
    expect(within(chips).getByText(/· fix-login$/)).toBeTruthy();
    expect(document.activeElement).toBe(composer());
    type("why?");
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    const refs = sends(d)[0]!.references;
    expect(refs.map((r) => r.kind)).toEqual(["selection", "terminal"]);
    expect(refs[0]!.text).toContain("FAIL cache_test.go:41 stale entry");
    expect(refs[0]!.id).toBe(s.id);
    expect(refs[1]!.id).toBe(s.id);
    // The context chip of the place still goes along as the context.
    act(() => d.assistant.live()?.done());
  });
});

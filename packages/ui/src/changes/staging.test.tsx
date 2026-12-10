import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { sidebar } from "../test/nav.js";
import { resetCommitDrafts } from "./ChangesPanel.js";

const REPO = "/home/dev/src/aven";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.fs.put(`${REPO}/README.md`, "# Aven\n");
  const p = d.addProject({ path: REPO });
  const wt = [...d.worktrees.values()].find((w) => w.projectId === p.id)!;
  d.gitChanges.set(wt.id, {
    staged: [{ path: "README.md", status: "M", code: "M.", added: 1, removed: 0 }],
    unstaged: [{ path: "src/main.ts", status: "M", code: ".M", added: 1, removed: 1 }],
    untracked: [{ path: "notes.md", status: "?", code: "??", added: 3, removed: 0 }],
  });
  return { d, wt };
}

async function openChanges(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("main"));
  await screen.findByRole("tablist", { name: "Terminals" });
  const panel = screen.getByRole("complementary", { name: "Worktree details" });
  fireEvent.click(within(panel).getByRole("tab", { name: /^Changes/ }));
  const body = within(panel).getByRole("tabpanel");
  await within(body).findByText("1 staged · 1 unstaged · 1 untracked");
  return within(body);
}

const sections = (body: ReturnType<typeof within>) => body.getAllByRole("heading", { level: 3 }).map((h: HTMLElement) => h.textContent);
const lastCall = (d: FakeDaemon, call: string) => [...d.calls].reverse().find((c) => c.call === call)?.value as Record<string, unknown> | undefined;

afterEach(() => resetCommitDrafts());

describe("Changes tab: staging", () => {
  it("splits Staged from Changes and stages, unstages one file or a whole section", async () => {
    const { d, wt } = seeded();
    const body = await openChanges(d);
    expect(sections(body)).toEqual(["Staged1", "Changes2"]);

    fireEvent.click(body.getByRole("button", { name: "Stage src/main.ts" }));
    await waitFor(() => expect(sections(body)).toEqual(["Staged2", "Changes1"]));
    expect(lastCall(d, "gitStage")).toMatchObject({ worktreeId: wt.id, paths: ["src/main.ts"], all: false });

    fireEvent.click(body.getByRole("button", { name: "Unstage README.md" }));
    await waitFor(() => expect(sections(body)).toEqual(["Staged1", "Changes2"]));
    expect(lastCall(d, "gitUnstage")).toMatchObject({ paths: ["README.md"] });

    // Stage all names the listed paths, so conflicts are never marked resolved by it.
    fireEvent.click(body.getByRole("button", { name: "Stage all changes" }));
    await waitFor(() => expect(sections(body)).toEqual(["Staged3"]));
    expect(lastCall(d, "gitStage")).toMatchObject({ paths: ["README.md", "notes.md"], all: false });

    fireEvent.click(body.getByRole("button", { name: "Unstage all" }));
    await waitFor(() => expect(sections(body)).toEqual(["Changes3"]));
    expect(lastCall(d, "gitUnstage")).toMatchObject({ all: true });
  });

  it("discards only after the inline confirm, and deletes an untracked file only when asked", async () => {
    const { d } = seeded();
    const body = await openChanges(d);
    const discard = body.getByRole("button", { name: "Discard changes to src/main.ts" });
    fireEvent.click(discard);
    const confirm = body.getByRole("alertdialog", { name: "Confirm discard" });
    expect(confirm.textContent).toContain("Discard changes to main.ts? This can't be undone.");
    // Focus starts on Cancel; Escape cancels and hands focus back.
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(body.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(discard);
    expect(d.calls.some((c) => c.call === "gitDiscard")).toBe(false);

    fireEvent.click(discard);
    fireEvent.click(within(body.getByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(sections(body)).toEqual(["Staged1", "Changes1"]));
    expect(lastCall(d, "gitDiscard")).toMatchObject({ paths: ["src/main.ts"], deleteUntracked: false });

    fireEvent.click(body.getByRole("button", { name: "Delete notes.md" }));
    const del = body.getByRole("alertdialog", { name: "Confirm delete" });
    expect(del.textContent).toContain("Delete notes.md? It was never committed, so this can't be undone.");
    fireEvent.click(within(del).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(sections(body)).toEqual(["Staged1"]));
    expect(lastCall(d, "gitDiscard")).toMatchObject({ paths: ["notes.md"], deleteUntracked: true });
    // Staged rows have no Discard.
    expect(body.queryByRole("button", { name: /^Discard changes to README.md/ })).toBeNull();
  });

  it("shows a failed staging call inline", async () => {
    const { d } = seeded();
    const body = await openChanges(d);
    d.unimplemented.add("gitStage");
    fireEvent.click(body.getByRole("button", { name: "Stage notes.md" }));
    expect((await body.findByRole("alert")).textContent).toContain("Not available yet");
    fireEvent.click(body.getByRole("button", { name: "Dismiss" }));
    expect(body.queryByRole("alert")).toBeNull();
  });
});

describe("Changes tab: commit", () => {
  it("is disabled with an empty message or nothing staged, commits with Ctrl+Enter and clears", async () => {
    const { d } = seeded();
    const body = await openChanges(d);
    const msg = body.getByRole("textbox", { name: "Commit message" });
    const commit = body.getByRole("button", { name: "Commit" }) as HTMLButtonElement;
    expect(commit.disabled).toBe(true);
    fireEvent.change(msg, { target: { value: "Fix the README\n\nWith a body." } });
    expect(commit.disabled).toBe(false);
    expect(body.getByText(/1 staged · Ctrl\+Enter to commit/)).toBeTruthy();
    // Plain Enter is a new line, not a commit.
    fireEvent.keyDown(msg, { key: "Enter" });
    expect(d.commits).toEqual([]);
    fireEvent.keyDown(msg, { key: "Enter", ctrlKey: true });
    expect(await body.findByText("Committed 1111111: Fix the README")).toBeTruthy();
    expect(d.commits).toEqual(["Fix the README\n\nWith a body."]);
    expect((msg as HTMLTextAreaElement).value).toBe("");
    await waitFor(() => expect(sections(body)).toEqual(["Changes2"]));

    // Nothing staged: a message alone does not enable Commit.
    fireEvent.change(msg, { target: { value: "More" } });
    expect(commit.disabled).toBe(true);
    expect(body.getByText("Stage changes to commit them.")).toBeTruthy();
  });

  it("shows git's output when a hook refuses, and keeps the message", async () => {
    const { d } = seeded();
    d.commitError = "lint-staged: 2 problems in README.md\nhusky - pre-commit hook exited with code 1";
    const body = await openChanges(d);
    const msg = body.getByRole("textbox", { name: "Commit message" }) as HTMLTextAreaElement;
    fireEvent.change(msg, { target: { value: "Fix the README" } });
    fireEvent.click(body.getByRole("button", { name: "Commit" }));
    const alert = await body.findByRole("alert");
    expect(alert.textContent).toContain("Git did not commit:");
    expect(alert.querySelector("pre")!.textContent).toBe(d.commitError);
    expect(msg.value).toBe("Fix the README");
    expect(sections(body)).toEqual(["Staged1", "Changes2"]);

    d.commitError = null;
    fireEvent.click(body.getByRole("button", { name: "Commit" }));
    expect(await body.findByText("Committed 1111111: Fix the README")).toBeTruthy();
    expect(body.queryByRole("alert")).toBeNull();
  });

  it("keeps the draft when the tab changes", async () => {
    const { d } = seeded();
    const body = await openChanges(d);
    fireEvent.change(body.getByRole("textbox", { name: "Commit message" }), { target: { value: "Half written" } });
    const panel = screen.getByRole("complementary", { name: "Worktree details" });
    fireEvent.click(within(panel).getByRole("tab", { name: "Info" }));
    fireEvent.click(within(panel).getByRole("tab", { name: /^Changes/ }));
    expect(((await within(panel).findByRole("textbox", { name: "Commit message" })) as HTMLTextAreaElement).value).toBe("Half written");
  });
});

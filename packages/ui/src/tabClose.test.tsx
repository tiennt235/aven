import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { hiddenTabs } from "./hiddenTabs.js";
import { getSettings, setSetting } from "./settings.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const agent = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING });
  const shell = d.addSession({ worktreeId: wt.id, title: "zsh" });
  const old = d.addSession({ worktreeId: wt.id, title: "make", argv: ["make"] });
  d.exitSession(old.id, 2);
  return { d, wt, agent, shell, old };
}

async function openWorktree(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  return screen.findByRole("tablist", { name: "Terminals" });
}

const tabs = () => screen.getByRole("tablist", { name: "Terminals" });
const confirmDialog = () => screen.queryByRole("alertdialog", { name: /still running$/ });

describe("Worktree tab close", () => {
  it("gives every tab a × and closes an exited one without asking", async () => {
    const { d, old } = seeded();
    await openWorktree(d);
    for (const name of ["Close Claude Code", "Close zsh", "Close make"]) expect(within(tabs()).getByRole("button", { name })).toBeTruthy();

    fireEvent.click(within(tabs()).getByRole("button", { name: "Close make" }));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /make/ })).toBeNull());
    expect(confirmDialog()).toBeNull();
    expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: old.id, forget: true })]);
  });

  it("asks before stopping a running agent and stops it with stopAgent", async () => {
    const { d, agent } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close Claude Code" }));
    const dialog = confirmDialog()!;
    expect(screen.getByRole("alertdialog", { name: "Claude Code is still running" })).toBe(dialog);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Stop it ends the program.");
    expect(within(dialog).getByRole("checkbox", { name: "Don't ask again" })).toHaveProperty("checked", false);
    expect(dialog.textContent).toContain("You can change this in Settings › Terminal.");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(d.callsOf("stopAgent")).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: agent.id })]));
    // It exits, then is forgotten and its tab goes away.
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /Claude Code/ })).toBeNull());
    expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: agent.sessionId, forget: true })]);
  });

  it("stops a running shell with killSession(forget: false), showing stopping… until it exits", async () => {
    const { d, shell } = seeded();
    await openWorktree(d);
    // Keep the shell running after the kill call, to see the stopping state.
    const exitSession = d.exitSession.bind(d);
    d.exitSession = () => {};
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: shell.id, forget: false })]));
    const tab = within(tabs()).getByRole("tab", { name: /zsh/ });
    await waitFor(() => expect(tab.textContent).toContain("stopping…"));
    expect(within(tabs()).getByRole("button", { name: "Close zsh" })).toHaveProperty("disabled", true);

    act(() => exitSession(shell.id, 143));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /zsh/ })).toBeNull());
  });

  it("shows an error and keeps the tab when the stop fails", async () => {
    const { d } = seeded();
    d.unimplemented.add("stopAgent");
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close Claude Code" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(tabs().querySelector(".tab-error")?.textContent).toBeTruthy());
    const tab = within(tabs()).getByRole("tab", { name: /Claude Code/ });
    expect(tab.textContent).not.toContain("stopping");
  });

  it("Show all brings every hidden tab back", async () => {
    const { d, shell } = seeded();
    await openWorktree(d);
    for (const name of ["zsh", "Claude Code"]) {
      fireEvent.click(within(tabs()).getByRole("button", { name: `Close ${name}` }));
      fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Keep running in background" }));
      await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: new RegExp(name) })).toBeNull());
    }
    expect(hiddenTabs().has(shell.id)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "2 hidden tabs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Show all" }));
    await within(tabs()).findByRole("tab", { name: /zsh/ });
    await within(tabs()).findByRole("tab", { name: /Claude Code/ });
    expect(hiddenTabs().size).toBe(0);
    expect(screen.queryByRole("button", { name: /hidden tab/ })).toBeNull();
    expect(d.callsOf("killSession")).toEqual([]);
  });

  it("lists no Show all for a single hidden tab", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /zsh/ })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "1 hidden tab" }));
    expect(screen.queryByRole("menuitem", { name: "Show all" })).toBeNull();
  });

  it("keeps a running tab in the background, lists it under N hidden, and brings it back via Open", async () => {
    const { d, shell } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /zsh/ })).toBeNull());
    expect(hiddenTabs().has(shell.id)).toBe(true);
    expect(d.callsOf("killSession")).toEqual([]);

    // The chip's menu shows it again.
    fireEvent.click(screen.getByRole("button", { name: "1 hidden tab" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Show zsh/ }));
    await within(tabs()).findByRole("tab", { name: /zsh/ });
    expect(screen.queryByRole("button", { name: /hidden tab/ })).toBeNull();

    // Hide again, then open it from the palette (Home lists agents only): a tab again.
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /zsh/ })).toBeNull());
    // Ctrl+K belongs to the shell while a terminal has focus.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox", { name: "Search Aven" }), { target: { value: "zsh" } });
    await waitFor(() => expect(within(palette).getAllByRole("option")[0]!.textContent).toMatch(/^zsh · aven/));
    fireEvent.click(within(palette).getAllByRole("option")[0]!);
    const back = await within(await screen.findByRole("tablist", { name: "Terminals" })).findByRole("tab", { name: /zsh/ });
    expect(back.getAttribute("aria-selected")).toBe("true");
    expect(hiddenTabs().has(shell.id)).toBe(false);
  });

  it("cancels with Cancel or Escape, focus back on the tab", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    // Cancel ignores "Don't ask again".
    fireEvent.click(within(confirmDialog()!).getByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Cancel" }));
    expect(confirmDialog()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(tabs()).getByRole("tab", { name: /zsh/ })));
    expect(getSettings().closeRunningTab).toBe("ask");

    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    expect(document.activeElement).toBe(within(confirmDialog()!).getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(confirmDialog()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(tabs()).getByRole("tab", { name: /zsh/ })));
    expect(d.callsOf("killSession")).toEqual([]);
    expect(within(tabs()).getByRole("tab", { name: /zsh/ })).toBeTruthy();
  });

  it("keeps Tab inside the dialog", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    const dialog = confirmDialog()!;
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Close dialog" }));
  });

  it("Don't ask again with Stop it: later closes stop without asking", async () => {
    const { d, shell, agent } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close Claude Code" }));
    fireEvent.click(within(confirmDialog()!).getByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: agent.id })]));
    expect(getSettings().closeRunningTab).toBe("stop");
    expect(JSON.parse(localStorage.getItem("aven.settings")!)).toMatchObject({ closeRunningTab: "stop" });

    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    expect(confirmDialog()).toBeNull();
    await waitFor(() => expect(d.callsOf("killSession")).toContainEqual(expect.objectContaining({ sessionId: shell.id, forget: false })));
  });

  it("Don't ask again with Keep running: later closes hide without asking", async () => {
    const { d, shell, agent } = seeded();
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    fireEvent.click(within(confirmDialog()!).getByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(hiddenTabs().has(shell.id)).toBe(true));
    expect(getSettings().closeRunningTab).toBe("keep");

    fireEvent.click(within(tabs()).getByRole("button", { name: "Close Claude Code" }));
    expect(confirmDialog()).toBeNull();
    await waitFor(() => expect(hiddenTabs().has(agent.sessionId)).toBe(true));
    expect(d.callsOf("stopAgent")).toEqual([]);
    expect(d.callsOf("killSession")).toEqual([]);
  });

  it("stops without asking when Settings › Terminal says Stop it", async () => {
    const { d, shell } = seeded();
    setSetting("closeRunningTab", "stop");
    await openWorktree(d);
    fireEvent.click(within(tabs()).getByRole("button", { name: "Close zsh" }));
    expect(confirmDialog()).toBeNull();
    await waitFor(() => expect(d.callsOf("killSession")).toContainEqual(expect.objectContaining({ sessionId: shell.id, forget: false })));
    await waitFor(() => expect(within(tabs()).queryByRole("tab", { name: /zsh/ })).toBeNull());
  });

  it("closes with a middle-click like the ×", async () => {
    const { d, old } = seeded();
    await openWorktree(d);
    const zsh = within(tabs()).getByRole("tab", { name: /zsh/ });
    fireEvent(zsh, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(screen.getByRole("alertdialog", { name: "zsh is still running" })).toBeTruthy();
    fireEvent.click(within(confirmDialog()!).getByRole("button", { name: "Cancel" }));

    const make = within(tabs()).getByRole("tab", { name: /make/ });
    fireEvent(make, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    await waitFor(() => expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: old.id, forget: true })]));
  });
});

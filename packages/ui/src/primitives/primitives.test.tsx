import { act, fireEvent, render, screen } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { Plus } from "lucide-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { onOverlaysChange } from "../overlay.js";
import { Dialog } from "./Dialog.js";
import { IconButton } from "./IconButton.js";
import { ContextMenu, MenuButton, MenuItem, MenuSeparator, menuPoint } from "./Menu.js";
import { SearchInput } from "./SearchInput.js";
import { StatusBadge, StatusMark } from "./StatusBadge.js";
import { Tabs, panelProps } from "./Tabs.js";
import { EmptyState, ErrorState, LoadingState } from "./States.js";

function DialogHarness({ autofocus = false }: { autofocus?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      {open ? (
        <Dialog title="Rename" onClose={() => setOpen(false)}>
          <input aria-label="Name" />
          <input aria-label="Note" autoFocus={autofocus} />
          <button type="button">Save</button>
        </Dialog>
      ) : null}
    </>
  );
}

describe("Dialog", () => {
  it("focuses the first field, keeps Tab inside, closes on Escape and returns focus", () => {
    render(<DialogHarness />);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Rename" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));

    // Tab from the last control wraps to the first (the close button), Shift+Tab from the first wraps to the last.
    const save = screen.getByRole("button", { name: "Save" });
    const closeBtn = screen.getByRole("button", { name: "Close dialog" });
    save.focus();
    fireEvent.keyDown(save, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(save);

    fireEvent.keyDown(save, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("prefers an autofocus field and closes from the backdrop", () => {
    render(<DialogHarness autofocus />);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(screen.getByLabelText("Note"));
    fireEvent.mouseDown(document.querySelector(".modal-backdrop")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("registers as floating UI while open", () => {
    const changes = vi.fn();
    const off = onOverlaysChange(changes);
    render(<DialogHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(changes).toHaveBeenCalled();
    off();
  });
});

function MenuHarness({ onPick }: { onPick: (v: string) => void }) {
  return (
    <>
      <MenuButton label="Start agent" menuLabel="Agents">
        {(close) => (
          <>
            <MenuItem onClick={() => (onPick("claude"), close())}>Claude Code</MenuItem>
            <MenuItem disabled>Gemini</MenuItem>
            <MenuItem onClick={() => (onPick("codex"), close())}>Codex</MenuItem>
            <MenuSeparator />
            <MenuItem onClick={() => (onPick("profile"), close())}>Start with profile…</MenuItem>
          </>
        )}
      </MenuButton>
      <button type="button">Elsewhere</button>
    </>
  );
}

describe("MenuButton", () => {
  it("names the button by its label and moves through enabled items with the arrow keys", () => {
    const pick = vi.fn();
    render(<MenuHarness onPick={pick} />);
    const button = screen.getByRole("button", { name: "Start agent" });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const item = (name: string) => screen.getByRole("menuitem", { name });
    expect(document.activeElement).toBe(item("Claude Code"));

    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Codex")); // Gemini is disabled
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(item("Start with profile…"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Claude Code")); // wraps
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item("Start with profile…"));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(item("Claude Code"));

    fireEvent.click(item("Codex"));
    expect(pick).toHaveBeenCalledWith("codex");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("opens from the keyboard and closes on Escape, Tab and a click outside", () => {
    render(<MenuHarness onPick={() => {}} />);
    const button = screen.getByRole("button", { name: "Start agent" });
    button.focus();
    fireEvent.keyDown(button, { key: "ArrowDown" });
    expect(screen.getByRole("menu", { name: "Agents" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(button);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("registers the open menu as floating UI", () => {
    const changes = vi.fn();
    const off = onOverlaysChange(changes);
    render(<MenuHarness onPick={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    expect(changes).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(changes).toHaveBeenCalledTimes(2);
    off();
  });
});

describe("Tabs", () => {
  function TabsHarness() {
    const [tab, setTab] = useState<"a" | "b" | "c">("a");
    return (
      <>
        <Tabs label="Source" idPrefix="t" value={tab} onChange={setTab} items={[{ id: "a", label: "One" }, { id: "b", label: "Two" }, { id: "c", label: "Three" }]} />
        <div {...panelProps("t", tab)}>panel {tab}</div>
      </>
    );
  }

  it("keeps only the selected tab in the Tab order and selects with the arrow keys", () => {
    render(<TabsHarness />);
    const tab = (name: string) => screen.getByRole("tab", { name });
    expect(tab("One").tabIndex).toBe(0);
    expect(tab("Two").tabIndex).toBe(-1);
    tab("One").focus();
    fireEvent.keyDown(tab("One"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("Two"));
    expect(tab("Two").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Two" }).textContent).toBe("panel b");
    fireEvent.keyDown(tab("Two"), { key: "ArrowLeft" });
    fireEvent.keyDown(tab("One"), { key: "ArrowLeft" });
    expect(tab("Three").getAttribute("aria-selected")).toBe("true");
  });
});

describe("IconButton and Tooltip", () => {
  it("is named by its label and shows it as a tooltip on focus", () => {
    render(<IconButton icon={Plus} label="New shell" />);
    const b = screen.getByRole("button", { name: "New shell" });
    act(() => b.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("New shell");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows after a hover delay and hides on leave", () => {
    vi.useFakeTimers();
    render(<IconButton icon={Plus} label="Add project" />);
    const anchor = screen.getByRole("button", { name: "Add project" });
    fireEvent.mouseEnter(anchor);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => void vi.advanceTimersByTime(500));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.mouseLeave(anchor);
    expect(screen.queryByRole("tooltip")).toBeNull();
    vi.useRealTimers();
  });
});

describe("SearchInput", () => {
  it("clears with Escape and with its clear button", () => {
    function Harness() {
      const [q, setQ] = useState("");
      return <SearchInput label="Search" value={q} onChange={setQ} />;
    }
    render(<Harness />);
    const input = screen.getByRole("searchbox", { name: "Search" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "fix" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "pr" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
  });
});

describe("status and state blocks", () => {
  it("names a status by shape and text, not color alone", () => {
    render(
      <>
        <StatusMark status={AgentStatus.NEEDS_INPUT} label="claude-code: needs input" />
        <StatusBadge status={AgentStatus.ERROR} />
      </>,
    );
    expect(screen.getByRole("img", { name: "claude-code: needs input" }).className).toContain("agent-needs-input");
    expect(screen.getByText("error").closest(".status-badge")?.querySelector(".dot.agent-error")).toBeTruthy();
  });

  it("announces loading and errors", () => {
    const retry = vi.fn();
    render(
      <>
        <EmptyState title="No agents running">Start one.</EmptyState>
        <LoadingState />
        <ErrorState message="Daemon unreachable" onRetry={retry} />
      </>,
    );
    expect(screen.getByRole("status").textContent).toContain("Loading…");
    expect(screen.getByRole("alert").textContent).toContain("Daemon unreachable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });
});

function ContextHarness({ onCopy }: { onCopy: () => void }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button
        type="button"
        onContextMenu={(e) => {
          e.preventDefault();
          setAt(menuPoint(e));
        }}
      >
        notes.txt
      </button>
      <button type="button">elsewhere</button>
      {at ? (
        <ContextMenu x={at.x} y={at.y} label="notes.txt" onClose={() => setAt(null)}>
          <MenuItem onClick={() => (onCopy(), setAt(null))}>Copy path</MenuItem>
          <MenuItem disabled>Open</MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => setAt(null)}>Delete</MenuItem>
        </ContextMenu>
      ) : null}
    </>
  );
}

describe("ContextMenu", () => {
  const target = () => screen.getByRole("button", { name: "notes.txt" });
  const menu = () => screen.queryByRole("menu", { name: "notes.txt" });

  it("opens at the pointer with focus on the first item, moves with arrows, and gives focus back on Escape", () => {
    render(<ContextHarness onCopy={() => {}} />);
    target().focus();
    fireEvent.contextMenu(target(), { clientX: 40, clientY: 60 });
    const m = menu()!;
    expect(m.parentElement).toBe(document.body);
    expect(m.style.left).toBe("40px");
    expect(m.style.top).toBe("60px");
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    // Skips the disabled item.
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(target());
  });

  it("opens from the keyboard (Shift+F10) at the focused element, and closes on Tab and outside clicks", () => {
    const copy = vi.fn();
    render(<ContextHarness onCopy={copy} />);
    target().getBoundingClientRect = () => ({ left: 10, top: 20, right: 110, bottom: 44, width: 100, height: 24, x: 10, y: 20, toJSON: () => ({}) });
    // Shift+F10 fires contextmenu with no pointer position.
    fireEvent.contextMenu(target(), { clientX: 0, clientY: 0 });
    expect(menu()!.style.top).toBe("44px");
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(menu()).toBeNull();

    fireEvent.contextMenu(target(), { clientX: 40, clientY: 60 });
    fireEvent.mouseDown(screen.getByRole("button", { name: "elsewhere" }));
    expect(menu()).toBeNull();

    fireEvent.contextMenu(target(), { clientX: 40, clientY: 60 });
    fireEvent.click(document.activeElement!);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
  });

  it("stays inside the viewport near the right and bottom edges", () => {
    render(<ContextHarness onCopy={() => {}} />);
    fireEvent.contextMenu(target(), { clientX: window.innerWidth - 5, clientY: window.innerHeight - 5 });
    const m = menu()!;
    expect(parseFloat(m.style.left)).toBeLessThanOrEqual(window.innerWidth - 220);
    // Opens upward: anchored by its bottom edge, with the stylesheet's top
    // (.menu: below its button) turned off, which would squeeze it off screen.
    expect(m.style.bottom).not.toBe("");
    expect(m.style.top).toBe("auto");
  });
});

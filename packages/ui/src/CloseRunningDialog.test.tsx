import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { CloseRunningDialog } from "./CloseRunningDialog.js";
import { getSettings, resetSettings } from "./settings.js";

afterEach(() => resetSettings());

function open(labels: string[]) {
  const calls = { stop: vi.fn(), keep: vi.fn(), cancel: vi.fn(), back: vi.fn() };
  const r = render(
    <CloseRunningDialog labels={labels} reopenFrom="Home" onStop={calls.stop} onKeep={calls.keep} onCancel={calls.cancel} returnFocus={calls.back} />,
  );
  return { ...calls, unmount: r.unmount };
}

describe("CloseRunningDialog", () => {
  it("asks once for several running tabs, naming each", () => {
    const calls = open(["Claude Code", "zsh", "npm run dev"]);
    const dialog = screen.getByRole("alertdialog", { name: "3 terminals are still running" });
    expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Claude Code", "zsh", "npm run dev"]);
    expect(dialog.textContent).toContain("reopen them from Home");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop them" }));
    expect(calls.stop).toHaveBeenCalledTimes(1);
    expect(getSettings().closeRunningTab).toBe("ask");
  });

  it("starts on Cancel; Escape, the backdrop and × cancel; focus goes where the caller says", async () => {
    const calls = open(["zsh"]);
    const dialog = screen.getByRole("alertdialog", { name: "zsh is still running" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(dialog.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toMatch(/^Stop it ends the program\./);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement!);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    expect(calls.cancel).toHaveBeenCalledTimes(3);
    expect(calls.stop).not.toHaveBeenCalled();
    expect(calls.keep).not.toHaveBeenCalled();
    // returnFocus runs once the dialog is gone.
    expect(calls.back).not.toHaveBeenCalled();
    calls.unmount();
    await waitFor(() => expect(calls.back).toHaveBeenCalledTimes(1));
  });

  it("keeps focus on Cancel under StrictMode's double effects", async () => {
    const back = vi.fn();
    render(
      <StrictMode>
        <CloseRunningDialog labels={["zsh"]} reopenFrom="Home" onStop={() => {}} onKeep={() => {}} onCancel={() => {}} returnFocus={back} />
      </StrictMode>,
    );
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(back).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });

  it("remembers Keep running when Don't ask again is checked", async () => {
    const calls = open(["zsh"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep running in background" }));
    expect(calls.keep).toHaveBeenCalledTimes(1);
    expect(getSettings().closeRunningTab).toBe("keep");
    await waitFor(() => expect(calls.stop).not.toHaveBeenCalled());
  });
});

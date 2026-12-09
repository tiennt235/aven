import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema } from "@aven/protocol";
import { fontState } from "./fonts.js";
import { resetSettings, setSetting } from "./settings.js";
import { TerminalPane } from "./TerminalPane.js";
import { redrawTerminals, redrawTerminalsNow, registerTerminal, type Redrawable } from "./terminalRedraw.js";
import { setThemeChoice } from "./theme/engine.js";

function fake(rows = 24) {
  const calls: string[] = [];
  const t: Redrawable = {
    rows,
    clearTextureAtlas: () => void calls.push("clear"),
    refresh: (a, b) => void calls.push(`refresh ${a}-${b}`),
  };
  return { t, calls };
}

/** Runs the two animation frames a redraw waits for. */
async function frames() {
  for (let i = 0; i < 2; i++) await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
}

describe("terminal redraw", () => {
  const off: (() => void)[] = [];
  afterEach(() => off.splice(0).forEach((f) => f()));

  it("clears the atlas and repaints every row of every open terminal", () => {
    const a = fake(24);
    const b = fake(10);
    off.push(registerTerminal(a.t), registerTerminal(b.t));
    redrawTerminalsNow();
    expect(a.calls).toEqual(["clear", "refresh 0-23"]);
    expect(b.calls).toEqual(["clear", "refresh 0-9"]);
  });

  it("waits two frames and coalesces requests into one repaint", async () => {
    const a = fake();
    off.push(registerTerminal(a.t));
    redrawTerminals();
    redrawTerminals();
    redrawTerminals();
    expect(a.calls).toEqual([]);
    await frames();
    expect(a.calls).toEqual(["clear", "refresh 0-23"]);
  });

  it("leaves closed terminals alone, and one that throws does not stop the rest", () => {
    const a = fake();
    const gone = fake();
    const bad: Redrawable = {
      rows: 5,
      clearTextureAtlas: () => {
        throw new Error("disposed");
      },
      refresh: () => {},
    };
    off.push(registerTerminal(bad), registerTerminal(a.t));
    registerTerminal(gone.t)();
    redrawTerminalsNow();
    expect(a.calls).toHaveLength(2);
    expect(gone.calls).toEqual([]);
  });

  it("repaints when the window is focused or shown again", async () => {
    const a = fake();
    off.push(registerTerminal(a.t));
    window.dispatchEvent(new Event("focus"));
    await frames();
    expect(a.calls).toEqual(["clear", "refresh 0-23"]);
    document.dispatchEvent(new Event("visibilitychange"));
    await frames();
    expect(a.calls).toHaveLength(4);
  });

  it("stops listening once the last terminal closes", async () => {
    const a = fake();
    registerTerminal(a.t)();
    window.dispatchEvent(new Event("focus"));
    await frames();
    expect(a.calls).toEqual([]);
  });
});

describe("TerminalPane repaints", () => {
  const session = (id: string) => create(SessionSchema, { id, title: "zsh", cols: 80, rows: 24 });
  let spy: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    // The pane's terminal (DOM renderer in jsdom) registers itself; count its redraws.
    const { Terminal } = await import("@xterm/xterm");
    spy = vi.spyOn(Terminal.prototype, "clearTextureAtlas");
  });
  afterEach(() => {
    spy.mockRestore();
    resetSettings();
  });

  it("when its tab is shown, not while hidden", async () => {
    const { rerender } = render(<TerminalPane client={null} session={session("ses-a")} visible={false} onClose={() => {}} />);
    await frames();
    // Opening a terminal does not clear the atlas the others share.
    expect(spy).not.toHaveBeenCalled();
    rerender(<TerminalPane client={null} session={session("ses-a")} visible onClose={() => {}} />);
    await frames();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("all terminals once when the renderer setting or the theme changes", async () => {
    render(
      <>
        <TerminalPane client={null} session={session("ses-b")} visible onClose={() => {}} />
        <TerminalPane client={null} session={session("ses-c")} visible={false} onClose={() => {}} />
      </>,
    );
    await frames();
    spy.mockClear();
    act(() => setSetting("terminalGpu", "off"));
    await frames();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockClear();
    act(() => setThemeChoice({ mode: "dark" }));
    await frames();
    expect(spy).toHaveBeenCalledTimes(2);
    act(() => setThemeChoice({ mode: "system" }));
  });

  it("only for a font load that changes its own faces", async () => {
    render(<TerminalPane client={null} session={session("ses-d")} visible onClose={() => {}} />);
    await frames();
    spy.mockClear();
    // jsdom has no FontFaceSet; give the page one whose check() result can change.
    let ready = false;
    const listeners = new Set<() => void>();
    const fonts = {
      check: () => ready,
      ready: new Promise(() => {}),
      load: () => Promise.resolve([]),
      addEventListener: (_: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
      [Symbol.iterator]: function* () {},
    };
    Object.defineProperty(document, "fonts", { value: fonts, configurable: true });
    try {
      const stack = "monospace";
      const before = fontState(stack, 14);
      ready = true;
      expect(fontState(stack, 14)).not.toBe(before);
      // A pane mounted now subscribes to this FontFaceSet.
      ready = false;
      render(<TerminalPane client={null} session={session("ses-e")} visible onClose={() => {}} />);
      await frames();
      spy.mockClear();
      act(() => listeners.forEach((cb) => cb()));
      await frames();
      expect(spy).not.toHaveBeenCalled();
      ready = true;
      act(() => listeners.forEach((cb) => cb()));
      await frames();
      // Both open terminals repaint: the atlas is shared.
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });
});

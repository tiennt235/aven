import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema } from "@aven/protocol";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { fontPlatform, terminalFontStack } from "./fonts.js";
import { defaultSettings, displayDefaults, getSettings, isUserSet, refreshDisplay, resetSettings, setSetting } from "./settings.js";
import { TerminalPane, terminalFontOptions } from "./TerminalPane.js";
import { TerminalSettings } from "./TerminalSettings.js";
import { softwareGpu } from "./webgl.js";
import { clampLineHeight, crispGrid, dprStep, fitGrid } from "./terminalGrid.js";

afterEach(() => resetSettings());

describe("crisp grid", () => {
  it("knows which device lengths are whole CSS pixels", () => {
    expect(dprStep(1)).toBe(1);
    expect(dprStep(2)).toBe(2);
    expect(dprStep(1.5)).toBe(3);
    expect(dprStep(1.25)).toBe(5);
    expect(dprStep(1.1)).toBe(1); // 11/10: not worth trimming for
  });

  it("keeps the grid at DPR 1", () => {
    expect(crispGrid({ cols: 101, rows: 35 }, { width: 8, height: 17 }, 1)).toEqual({ cols: 101, rows: 35 });
  });

  it("makes the grid's device size even at DPR 2", () => {
    const g = crispGrid({ cols: 101, rows: 35 }, { width: 15, height: 39 }, 2);
    expect(g).toEqual({ cols: 100, rows: 34 });
    expect((g.cols * 15) % 2).toBe(0);
    expect((g.rows * 39) % 2).toBe(0);
    // An even cell needs no trimming.
    expect(crispGrid({ cols: 101, rows: 35 }, { width: 16, height: 34 }, 2)).toEqual({ cols: 101, rows: 35 });
  });

  it("makes the grid's device size a multiple of 3 at DPR 1.5", () => {
    const g = crispGrid({ cols: 120, rows: 40 }, { width: 11, height: 25 }, 1.5);
    expect((g.cols * 11) % 3).toBe(0);
    expect((g.rows * 25) % 3).toBe(0);
    expect(120 - g.cols).toBeLessThan(3);
    expect(40 - g.rows).toBeLessThan(3);
  });

  it("leaves columns alone when the cell width is fractional (DOM renderer)", () => {
    expect(crispGrid({ cols: 101, rows: 35 }, { width: 15.6, height: 39 }, 2)).toEqual({ cols: 101, rows: 34 });
  });


});

describe("fit grid", () => {
  // The host's CSS padding: 6px over the grid, 1px under it for the device-pixel snap.
  const pad = { top: 6, right: 0, bottom: 1, left: 12 };
  it("leaves the host's padding out, so the last row is not under the status bar", () => {
    // 600px host with 6px top and 1px bottom padding and 17px rows: 593px usable is 34 rows.
    // The fit addon read 600 (border-box height) and proposed 35, the last one 11px past the bottom.
    const g = fitGrid({ clientWidth: 800, clientHeight: 600, padding: pad }, { width: 8, height: 17 }, 14);
    expect(g!.rows).toBe(34);
    expect(6 + g!.rows * 17).toBeLessThanOrEqual(600);
    expect(g!.cols).toBe(Math.floor((800 - 12 - 14) / 8));
  });
  it("fits every height: rows plus padding never pass the host", () => {
    for (let h = 40; h < 1200; h += 7) {
      for (const cell of [15, 17, 19.5, 22.4]) {
        const g = fitGrid({ clientWidth: 500, clientHeight: h, padding: pad }, { width: 8, height: cell }, 14)!;
        if (g.rows > 1) expect(pad.top + g.rows * cell + pad.bottom).toBeLessThanOrEqual(h);
      }
    }
  });
  it("leaves less than a row over, and less than two once crispGrid trims at 2x", () => {
    // The CSS puts the grid on the host's bottom edge, so this space shows above the first row, never under the last.
    for (let h = 60; h < 1200; h += 3) {
      for (const device of [34, 37, 39]) {
        const cell = device / 2;
        const p = fitGrid({ clientWidth: 500, clientHeight: h, padding: pad }, { width: 8, height: cell }, 14)!;
        const left = (rows: number) => h - pad.top - pad.bottom - rows * cell;
        expect(left(p.rows)).toBeLessThan(cell);
        const g = crispGrid(p, { width: 16, height: device }, 2);
        expect((g.rows * device) % 2).toBe(0);
        expect(left(g.rows)).toBeLessThan(2 * cell);
      }
    }
  });
  it("is null before the renderer has measured a cell", () => {
    expect(fitGrid({ clientWidth: 800, clientHeight: 600, padding: pad }, { width: 0, height: 0 }, 14)).toBeNull();
  });
});

describe("webgl", () => {
  it("tells software rasterizers from GPUs", () => {
    expect(softwareGpu("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)")).toBe(true);
    expect(softwareGpu("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(softwareGpu("ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe(true);
    expect(softwareGpu("ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)")).toBe(false);
    expect(softwareGpu("ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe(false);
  });
});

describe("terminal font stack", () => {
  it("puts the native face of each OS first and the bundled face after it", () => {
    const mac = terminalFontStack("", "mac");
    expect(mac.startsWith('"SF Mono", Menlo')).toBe(true);
    expect(terminalFontStack("", "windows").startsWith('"Cascadia Mono", Consolas')).toBe(true);
    const linux = terminalFontStack("", "linux");
    expect(linux.startsWith('"DejaVu Sans Mono", "Ubuntu Mono", "Noto Sans Mono"')).toBe(true);
    expect(linux.indexOf('"JetBrains Mono"')).toBeGreaterThan(linux.indexOf('"Noto Sans Mono"'));
  });

  it("keeps monospace before the symbol fonts", () => {
    const s = terminalFontStack("", "linux");
    expect(s.indexOf("monospace")).toBeLessThan(s.indexOf('"Symbols Nerd Font Mono"'));
    expect(s.indexOf('"Symbols Nerd Font Mono"')).toBeGreaterThan(0);
  });

  it("puts the user's family first, quoted, without repeating it", () => {
    const s = terminalFontStack("JetBrains Mono", "mac");
    expect(s.startsWith('"JetBrains Mono", "SF Mono"')).toBe(true);
    expect(s.match(/JetBrains Mono/g)).toHaveLength(1);
    expect(terminalFontStack('Fira Code, "Hack"', "linux").startsWith('"Fira Code", "Hack", "DejaVu Sans Mono"')).toBe(true);
  });

  it("reads the platform", () => {
    expect(fontPlatform("MacIntel")).toBe("mac");
    expect(fontPlatform("Win32")).toBe("windows");
    expect(fontPlatform("Linux x86_64")).toBe("linux");
  });
});

describe("unicode widths", () => {
  const widths = (version: "6" | "11", text: string) =>
    new Promise<number[]>((resolve) => {
      const t = new Terminal({ allowProposedApi: true, cols: 20, rows: 2 });
      t.loadAddon(new Unicode11Addon());
      t.unicode.activeVersion = version;
      t.write(text, () => {
        const line = t.buffer.active.getLine(0)!;
        const out: number[] = [];
        for (let i = 0; i < 6; i++) out.push(line.getCell(i)!.getWidth());
        t.dispose();
        resolve(out);
      });
    });

  it("gives emoji newer than Unicode 6 two cells", async () => {
    // U+1F916 (robot, Unicode 8) and U+1F9E0 (brain, Unicode 10).
    expect(await widths("11", "🤖🧠x")).toEqual([2, 0, 2, 0, 1, 1]);
    expect(await widths("6", "🤖🧠x")).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("keeps CJK wide and box drawing narrow", async () => {
    expect(await widths("11", "中┌─┐")).toEqual([2, 0, 1, 1, 1, 1]);
  });
});

describe("terminal settings", () => {
  it("defaults to bold at 700 and contrast 4.5 (VS Code's)", () => {
    const d = defaultSettings();
    expect(d.terminalFontWeightBold).toBe("bold");
    expect(d.terminalMinimumContrast).toBe(4.5);
    expect(terminalFontOptions(d)).toMatchObject({ fontWeightBold: "bold", minimumContrastRatio: 4.5 });
    expect(d.terminalGpu).toBe("auto");
    expect(d.terminalLigatures).toBe(false);
    expect(d.terminalFontSize).toBe(14);
  });

  it("picks size, weight and line height for the display", () => {
    // Retina Mac: 14px, line height 1.1, regular.
    expect(displayDefaults({ dpr: 2, mac: true, medium: true })).toEqual({ terminalFontSize: 14, terminalFontWeight: "normal", terminalFontWeightBold: "bold", terminalLineHeight: 1.1 });
    // 1x Mac: Medium when the face has it.
    expect(displayDefaults({ dpr: 1, mac: true, medium: true })).toMatchObject({ terminalFontSize: 14, terminalFontWeight: "500", terminalLineHeight: 1.1 });
    expect(displayDefaults({ dpr: 1, mac: true, medium: false, heavy: true })).toMatchObject({ terminalFontWeight: "normal", terminalFontWeightBold: "bold" });
    // Bold keeps its distance from Medium text: 800 where the face has it, else 700.
    expect(displayDefaults({ dpr: 1, mac: true, medium: true, heavy: true }).terminalFontWeightBold).toBe("800");
    expect(displayDefaults({ dpr: 2, mac: true, medium: true, heavy: true }).terminalFontWeightBold).toBe("bold");
    // Elsewhere: line height 1 on high-DPI displays, 1.1 on 1x.
    expect(displayDefaults({ dpr: 2, mac: false, medium: true })).toMatchObject({ terminalFontWeight: "normal", terminalLineHeight: 1 });
    expect(displayDefaults({ dpr: 1.25, mac: false, medium: true })).toMatchObject({ terminalFontWeight: "500", terminalLineHeight: 1.1 });
  });

  it("follows the display when it changes, and keeps what the user set", () => {
    const dpr = window.devicePixelRatio;
    try {
      Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
      refreshDisplay();
      const retina = getSettings().terminalLineHeight;
      Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });
      refreshDisplay();
      expect(getSettings().terminalLineHeight).toBe(1.1);
      expect(retina).toBe(/Mac/.test(navigator.platform) ? 1.1 : 1);
      setSetting("terminalLineHeight", 1.3);
      Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
      refreshDisplay();
      expect(getSettings().terminalLineHeight).toBe(1.3);
      expect(isUserSet("terminalLineHeight")).toBe(true);
      expect(isUserSet("terminalFontSize")).toBe(false);
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: dpr, configurable: true });
      refreshDisplay();
    }
  });

  it("shows the display's default beside size, weight and line height", () => {
    render(<TerminalSettings />);
    const d = defaultSettings();
    const described = (label: string) => document.getElementById(screen.getByLabelText(label).getAttribute("aria-describedby")!)?.textContent;
    expect(described("Font size")).toBe(`Default: ${d.terminalFontSize} on this display`);
    expect(described("Line height")).toBe(`Default: ${d.terminalLineHeight} on this display`);
    expect(described("Bold weight")).toMatch(/^Default: (Bold \(700\)|Extra bold \(800\)) on this display$/);
    expect(described("Font weight")).toMatch(/^Default: (Regular \(400\)|Medium \(500\)) on this display$/);
  });

  it("takes values equal to an older save's defaults as unset, and saves only what the user set", async () => {
    const mac = /Mac/.test(navigator.platform);
    localStorage.setItem("aven.settings", JSON.stringify({ terminalFontSize: mac ? 13 : 14, terminalLineHeight: 1, terminalFontWeight: "normal", terminalFontWeightBold: "bold", terminalGpu: "off" }));
    vi.resetModules();
    const fresh = await import("./settings.js");
    expect(fresh.isUserSet("terminalFontSize")).toBe(false);
    expect(fresh.isUserSet("terminalLineHeight")).toBe(false);
    expect(fresh.getSettings()).toMatchObject({ terminalFontSize: 14, terminalGpu: "off" });
    fresh.setSetting("terminalFontSize", 13);
    expect(JSON.parse(localStorage.getItem("aven.settings")!)).toEqual({ terminalGpu: "off", terminalFontSize: 13, format: 2 });
    // The new format keeps a 13 the user chose.
    vi.resetModules();
    expect((await import("./settings.js")).getSettings().terminalFontSize).toBe(13);
    localStorage.removeItem("aven.settings");
  });

  it("clamps line height to 1.0–1.4", () => {
    expect(clampLineHeight(0.8)).toBe(1);
    expect(clampLineHeight(1.25)).toBe(1.25);
    expect(clampLineHeight(2)).toBe(1.4);
    expect(terminalFontOptions({ ...defaultSettings(), terminalLineHeight: 3, terminalFontSize: 100 })).toMatchObject({ lineHeight: 1.4, fontSize: 28 });
  });

  it("saves what Settings › Terminal changes", () => {
    render(<TerminalSettings />);
    fireEvent.change(screen.getByLabelText("Line height"), { target: { value: "1.2" } });
    fireEvent.change(screen.getByLabelText("Font size"), { target: { value: "15" } });
    fireEvent.change(screen.getByLabelText("GPU renderer"), { target: { value: "on" } });
    expect(getSettings().terminalGpu).toBe("on");
    fireEvent.change(screen.getByLabelText("Minimum contrast"), { target: { value: "7" } });
    expect(getSettings().terminalMinimumContrast).toBe(7);
    fireEvent.change(screen.getByLabelText("Minimum contrast"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("GPU renderer"), { target: { value: "off" } });
    fireEvent.click(screen.getByLabelText(/Ligatures/));
    const family = screen.getByLabelText("Font family");
    fireEvent.change(family, { target: { value: "Fira Code" } });
    fireEvent.blur(family);
    expect(getSettings()).toMatchObject({ terminalLineHeight: 1.2, terminalFontSize: 15, terminalGpu: "off", terminalLigatures: true, terminalFontFamily: "Fira Code", terminalMinimumContrast: 1 });
    expect(JSON.parse(localStorage.getItem("aven.settings")!)).toMatchObject({ terminalLineHeight: 1.2 });
    fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(getSettings().terminalLineHeight).toBe(defaultSettings().terminalLineHeight);
    expect(getSettings().terminalFontFamily).toBe("");
    expect(getSettings().terminalMinimumContrast).toBe(4.5);
  });

  it("moves settings saved with the old bold default (600) to 700, keeping a 600 saved since", async () => {
    const load = async (stored: object) => {
      localStorage.setItem("aven.settings", JSON.stringify(stored));
      vi.resetModules();
      const fresh = await import("./settings.js");
      localStorage.removeItem("aven.settings");
      return fresh.getSettings();
    };
    expect((await load({ terminalFontWeightBold: "600", terminalFontSize: 15 })).terminalFontWeightBold).toBe("bold");
    expect((await load({ terminalFontWeightBold: "500" })).terminalFontWeightBold).toBe("500");
    expect((await load({ terminalFontWeightBold: "600", terminalMinimumContrast: 1 })).terminalFontWeightBold).toBe("600");
  });

  it("applies font changes to an open terminal", async () => {
    const session = create(SessionSchema, { id: "ses-1", title: "zsh", cols: 80, rows: 24 });
    const { container } = render(<TerminalPane client={null} session={session} visible onClose={() => {}} />);
    const pane = container.querySelector<HTMLElement>(".terminal-pane")!;
    // jsdom has no WebGL.
    expect(pane.dataset.renderer).toBe("dom");
    // The DOM renderer puts the font in its own style element.
    const css = () => [...container.querySelectorAll("style")].map((s) => s.textContent).join("\n");
    expect(css()).toContain(`font-size: ${defaultSettings().terminalFontSize}px`);
    act(() => setSetting("terminalFontSize", 17));
    expect(css()).toContain("font-size: 17px");
    act(() => setSetting("terminalFontFamily", "Fira Code"));
    expect(css()).toContain('font-family: "Fira Code", ');
  });

  it("follows devicePixelRatio changes (window moved to another display) until it closes", () => {
    // Each resolution query keeps its change listeners, so the test can fire them.
    const lists = new Map<string, Set<() => void>>();
    const base = window.matchMedia;
    const spy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      if (!query.startsWith("(resolution:")) return base(query);
      const set = lists.get(query) ?? new Set<() => void>();
      lists.set(query, set);
      return { ...base(query), media: query, addEventListener: (_: string, cb: () => void) => set.add(cb), removeEventListener: (_: string, cb: () => void) => set.delete(cb) } as never;
    });
    const dpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    const setDpr = (v: number) => Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: () => v });
    const open = Terminal.prototype.open;
    let opened: Terminal | undefined;
    const openSpy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el: HTMLElement) {
      opened = this;
      open.call(this, el);
    });
    try {
      setDpr(1);
      const session = create(SessionSchema, { id: "ses-dpr", title: "zsh", cols: 80, rows: 24 });
      const { unmount } = render(<TerminalPane client={null} session={session} visible onClose={() => {}} />);
      const family = String(opened!.options.fontFamily);
      const assigned: string[] = [];
      const options = opened!.options;
      // The re-measure is a fontFamily toggle (xterm measures cells again on a family change).
      Object.defineProperty(options, "fontFamily", { configurable: true, get: () => family, set: (v: string) => void assigned.push(v) });
      expect(lists.get("(resolution: 1dppx)")?.size).toBe(1);
      setDpr(2);
      act(() => [...lists.get("(resolution: 1dppx)")!].forEach((cb) => cb()));
      expect(assigned).toEqual([`${family}, monospace`, family]);
      expect(lists.get("(resolution: 1dppx)")?.size).toBe(0);
      expect(lists.get("(resolution: 2dppx)")?.size).toBe(1);
      // And back to the first display.
      setDpr(1);
      act(() => [...lists.get("(resolution: 2dppx)")!].forEach((cb) => cb()));
      expect(assigned).toHaveLength(4);
      expect(lists.get("(resolution: 2dppx)")?.size).toBe(0);
      expect(lists.get("(resolution: 1dppx)")?.size).toBe(1);
      unmount();
      expect([...lists.values()].every((s) => s.size === 0)).toBe(true);
    } finally {
      openSpy.mockRestore();
      spy.mockRestore();
      if (dpr) Object.defineProperty(window, "devicePixelRatio", dpr);
      else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    }
  });

  it("applies the minimum contrast to an open terminal", () => {
    const session = create(SessionSchema, { id: "ses-2", title: "zsh", cols: 80, rows: 24 });
    const open = Terminal.prototype.open;
    let opened: Terminal | undefined;
    const spy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el: HTMLElement) {
      opened = this;
      open.call(this, el);
    });
    try {
      render(<TerminalPane client={null} session={session} visible onClose={() => {}} />);
    } finally {
      spy.mockRestore();
    }
    expect(opened?.options.minimumContrastRatio).toBe(4.5);
    expect(opened?.options.fontWeightBold).toBe("bold");
    act(() => setSetting("terminalMinimumContrast", 7));
    expect(opened?.options.minimumContrastRatio).toBe(7);
  });
});

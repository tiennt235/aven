import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  centred,
  parseWindowState,
  placeWindow,
  serializeWindowState,
  titleBarVisible,
  WindowStateKeeper,
  type DisplayInfo,
  type Rect,
  type TrackedWindow,
  type WindowEvent,
  type WindowState,
} from "./windowState";

const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
/** A display with a 25px menu bar / panel at the top. */
const disp = (id: number, bounds: Rect, scaleFactor = 1): DisplayInfo => ({
  id,
  bounds,
  workArea: r(bounds.x, bounds.y + 25, bounds.width, bounds.height - 25),
  scaleFactor,
});

const laptop = disp(1, r(0, 0, 1512, 982), 2);
const monitor = disp(2, r(1512, -200, 2560, 1440), 1);

const onMonitor: WindowState = { bounds: r(1700, 0, 1600, 1000), display: monitor, maximized: false, fullScreen: false };

describe("placeWindow", () => {
  it("opens at the default size, centred, with nothing saved", () => {
    const p = placeWindow(null, [laptop, monitor], laptop);
    expect(p).toEqual({ bounds: r(116, 94, 1280, 820), display: laptop, maximized: false, fullScreen: false, restored: false });
  });

  it("keeps the saved bounds on the same display", () => {
    const p = placeWindow(onMonitor, [laptop, monitor], laptop);
    expect(p.bounds).toEqual(onMonitor.bounds);
    expect(p.display).toEqual(monitor);
  });

  it("carries maximized and full screen over", () => {
    expect(placeWindow({ ...onMonitor, fullScreen: true }, [laptop, monitor], laptop)).toMatchObject({ display: monitor, fullScreen: true, maximized: false });
    expect(placeWindow({ ...onMonitor, maximized: true }, [laptop, monitor], laptop)).toMatchObject({ display: monitor, maximized: true });
  });

  it("recognises a display by its bounds when its id changed", () => {
    const again = { ...monitor, id: 99 };
    const p = placeWindow(onMonitor, [laptop, again], laptop);
    expect(p.display).toEqual(again);
    expect(p.bounds).toEqual(onMonitor.bounds);
  });

  it("falls back to the default size on the cursor's display when the display is gone, keeping the mode", () => {
    const p = placeWindow({ ...onMonitor, fullScreen: true }, [laptop], laptop);
    expect(p).toEqual({ bounds: centred(laptop), display: laptop, maximized: false, fullScreen: true, restored: true });
  });

  it("moves the window to the same relative place when the resolution changed", () => {
    // The monitor now runs at 1920x1080 (same id, same origin).
    const smaller = disp(2, r(1512, -200, 1920, 1080));
    const p = placeWindow(onMonitor, [laptop, smaller], laptop);
    expect(p.display).toEqual(smaller);
    // Fits in the 1920x1055 work area, and stays inside it.
    expect(p.bounds.width).toBe(1600);
    expect(p.bounds.height).toBe(1000);
    expect(p.bounds.x).toBeGreaterThanOrEqual(smaller.workArea.x);
    expect(p.bounds.x + p.bounds.width).toBeLessThanOrEqual(smaller.workArea.x + smaller.workArea.width);
    expect(p.bounds.y + p.bounds.height).toBeLessThanOrEqual(smaller.workArea.y + smaller.workArea.height);
  });

  it("shrinks a window larger than the display's new work area", () => {
    const tiny = disp(2, r(1512, -200, 1280, 720));
    const p = placeWindow(onMonitor, [laptop, tiny], laptop);
    expect(p.bounds).toEqual(tiny.workArea);
  });

  it("handles a scale factor change: the display's DIP size shrinks with it", () => {
    // A 4K panel at 1x is 3840x2160 DIP; set to 2x it is 1920x1080 DIP.
    const at1x = disp(5, r(0, 0, 3840, 2160), 1);
    const at2x = disp(5, r(0, 0, 1920, 1080), 2);
    const saved: WindowState = { bounds: r(2000, 1000, 1400, 900), display: at1x, maximized: false, fullScreen: false };
    const p = placeWindow(saved, [at2x], at2x);
    expect(p.display.scaleFactor).toBe(2);
    expect(p.bounds).toEqual(r(520, 180, 1400, 900));
  });

  it("brings an off-screen window back onto its display", () => {
    const off: WindowState = { ...onMonitor, bounds: r(1700, -900, 1600, 1000) };
    const p = placeWindow(off, [laptop, monitor], laptop);
    expect(p.bounds).toEqual(r(1700, monitor.workArea.y, 1600, 1000));
    expect(titleBarVisible(p.bounds, [monitor])).toBe(true);
  });

  it("keeps a window that hangs partly off the side but whose title bar can be grabbed", () => {
    const hanging: WindowState = { ...onMonitor, bounds: r(3900, 100, 1600, 1000) };
    // 172px of the title bar is on the monitor.
    expect(placeWindow(hanging, [laptop, monitor], laptop).bounds).toEqual(hanging.bounds);
    const gone: WindowState = { ...onMonitor, bounds: r(4000, 100, 1600, 1000) };
    expect(placeWindow(gone, [laptop, monitor], laptop).bounds).toEqual(r(2472, 100, 1600, 1000));
  });
});

describe("titleBarVisible", () => {
  it("needs the title strip inside a work area", () => {
    expect(titleBarVisible(r(100, 100, 800, 600), [laptop])).toBe(true);
    expect(titleBarVisible(r(100, 0, 800, 600), [laptop])).toBe(false); // under the menu bar
    expect(titleBarVisible(r(-750, 100, 800, 600), [laptop])).toBe(false); // 50px left
    expect(titleBarVisible(r(100, 100, 800, 600), [])).toBe(false);
  });
});

describe("parse and serialize", () => {
  it("round-trips", () => {
    const s: WindowState = { ...onMonitor, maximized: true };
    expect(parseWindowState(serializeWindowState(s))).toEqual(s);
  });

  it("drops what it does not know and refuses broken state", () => {
    const text = JSON.stringify({ ...onMonitor, extra: 1, display: { ...monitor, label: "LG", rotation: 0 } });
    expect(parseWindowState(text)).toEqual(onMonitor);
    expect(parseWindowState("{nope")).toBeNull();
    expect(parseWindowState("null")).toBeNull();
    expect(parseWindowState(JSON.stringify({ ...onMonitor, bounds: r(0, 0, 0, 10) }))).toBeNull();
    expect(parseWindowState(JSON.stringify({ ...onMonitor, bounds: { x: "1" } }))).toBeNull();
    expect(parseWindowState(JSON.stringify({ ...onMonitor, display: { id: 1 } }))).toBeNull();
    expect(parseWindowState(JSON.stringify({ ...onMonitor, maximized: "yes" }))?.maximized).toBe(false);
  });
});

class FakeWindow implements TrackedWindow {
  bounds = r(100, 100, 1280, 820);
  maximized = false;
  fullScreen = false;
  minimized = false;
  destroyed = false;
  handlers = new Map<WindowEvent, (() => void)[]>();
  getBounds = () => this.bounds;
  isMaximized = () => this.maximized;
  isFullScreen = () => this.fullScreen;
  isMinimized = () => this.minimized;
  isDestroyed = () => this.destroyed;
  on(e: WindowEvent, cb: () => void) {
    this.handlers.set(e, [...(this.handlers.get(e) ?? []), cb]);
  }
  emit(e: WindowEvent) {
    for (const cb of this.handlers.get(e) ?? []) cb();
  }
}

describe("WindowStateKeeper", () => {
  const dir = mkdtempSync(join(tmpdir(), "aven-window-"));
  const path = join(dir, "w", "window-state.json");
  afterEach(() => rmSync(join(dir, "w"), { recursive: true, force: true }));

  /** Timers run by hand; displays: x < 1512 is the laptop, else the monitor. */
  function setup() {
    const timers: (() => void)[] = [];
    const keeper = new WindowStateKeeper({
      path,
      displayMatching: (b) => (b.x < 1512 ? laptop : monitor),
      setTimer: (cb) => timers.push(cb),
      clearTimer: () => void timers.splice(0),
    });
    const win = new FakeWindow();
    const fire = () => timers.splice(0).forEach((cb) => cb());
    const saved = () => parseWindowState(readFileSync(path, "utf8"));
    return { keeper, win, fire, saved, timers };
  }

  it("writes the normal bounds, debounced", () => {
    const { keeper, win, fire, saved, timers } = setup();
    keeper.track(win, placeWindow(null, [laptop], laptop));
    win.bounds = r(1800, 0, 1500, 900);
    win.emit("move");
    win.emit("resize");
    expect(timers).toHaveLength(1);
    fire();
    expect(saved()).toEqual({ bounds: r(1800, 0, 1500, 900), display: monitor, maximized: false, fullScreen: false });
  });

  it("keeps the normal bounds through maximize and full screen", () => {
    const { keeper, win, fire, saved } = setup();
    keeper.track(win, placeWindow(null, [laptop], laptop));
    win.bounds = r(1800, 0, 1500, 900);
    win.emit("resize");
    fire();
    win.maximized = true;
    win.bounds = monitor.workArea;
    win.emit("maximize");
    fire();
    expect(saved()).toEqual({ bounds: r(1800, 0, 1500, 900), display: monitor, maximized: true, fullScreen: false });
    win.maximized = false;
    win.fullScreen = true;
    win.bounds = monitor.bounds;
    win.emit("enter-full-screen");
    keeper.flush(); // close or before-quit
    expect(saved()).toEqual({ bounds: r(1800, 0, 1500, 900), display: monitor, maximized: false, fullScreen: true });
  });

  it("moves the normal bounds along when a maximized window goes to another display", () => {
    const { keeper, win, saved } = setup();
    keeper.track(win, placeWindow(null, [laptop], laptop));
    win.maximized = true;
    win.bounds = monitor.workArea;
    keeper.flush();
    const s = saved()!;
    expect(s.display).toEqual(monitor);
    expect(s.maximized).toBe(true);
    expect(titleBarVisible(s.bounds, [monitor])).toBe(true);
  });

  it("ignores a minimized window and writes on close", () => {
    const { keeper, win, saved } = setup();
    keeper.track(win, placeWindow(null, [laptop], laptop));
    win.maximized = true;
    win.bounds = laptop.workArea;
    win.emit("close");
    win.minimized = true;
    win.maximized = false;
    win.bounds = r(-32000, -32000, 160, 28);
    keeper.flush();
    expect(saved()?.maximized).toBe(true);
    win.destroyed = true;
    keeper.flush(); // before-quit after the window closed
    expect(saved()?.maximized).toBe(true);
  });

  it("reads the last run's state, and ignores a broken file", () => {
    const { keeper, win } = setup();
    win.bounds = onMonitor.bounds;
    keeper.track(win, placeWindow(onMonitor, [laptop, monitor], laptop));
    keeper.flush();
    expect(new WindowStateKeeper({ path, displayMatching: () => laptop }).saved()).toEqual(onMonitor);
    writeFileSync(path, "{");
    expect(new WindowStateKeeper({ path, displayMatching: () => laptop }).saved()).toBeNull();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema } from "@aven/protocol";

// A WebGL addon that records its life; jsdom has no WebGL.
const addons = vi.hoisted(() => [] as { disposed: boolean; loseContext: () => void }[]);
vi.mock("./webgl.js", () => ({ webglUnavailable: () => null, webglGpu: () => "test GPU" }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    disposed = false;
    private lost: (() => void)[] = [];
    constructor() {
      addons.push(this);
    }
    activate() {}
    dispose() {
      this.disposed = true;
    }
    onContextLoss(fn: () => void) {
      this.lost.push(fn);
      return { dispose() {} };
    }
    loseContext() {
      for (const fn of this.lost) fn();
    }
    onRemoveTextureAtlasCanvas() {
      return { dispose() {} };
    }
    onChangeTextureAtlas() {
      return { dispose() {} };
    }
  },
}));

const { GL_PARK_MS, TerminalPane } = await import("./TerminalPane.js");

const session = (id: string) => create(SessionSchema, { id, worktreeId: "wt", title: "t", cols: 80, rows: 24 });
const live = () => addons.filter((a) => !a.disposed).length;
const renderer = () => document.querySelector<HTMLElement>(".terminal-pane")?.dataset.renderer;

describe("terminal WebGL context", () => {
  afterEach(() => {
    vi.useRealTimers();
    addons.length = 0;
  });

  it("is given back after the pane has been hidden a while, and taken again when shown", () => {
    vi.useFakeTimers();
    const { rerender } = render(<TerminalPane client={null} session={session("ses-1")} visible onClose={() => {}} />);
    expect(addons).toHaveLength(1);
    expect(live()).toBe(1);

    // Hidden briefly (a quick tab or worktree switch): kept.
    rerender(<TerminalPane client={null} session={session("ses-1")} visible={false} onClose={() => {}} />);
    act(() => vi.advanceTimersByTime(GL_PARK_MS / 2));
    rerender(<TerminalPane client={null} session={session("ses-1")} visible onClose={() => {}} />);
    act(() => vi.advanceTimersByTime(GL_PARK_MS));
    expect(addons).toHaveLength(1);
    expect(live()).toBe(1);

    // Hidden for longer: disposed (which frees the context), and a new one when shown.
    rerender(<TerminalPane client={null} session={session("ses-1")} visible={false} onClose={() => {}} />);
    act(() => vi.advanceTimersByTime(GL_PARK_MS + 1));
    expect(live()).toBe(0);
    expect(renderer()).toBe("dom");
    rerender(<TerminalPane client={null} session={session("ses-1")} visible onClose={() => {}} />);
    expect(addons).toHaveLength(2);
    expect(live()).toBe(1);
    expect(renderer()).toBe("webgl");
  });

  it("takes none while hidden from the start, and tries again when shown after losing one while hidden", () => {
    const { rerender } = render(<TerminalPane client={null} session={session("ses-2")} visible={false} onClose={() => {}} />);
    expect(addons).toHaveLength(0);
    rerender(<TerminalPane client={null} session={session("ses-2")} visible onClose={() => {}} />);
    expect(addons).toHaveLength(1);

    // Chromium dropped this context (too many on the page) while the pane was hidden.
    rerender(<TerminalPane client={null} session={session("ses-2")} visible={false} onClose={() => {}} />);
    act(() => addons[0]!.loseContext());
    expect(live()).toBe(0);
    rerender(<TerminalPane client={null} session={session("ses-2")} visible onClose={() => {}} />);
    expect(addons).toHaveLength(2);
    expect(live()).toBe(1);
  });

  it("stays on the DOM renderer after losing it while shown", () => {
    const { rerender } = render(<TerminalPane client={null} session={session("ses-3")} visible onClose={() => {}} />);
    act(() => addons[0]!.loseContext());
    expect(renderer()).toBe("dom");
    rerender(<TerminalPane client={null} session={session("ses-3")} visible={false} onClose={() => {}} />);
    rerender(<TerminalPane client={null} session={session("ses-3")} visible onClose={() => {}} />);
    expect(addons).toHaveLength(1);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema, type AvenClient } from "@aven/protocol";
import { displayDefaults, PHONE_FONT_SIZE } from "./settings.js";
import { TerminalPane } from "./TerminalPane.js";
import { ctrlChar, keyBytes } from "./terminalKeys.js";

const real = window.matchMedia;
afterEach(() => {
  window.matchMedia = real;
});

/** A touch screen: (pointer: coarse) matches. */
function touch() {
  window.matchMedia = ((q: string) => ({
    matches: q.includes("coarse"),
    media: q,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function setup() {
  const sent: string[] = [];
  let output: ((o: { data: Uint8Array; seq: bigint; exited: boolean; exitCode: number }) => void) | null = null;
  const c = {
    machine: "",
    attachSession: vi.fn((_id: string, _seq: bigint, cb: typeof output) => {
      output = cb;
      return { cancel: () => {}, done: new Promise(() => {}) };
    }),
    resizeSession: vi.fn(async () => {}),
    writeSession: vi.fn(async (_id: string, d: Uint8Array) => void sent.push(new TextDecoder().decode(d))),
  };
  const session = create(SessionSchema, { id: "ses-1", title: "zsh", cols: 80, rows: 24 });
  const r = render(<TerminalPane client={c as unknown as AvenClient} session={session} visible onClose={() => {}} />);
  const input = r.container.querySelector<HTMLTextAreaElement>(".terminal-host textarea")!;
  const emit = (text: string) => output?.({ data: new TextEncoder().encode(text), seq: 1n, exited: false, exitCode: 0 });
  return { ...r, input, sent, emit };
}

describe("terminal key bar", () => {
  it("sends arrows in the program's cursor key mode, and Ctrl+arrow", () => {
    expect(keyBytes("up", { appCursor: false, ctrl: false })).toBe("\x1b[A");
    expect(keyBytes("up", { appCursor: true, ctrl: false })).toBe("\x1bOA");
    expect(keyBytes("left", { appCursor: true, ctrl: true })).toBe("\x1b[1;5D");
    expect(keyBytes("esc", { appCursor: false, ctrl: false })).toBe("\x1b");
    expect(keyBytes("tab", { appCursor: false, ctrl: false })).toBe("\t");
    expect(keyBytes("enter", { appCursor: false, ctrl: false })).toBe("\r");
    expect(keyBytes("ctrl-c", { appCursor: false, ctrl: false })).toBe("\x03");
    expect(keyBytes("~", { appCursor: false, ctrl: false })).toBe("~");
  });

  it("turns a typed character into its control code", () => {
    expect(ctrlChar("c")).toBe("\x03");
    expect(ctrlChar("C")).toBe("\x03");
    expect(ctrlChar("r")).toBe("\x12");
    expect(ctrlChar("[")).toBe("\x1b");
    expect(ctrlChar(" ")).toBe("\x00");
    expect(ctrlChar("?")).toBe("\x7f");
    expect(ctrlChar("1")).toBeNull();
    expect(ctrlChar("ab")).toBeNull();
  });

  it("shows on a touch screen while the terminal has focus; keys and a one-shot Ctrl reach the session", async () => {
    touch();
    const t = setup();
    // A shown terminal takes focus: the bar comes with it, and goes when focus leaves.
    expect(t.getByRole("toolbar", { name: "Terminal keys" })).toBeTruthy();
    act(() => t.input.blur());
    expect(t.queryByRole("toolbar", { name: "Terminal keys" })).toBeNull();
    act(() => t.input.focus());
    const bar = within(t.getByRole("toolbar", { name: "Terminal keys" }));
    fireEvent.click(bar.getByRole("button", { name: "Escape" }));
    fireEvent.click(bar.getByRole("button", { name: "Up arrow" }));
    // A program that asked for application cursor keys (DECCKM) gets ESC O A.
    t.emit("\x1b[?1h");
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.click(bar.getByRole("button", { name: "Up arrow" }));
    // Ctrl, then a letter typed on the phone's keyboard: one control code, then Ctrl is off again.
    const ctrl = bar.getByRole("button", { name: "Control" });
    fireEvent.click(ctrl);
    expect(ctrl.getAttribute("aria-pressed")).toBe("true");
    fireEvent.input(t.input, { data: "r", inputType: "insertText", target: { value: "r" } });
    await waitFor(() => expect(ctrl.getAttribute("aria-pressed")).toBe("false"));
    fireEvent.click(bar.getByRole("button", { name: "Control C" }));
    fireEvent.click(bar.getByRole("button", { name: "Enter" }));
    await waitFor(() => expect(t.sent.join("")).toBe("\x1b\x1b[A\x1bOA\x12\x03\r"));
    // The keys never take focus, so the keyboard stays open.
    const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    bar.getByRole("button", { name: "Tab" }).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    act(() => t.input.blur());
    expect(t.queryByRole("toolbar", { name: "Terminal keys" })).toBeNull();
  });

  it("stays away with a mouse and keyboard", () => {
    const t = setup();
    act(() => t.input.focus());
    expect(t.queryByRole("toolbar", { name: "Terminal keys" })).toBeNull();
  });

  it("phones get a larger default font", () => {
    expect(displayDefaults({ dpr: 3, mac: true, medium: false, phone: true }).terminalFontSize).toBe(PHONE_FONT_SIZE);
    expect(displayDefaults({ dpr: 2, mac: true, medium: false }).terminalFontSize).toBe(14);
  });
});

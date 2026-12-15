import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema, type AvenClient } from "@aven/protocol";
import { setSetting } from "./settings.js";
import { TerminalPane } from "./TerminalPane.js";
import { OSC52_MAX, osc52Text } from "./terminalClipboard.js";

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

describe("osc52Text", () => {
  it("decodes the text a program copies, UTF-8 included", () => {
    expect(osc52Text(`c;${b64("Opus 5.5 · Claude\n~/src")}`)).toBe("Opus 5.5 · Claude\n~/src");
    expect(osc52Text(`;${b64("plain")}`)).toBe("plain");
    expect(osc52Text(`pc;${b64("x")}`)).toBe("x");
  });

  it("ignores reads, clears, garbage and oversized payloads", () => {
    expect(osc52Text("c;?")).toBeNull();
    expect(osc52Text("c;")).toBeNull();
    expect(osc52Text("no-separator")).toBeNull();
    expect(osc52Text("c;not base64!")).toBeNull();
    expect(osc52Text(`c;${btoa("\xff\xfe")}`)).toBeNull();
    expect(osc52Text(`c;${"A".repeat(OSC52_MAX + 4)}`)).toBeNull();
  });
});

describe("a program copying from the terminal (OSC 52)", () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText, readText: vi.fn(async () => "") }, configurable: true });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    setSetting("terminalProgramCopy", true);
    vi.restoreAllMocks();
  });

  function setup() {
    let output: ((o: { data: Uint8Array; seq: bigint; exited: boolean; exitCode: number }) => void) | null = null;
    const c = {
      machine: "",
      attachSession: vi.fn((_id: string, _seq: bigint, cb: typeof output) => {
        output = cb;
        return { cancel: () => {}, done: new Promise(() => {}) };
      }),
      resizeSession: vi.fn(async () => {}),
      writeSession: vi.fn(async () => {}),
    };
    const session = create(SessionSchema, { id: "ses-1", title: "claude", cols: 80, rows: 24 });
    const r = render(<TerminalPane client={c as unknown as AvenClient} session={session} visible onClose={() => {}} />);
    const input = r.container.querySelector<HTMLTextAreaElement>("textarea")!;
    let seq = 0n;
    const emit = (text: string) => output?.({ data: new TextEncoder().encode(text), seq: ++seq, exited: false, exitCode: 0 });
    return { input, emit, ...r };
  }

  it("copies what Claude Code's selection sends while the terminal has focus", async () => {
    const { input, emit } = setup();
    input.focus();
    emit(`\x1b]52;c;${b64("selected lines")}\x07`);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("selected lines"));
  });

  it("does not copy for a terminal without focus, or with the setting off", async () => {
    const { input, emit } = setup();
    // The pane takes focus when shown; another part of the app has it now.
    // xterm parses output on a later tick: let each chunk through before the next step.
    const parsed = () => new Promise((r) => setTimeout(r, 50));
    input.blur();
    emit(`\x1b]52;c;${b64("from the background")}\x07`);
    await parsed();
    input.focus();
    setSetting("terminalProgramCopy", false);
    emit(`\x1b]52;c;${b64("setting off")}\x07`);
    await parsed();
    setSetting("terminalProgramCopy", true);
    emit(`\x1b]52;c;${b64("now")}\x07`);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith("now");
  });

  it("never answers a request to read the clipboard", async () => {
    const { input, emit } = setup();
    input.focus();
    emit("\x1b]52;c;?\x07");
    emit(`\x1b]52;c;${b64("after")}\x07`);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("after"));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(navigator.clipboard.readText).not.toHaveBeenCalled();
  });
});

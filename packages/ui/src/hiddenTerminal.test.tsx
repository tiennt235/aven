import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AvenClient, SessionSchema } from "@aven/protocol";
import { Terminal } from "@xterm/xterm";
import { TerminalPane } from "./TerminalPane.js";
import { FakeDaemon } from "./test/fakeDaemon.js";

const tick = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

afterEach(() => vi.restoreAllMocks());

describe("a terminal that opens hidden (an agent tab on its chat)", () => {
  it("reads the output at the session's size, follows it while hidden, and sends no size of its own", async () => {
    const opened: Terminal[] = [];
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el) {
      opened.push(this);
      return open.call(this, el);
    });
    const d = new FakeDaemon();
    d.addProject({ path: "/src/aven" });
    const wt = [...d.worktrees.values()][0]!;
    // A full-screen program at 120x40: it draws at the right edge and on the last row.
    const s = d.addSession({ worktreeId: wt.id, cols: 120, rows: 40 }, "\x1b[?1049h\x1b[1;1Hleft\x1b[1;116Hright\x1b[40;1Hstatus");
    const client = new AvenClient(d.connect());
    const pane = (cols: number, rows: number) => <TerminalPane client={client} session={create(SessionSchema, { ...s, cols, rows })} visible={false} onClose={() => {}} />;
    const r = render(pane(120, 40));
    await tick(20);
    const t = opened[0]!;
    const row = (n: number) => t.buffer.active.getLine(n)!.translateToString(true);
    expect([t.cols, t.rows]).toEqual([120, 40]);
    expect(row(0)).toBe(`left${" ".repeat(111)}right`);
    expect(row(39)).toBe("status");

    // Another device shrinks the PTY, and the program redraws for it.
    r.rerender(pane(60, 20));
    expect([t.cols, t.rows]).toEqual([60, 20]);
    act(() => d.appendOutput(s.id, "\x1b[2J\x1b[1;56Hright\x1b[20;1Hstatus"));
    await tick(120);
    expect(row(0)).toBe(`${" ".repeat(55)}right`);
    expect(row(19)).toBe("status");
    expect(d.callsOf("resizeSession")).toEqual([]);
  });
});

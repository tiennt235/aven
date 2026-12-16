import { describe, expect, it } from "vitest";
import { AvenClient } from "@aven/protocol";
import { TerminalLink, type TerminalSink } from "./terminalLink.js";
import { FakeDaemon } from "./test/fakeDaemon.js";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function recorder() {
  const out: string[] = [];
  const dec = new TextDecoder();
  const rec = { text: () => out.join(""), exits: [] as number[], messages: [] as (string | null)[] };
  const sink: TerminalSink = {
    output: (d) => out.push(dec.decode(d)),
    exited: (c) => rec.exits.push(c),
    status: (m) => rec.messages.push(m),
  };
  return { rec, sink };
}

function setup() {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/src/aven" });
  const wt = [...d.worktrees.values()].find((w) => w.projectId === p.id)!;
  const s = d.addSession({ worktreeId: wt.id }, "hello\r\n$ ");
  return { d, s };
}

describe("TerminalLink", () => {
  it("replays scrollback, then streams live output and echoes writes", async () => {
    const { d, s } = setup();
    const { rec, sink } = recorder();
    const link = new TerminalLink(s.id, sink);
    link.setClient(new AvenClient(d.connect()));
    await tick();
    expect(rec.text()).toBe("hello\r\n$ ");

    link.write(new TextEncoder().encode("ls"));
    await tick();
    expect(rec.text()).toBe("hello\r\n$ ls");
    expect(d.callsOf("attachSession")).toEqual([expect.objectContaining({ sessionId: s.id, afterSeq: 0n })]);
    link.dispose();
  });

  it("resumes after its last seq on reconnect, without duplicating output", async () => {
    const { d, s } = setup();
    const { rec, sink } = recorder();
    const link = new TerminalLink(s.id, sink);
    const first = d.connect();
    link.setClient(new AvenClient(first));
    await tick();
    d.appendOutput(s.id, "one\r\n");
    await tick();

    // The link drops; output keeps coming while no one is attached.
    first.drop("socket closed");
    d.appendOutput(s.id, "two\r\n");
    link.setClient(new AvenClient(d.connect()));
    await tick();
    d.appendOutput(s.id, "three\r\n");
    await tick();

    expect(rec.text()).toBe("hello\r\n$ one\r\ntwo\r\nthree\r\n");
    const attaches = d.callsOf("attachSession") as { afterSeq: bigint }[];
    expect(attaches).toHaveLength(2);
    expect(attaches[1]!.afterSeq).toBeGreaterThan(0n);
    expect(rec.messages.filter(Boolean)).toEqual([]); // a dropped link is not an error to show
    link.dispose();
  });

  it("debounces resizes and re-sends the size after re-attaching", async () => {
    const { d, s } = setup();
    const { sink } = recorder();
    const link = new TerminalLink(s.id, sink, 10);
    link.setClient(new AvenClient(d.connect()));
    link.resize(80, 24);
    link.resize(100, 30);
    link.resize(120, 40);
    await tick(30);
    expect(d.callsOf("resizeSession")).toEqual([expect.objectContaining({ cols: 120, rows: 40 })]);

    link.setClient(new AvenClient(d.connect()));
    await tick();
    expect(d.callsOf("resizeSession")).toHaveLength(2);
    link.dispose();
  });

  it("claim re-sends a size another device changed; a hidden pane does not resend after a reconnect", async () => {
    const { d, s } = setup();
    const { sink } = recorder();
    const link = new TerminalLink(s.id, sink, 10);
    link.setClient(new AvenClient(d.connect()));
    link.resize(120, 40);
    await tick(30);
    // The same size again is skipped (no change on this device) ...
    link.resize(120, 40);
    await tick(30);
    expect(d.callsOf("resizeSession")).toHaveLength(1);
    // ... but a claim (this pane shown or focused) sends it: a phone may have shrunk the PTY meanwhile.
    link.claim(120, 40);
    await tick(30);
    expect(d.callsOf("resizeSession")).toHaveLength(2);

    // Hidden, a reconnect keeps quiet: the device in use owns the size.
    link.setShown(false);
    link.setClient(new AvenClient(d.connect()));
    await tick(30);
    expect(d.callsOf("resizeSession")).toHaveLength(2);
    link.dispose();
  });

  it("reports exit, and a missing session as a quiet message", async () => {
    const { d, s } = setup();
    const { rec, sink } = recorder();
    const link = new TerminalLink(s.id, sink);
    link.setClient(new AvenClient(d.connect()));
    await tick();
    d.exitSession(s.id, 3);
    await tick();
    expect(rec.exits).toEqual([3]);

    const gone = recorder();
    const l2 = new TerminalLink("ses_missing", gone.sink);
    l2.setClient(new AvenClient(d.connect()));
    await tick();
    expect(gone.rec.messages.at(-1)).toBe("session not found");
    link.dispose();
    l2.dispose();
  });
});

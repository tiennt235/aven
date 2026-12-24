import { describe, expect, it } from "vitest";
import type { Notice, NoticeKind } from "../notifications.js";
import { defaultSettings } from "../settings.js";
import { banners, SUMMARY_ID } from "./banners.js";

const s = defaultSettings();
const verbs: Partial<Record<NoticeKind, string>> = { "needs-input": "Needs input", "agent-done": "Finished", "agent-error": "Failed" };
const notice = (kind: NoticeKind, subject: string, more: Partial<Notice> = {}): Notice => ({
  id: `${subject}:${kind}`,
  kind,
  machine: "m1",
  title: `Task ${subject}`,
  verb: verbs[kind] ?? kind,
  where: "aven / fix-login",
  detail: "Allow Bash: pnpm test",
  atUnixMs: 1,
  target: { kind: "session", machine: "m1", worktreeId: "w", sessionId: subject },
  group: `agent:${subject}`,
  ...more,
});
const kinds = (list: Notice[], over: Partial<typeof s> = {}) => banners(list, { ...s, ...over }, null).map((b) => b.notices[0]!.kind);

describe("banners", () => {
  it("says what, what happened, where and what it wants; only attention has a sound", () => {
    const [b] = banners([notice("needs-input", "a")], s, () => "delulu");
    expect(b!.notification).toEqual({ id: "agent:a", title: "Task a", subtitle: "Needs input · aven / fix-login · delulu", body: "Allow Bash: pnpm test", silent: false });
    expect(banners([notice("agent-done", "a")], s, null)[0]!.notification).toMatchObject({ subtitle: "Finished · aven / fix-login", silent: true });
  });

  it("keeps passing checks, copies and worker messages in the inbox", () => {
    const quiet: NoticeKind[] = ["checks-passing", "transfer-done", "transfer-failed", "worker-done", "worker-question", "worker-failed"];
    for (const k of quiet) expect(kinds([notice(k, "a")])).toEqual([]);
  });

  it("follows each switch, and the main one", () => {
    const all = [notice("needs-input", "a"), notice("agent-done", "b"), notice("checks-failing", "c")];
    expect(kinds(all)).toEqual(["needs-input", "agent-done", "checks-failing"]);
    expect(kinds(all, { osNotifyAttention: false })).toEqual(["agent-done", "checks-failing"]);
    expect(kinds(all, { osNotifyFinished: false })).toEqual(["needs-input", "checks-failing"]);
    expect(kinds(all, { osNotifyPrs: false })).toEqual(["needs-input", "agent-done"]);
    expect(kinds(all, { osNotify: false })).toEqual([]);
  });

  it("follows the sound choice", () => {
    const silent = (k: NoticeKind, osNotifySound: typeof s.osNotifySound) => banners([notice(k, "a")], { ...s, osNotifySound }, null)[0]!.notification.silent;
    expect([silent("agent-done", "all"), silent("needs-input", "never"), silent("agent-error", "attention")]).toEqual([false, true, false]);
  });

  it("sends one per subject, its latest state", () => {
    expect(kinds([notice("needs-input", "a"), notice("agent-done", "a")])).toEqual(["agent-done"]);
    // The latest is not worth a banner: neither is the state it left.
    expect(kinds([notice("checks-failing", "a"), notice("checks-passing", "a")])).toEqual([]);
  });

  it("sums up four or more", () => {
    const list = [notice("needs-input", "a"), notice("agent-done", "b"), notice("agent-done", "c"), notice("agent-done", "d")];
    const out = banners(list, s, () => "delulu");
    expect(out).toHaveLength(1);
    expect(out[0]!.notices).toHaveLength(4);
    expect(out[0]!.notification).toEqual({ id: SUMMARY_ID, title: "4 agents have news", subtitle: "1 needs input · 3 finished · delulu", body: "Task a, Task b and 2 more", silent: false });
    expect(banners([...list.slice(1), notice("checks-failing", "p")], s, null)[0]!.notification).toMatchObject({ title: "4 updates", subtitle: "3 finished · 1 with failing checks", silent: true });
  });
});

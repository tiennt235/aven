import { describe, expect, it } from "vitest";
import { chipRefs, deleteMention, filterMentions, fuzzyScore, insertMention, mentionQuery, messageRefs, messageSegments, reconcile, type Mention, type MentionItem, type RefInit } from "./mentions.js";

const ref = (kind: string, label: string, id = label): RefInit => ({ kind, machineId: "", id, path: "", label });
const item = (section: MentionItem["section"], kind: string, label: string, rank = 0, detail = ""): MentionItem => ({ key: `${kind}:${label}`, section, ref: ref(kind, label), detail, rank });

describe("mention filtering", () => {
  const items = [
    item("machines", "machine", "laptop"),
    item("worktrees", "worktree", "fix-login", 0),
    item("worktrees", "worktree", "auth-refactor", 10),
    item("worktrees", "project", "aven", 15, "project"),
    item("agents", "agent", "Claude Code · fix-login", 1, "working"),
    item("agents", "terminal", "make test · auth-refactor", 13, "terminal"),
    item("prs", "pr", "#12 Fix login", 0),
    item("prs", "check", "test (#12)", 1, "failure check"),
  ];

  it("lists every section in a fixed order, nearest first, with nothing typed", () => {
    expect(filterMentions(items, "").map((i) => i.ref.label)).toEqual([
      "Claude Code · fix-login",
      "make test · auth-refactor",
      "fix-login",
      "auth-refactor",
      "aven",
      "#12 Fix login",
      "test (#12)",
      "laptop",
    ]);
  });

  it("matches fuzzily, prefix and word starts first", () => {
    expect(filterMentions(items, "login").map((i) => i.ref.label)).toEqual(["Claude Code · fix-login", "fix-login", "#12 Fix login"]);
    expect(filterMentions(items, "fl").map((i) => i.ref.label)).toContain("fix-login");
    expect(filterMentions(items, "AUTH").map((i) => i.ref.label)).toEqual(["make test · auth-refactor", "auth-refactor"]);
    expect(filterMentions(items, "zzz")).toEqual([]);
    // The detail matches too, below a label match.
    expect(filterMentions(items, "failure").map((i) => i.ref.label)).toEqual(["test (#12)"]);
    expect(fuzzyScore("fix", "fix-login")).toBeGreaterThan(fuzzyScore("fix", "#12 Fix login"));
    expect(fuzzyScore("xf", "fix")).toBe(-1);
  });
});

describe("the composer's mentions", () => {
  it("finds the @query at the caret, not inside a word or a mention", () => {
    expect(mentionQuery("ask @fi", 7, [])).toEqual({ start: 4, query: "fi" });
    expect(mentionQuery("@", 1, [])).toEqual({ start: 0, query: "" });
    expect(mentionQuery("mail me@x", 9, [])).toBeNull();
    expect(mentionQuery("@a b", 4, [])).toBeNull();
    expect(mentionQuery("@fix-login ", 10, [{ start: 0, end: 10, ref: ref("worktree", "fix-login") }])).toBeNull();
  });

  it("puts the pick in place of the query, with a space, and moves later mentions", () => {
    const later: Mention = { start: 8, end: 13, ref: ref("machine", "devb") };
    const r = insertMention("see @fi @devb", [later], { start: 4, query: "fi" }, ref("worktree", "fix-login"));
    expect(r.text).toBe("see @fix-login @devb");
    expect(r.caret).toBe(15);
    expect(r.mentions.map((m) => r.text.slice(m.start, m.end))).toEqual(["@fix-login", "@devb"]);
  });

  it("removes a mention whole on Backspace or Delete, and only then", () => {
    const m: Mention = { start: 4, end: 14, ref: ref("worktree", "fix-login") };
    const text = "see @fix-login now";
    const back = deleteMention(text, [m], 14, "Backspace")!;
    expect(back).toEqual({ text: "see  now", mentions: [], caret: 4 });
    expect(deleteMention(text, [m], 4, "Delete")!.text).toBe("see  now");
    expect(deleteMention(text, [m], 9, "Backspace")!.text).toBe("see  now");
    expect(deleteMention(text, [m], 15, "Backspace")).toBeNull();
    expect(deleteMention(text, [m], 4, "Backspace")).toBeNull();
    expect(deleteMention(text, [m], 14, "Delete")).toBeNull();
  });

  it("keeps mentions atomic across any edit (a phone's delete, a cut, typing inside)", () => {
    const ms: Mention[] = [
      { start: 0, end: 4, ref: ref("worktree", "abc") },
      { start: 5, end: 9, ref: ref("machine", "box") },
    ];
    const text = "@abc @box!";
    // Typing before: both move.
    let r = reconcile(text, `x${text}`, ms, 1);
    expect(r.mentions.map((m) => [m.start, m.end])).toEqual([
      [1, 5],
      [6, 10],
    ]);
    // Deleting the last character of the first (no keydown, as on Android): the rest of it goes too.
    r = reconcile(text, "@ab @box!", ms, 3);
    expect(r).toEqual({ text: " @box!", mentions: [{ start: 1, end: 5, ref: ms[1]!.ref }], caret: 0 });
    // Typing inside the second: it goes whole, the typed character stays.
    r = reconcile(text, "@abc @bQox!", ms, 8);
    expect(r.text).toBe("@abc Q!");
    expect(r.mentions).toHaveLength(1);
    expect(r.caret).toBe(6);
    // A selection over both replaced by text.
    r = reconcile(text, "@aZox!", ms, 3);
    expect(r.text).toBe("Z!");
    expect(r.mentions).toEqual([]);
    // Typing right after a mention keeps it.
    r = reconcile(text, "@abc, @box!", ms, 5);
    expect(r.mentions.map((m) => r.text.slice(m.start, m.end))).toEqual(["@abc", "@box"]);
  });

  it("sends each referenced item once: mentions, then attachments", () => {
    const wt = ref("worktree", "fix-login");
    const refs = messageRefs(
      [
        { start: 0, end: 10, ref: wt },
        { start: 15, end: 25, ref: wt },
      ],
      [
        { key: "s", ref: { kind: "selection", machineId: "", id: "ses_1", path: "", label: "Selection (1 line)", text: "FAIL" } },
        { key: "i", ref: ref("image", "shot.png"), image: { mediaType: "image/png", data: new Uint8Array([1]), url: "blob:x" } },
      ],
    );
    expect(refs.map((r) => r.kind)).toEqual(["worktree", "selection"]);
  });
});

describe("the sent message", () => {
  it("draws mentions inline and the rest as chips", () => {
    const refs = [
      { kind: "worktree", label: "fix-login", note: "" },
      { kind: "file", label: "big.txt", note: "trimmed: first 24 KiB of 64 KiB" },
      { kind: "selection", label: "Selection (2 lines)", note: "" },
      { kind: "agent", label: "Codex · gone", note: "could not attach: no agent" },
    ];
    const text = "why does @fix-login fail? see @big.txt and @fix-login again";
    const segs = messageSegments(text, refs);
    expect(segs.map((s) => ("ref" in s ? `[${s.text}]` : s.text)).join("")).toBe("why does [@fix-login] fail? see [@big.txt] and @fix-login again");
    expect(chipRefs(text, refs).map((r) => r.label)).toEqual(["Selection (2 lines)", "Codex · gone"]);
  });
});

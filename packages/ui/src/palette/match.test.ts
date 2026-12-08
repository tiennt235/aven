import { describe, expect, it } from "vitest";
import { bestScore, fuzzyScore } from "./match.js";
import { search, type PaletteItem } from "./items.js";

const rank = (q: string, texts: string[]) =>
  texts
    .map((t) => ({ t, s: fuzzyScore(q, t) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => b.s! - a.s!)
    .map((x) => x.t);

describe("fuzzyScore", () => {
  it("matches characters in order, case ignored", () => {
    expect(fuzzyScore("FL", "fix-login")).not.toBeNull();
    expect(fuzzyScore("lf", "fix-login")).toBeNull();
    expect(fuzzyScore("xyz", "fix-login")).toBeNull();
    expect(fuzzyScore("", "anything")).toBe(0);
  });

  it("ranks prefixes and substrings over scattered matches", () => {
    expect(rank("set", ["Settings", "Reset tokens", "agents › profiles set"])[0]).toBe("Settings");
    expect(rank("log", ["lxoxg", "catalog", "aven / fix-login"])).toEqual(["aven / fix-login", "catalog", "lxoxg"]);
  });

  it("prefers word starts: initials find the words", () => {
    expect(rank("fl", ["folder", "fix-login"])[0]).toBe("fix-login");
    expect(rank("ap", ["Agents › Profiles", "maps"])[0]).toBe("Agents › Profiles");
    expect(rank("nw", ["New worktree", "Knowledge new"])[0]).toBe("New worktree");
  });

  it("still matches when jumping to a word start would strand the rest", () => {
    // "b" at a word start comes after the only "c".
    expect(fuzzyScore("abc", "abc-b")).not.toBeNull();
    expect(fuzzyScore("ac", "abc b")).not.toBeNull();
  });

  it("lets keywords match at a lower score than the label", () => {
    const label = bestScore("fix", ["fix-login"])!;
    const keyword = bestScore("fix", ["aven / main", "fix-login"])!;
    expect(keyword).toBeLessThan(label);
    expect(bestScore("zzz", ["a", "b"])).toBeNull();
  });
});

describe("search", () => {
  const item = (id: string, group: PaletteItem["group"], label: string, keywords?: string[]): PaletteItem => ({ id, group, label, keywords, run: () => {} });
  const items = [
    item("go:home", "Go to", "Home"),
    item("go:settings", "Go to", "Settings"),
    item("create:new-worktree", "Actions", "New worktree"),
    item("wt:1", "Worktrees", "aven / fix-login", ["fix-login", "/w/fix-login"]),
    item("wt:2", "Worktrees", "aven / main"),
    item("agent:1", "Agents", "claude-code · aven / fix-login"),
  ];

  it("puts recent items first when the query is empty, then the groups", () => {
    const s = search(items, "", ["wt:2", "gone"]);
    expect(s.map((x) => x.group)).toEqual(["Recent", "Actions", "Go to", "Worktrees", "Agents"]);
    expect(s[0]!.items.map((i) => i.id)).toEqual(["wt:2"]);
    // Not listed twice.
    expect(s.find((x) => x.group === "Worktrees")!.items.map((i) => i.id)).toEqual(["wt:1"]);
  });

  it("groups matches and leads with the group of the best one", () => {
    const s = search(items, "fix", []);
    expect(s.map((x) => x.group)).toEqual(["Worktrees", "Agents"]);
    expect(search(items, "sett", [])[0]!.items[0]!.id).toBe("go:settings");
    expect(search(items, "qqq", [])).toEqual([]);
  });
});

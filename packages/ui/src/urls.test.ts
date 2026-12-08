import { describe, expect, it } from "vitest";
import { isOpenable } from "./urls.js";

describe("isOpenable", () => {
  it("opens web, file and Obsidian note links", () => {
    for (const url of [
      "https://example.com/a",
      "http://localhost:5173/",
      "file:///tmp/report.html",
      "obsidian://open?vault=team-notes&file=Inbox%2FRetry%20budgets.md",
      "obsidian://open/?vault=team-notes",
    ]) {
      expect(isOpenable(url), url).toBe(true);
    }
  });

  it("refuses other schemes and other Obsidian actions", () => {
    for (const url of [
      "javascript:alert(1)",
      "vscode://file/x",
      "obsidian://new?vault=v&content=x",
      "obsidian://adv-uri?vault=v&commandid=x",
      "obsidian://open/elsewhere?vault=v",
      "obsidian:open",
      "",
    ]) {
      expect(isOpenable(url), url).toBe(false);
    }
  });
});

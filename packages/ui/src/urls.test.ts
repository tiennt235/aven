import { describe, expect, it } from "vitest";
import { isExternal, isOpenable } from "./urls.js";

describe("isOpenable", () => {
  it("opens web and mail links from sessions", () => {
    for (const url of ["https://example.com/a", "http://localhost:5173/", "mailto:dev@example.com"]) {
      expect(isOpenable(url), url).toBe(true);
      expect(isExternal(url), url).toBe(true);
    }
  });

  it("opens Obsidian note links only from Aven itself", () => {
    for (const url of ["obsidian://open?vault=team-notes&file=Inbox%2FRetry%20budgets.md", "obsidian://open/?vault=team-notes"]) {
      expect(isOpenable(url), url).toBe(false);
      expect(isExternal(url), url).toBe(true);
    }
  });

  it("refuses file links, other schemes and other Obsidian actions", () => {
    for (const url of [
      "file:///tmp/report.html",
      "file:///Applications/Calculator.app",
      "file://server/share/x.txt",
      "javascript:alert(1)",
      "vscode://file/x",
      "obsidian://new?vault=v&content=x",
      "obsidian://adv-uri?vault=v&commandid=x",
      "obsidian://open/elsewhere?vault=v",
      "obsidian:open",
      "",
    ]) {
      expect(isOpenable(url), url).toBe(false);
      expect(isExternal(url), url).toBe(false);
    }
  });
});

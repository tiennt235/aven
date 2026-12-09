import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({}));
const { isExternalUrl } = await import("./browser");

describe("isExternalUrl", () => {
  it("opens web, mail and Obsidian note links", () => {
    for (const url of [
      "https://example.com/a",
      "http://127.0.0.1:3000/",
      "mailto:dev@example.com",
      "obsidian://open?vault=team-notes&file=Inbox%2FRetry%20budgets.md",
      "obsidian://open/?vault=team-notes",
    ]) {
      expect(isExternalUrl(url), url).toBe(true);
    }
  });

  it("refuses other schemes and other Obsidian actions", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///home/dev/notes.md",
      "file:///Applications/Calculator.app",
      "file://server/share/x.txt",
      "smb://server/share",
      "ssh://host",
      "vscode://file/x",
      "obsidian://new?vault=v&content=x",
      "obsidian://adv-uri?vault=v&commandid=x",
      "obsidian://open/elsewhere?vault=v",
      "obsidian:open",
      "not a url",
    ]) {
      expect(isExternalUrl(url), url).toBe(false);
    }
  });
});

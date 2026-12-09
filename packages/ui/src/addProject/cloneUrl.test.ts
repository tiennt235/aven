import { describe, expect, it } from "vitest";
import { joinDest, parseRepo } from "./cloneUrl.js";

describe("parseRepo", () => {
  it.each([
    ["octocat/Hello-World", "Hello-World", "octocat/Hello-World"],
    ["octocat/Hello-World.git", "Hello-World", "octocat/Hello-World"],
    ["github.com/octocat/Hello-World", "Hello-World", "octocat/Hello-World"],
    ["https://github.com/octocat/Hello-World", "Hello-World", "octocat/Hello-World"],
    ["https://github.com/octocat/Hello-World.git", "Hello-World", "octocat/Hello-World"],
    ["https://github.com/octocat/Hello-World/tree/main/src", "Hello-World", "octocat/Hello-World"],
    ["git@github.com:octocat/Hello-World.git", "Hello-World", "octocat/Hello-World"],
    ["git@gitlab.com:group/proj.git", "proj", ""],
    ["https://gitlab.com/group/sub/proj.git", "proj", ""],
    ["ssh://git@example.com/srv/proj.git", "proj", ""],
    ["file:///srv/git/proj.git", "proj", ""],
    ["/srv/git/proj.git", "proj", ""],
  ])("%s", (input, name, github) => {
    expect(parseRepo(input)).toEqual({ name, github });
  });

  it.each(["", "octocat", "https://github.com/octocat", "ftp://x/y.git", "a b/c", "-u"])("rejects %j", (input) => {
    expect(parseRepo(input)).toBeNull();
  });

  it("joins destinations", () => {
    expect(joinDest("~/aven", "x")).toBe("~/aven/x");
    expect(joinDest("~/aven/", "x")).toBe("~/aven/x");
    expect(joinDest("/", "x")).toBe("/x");
  });
});

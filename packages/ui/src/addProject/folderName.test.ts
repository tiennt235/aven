import { describe, expect, it } from "vitest";
import { folderNameProblem } from "./folderName.js";

describe("folderNameProblem", () => {
  it.each(["my-app", "aven desktop", "v1.2", ".config", "snake_case"])("accepts %s", (n) => expect(folderNameProblem(n)).toBeNull());
  it("says nothing for an empty name", () => expect(folderNameProblem("")).toBeNull());
  it.each([
    ["a/b", "can’t contain / or \\"],
    ["a\\b", "can’t contain / or \\"],
    [" lead", "space at the start or end"],
    ["trail ", "space at the start or end"],
    [".", "can’t be a folder name"],
    ["..", "can’t be a folder name"],
  ])("refuses %s", (n, msg) => expect(folderNameProblem(n)).toContain(msg));
  it("refuses a name already in the folder", () => {
    expect(folderNameProblem("src", ["docs", "src"])).toBe("A folder named “src” is already here.");
    expect(folderNameProblem("Src", ["src"])).toBeNull();
  });
});

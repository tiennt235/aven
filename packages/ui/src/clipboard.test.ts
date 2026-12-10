import { describe, expect, it } from "vitest";
import { copyFailure } from "./clipboard.js";

describe("copyFailure", () => {
  it("turns Chromium's focus refusal into an instruction", () => {
    const e = new DOMException("Failed to execute 'writeText' on 'Clipboard': Document is not focused.", "NotAllowedError");
    expect(copyFailure(e)).toBe("click the window and try again");
    expect(copyFailure(new Error("Document is not focused."))).toBe("click the window and try again");
  });
  it("keeps other reasons", () => {
    expect(copyFailure(new Error("disk full"))).toContain("disk full");
  });
});

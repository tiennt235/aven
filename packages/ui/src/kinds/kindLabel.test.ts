import { create } from "@bufbuild/protobuf";
import { AgentKindSchema } from "@aven/protocol";
import { describe, expect, it } from "vitest";
import { kindLabel } from "./kindLabel.js";

describe("kindLabel", () => {
  it("names the kinds Aven knows by their products", () => {
    expect(kindLabel("claude-code")).toBe("Claude Code");
    expect(kindLabel("codex")).toBe("Codex");
    expect(kindLabel("gemini")).toBe("Gemini CLI");
  });
  it("takes the daemon's display name for other kinds, and the id last", () => {
    const kinds = [create(AgentKindSchema, { id: "aider", displayName: "Aider" })];
    expect(kindLabel("aider", kinds)).toBe("Aider");
    expect(kindLabel("aider")).toBe("aider");
  });
});

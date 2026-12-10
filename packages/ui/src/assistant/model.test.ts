import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { AssistantToolCallSchema } from "@aven/protocol";
import { activityLine, appLinksThrough, classifyError, openInAppLink, parseAppLink, restrictLinks } from "./model.js";

const tool = (name: string, summary: string, isError = false, argumentsJson = "{}") => create(AssistantToolCallSchema, { name, summary, isError, argumentsJson });

describe("assistant model", () => {
  it("joins a turn's tool summaries into one line", () => {
    expect(activityLine([tool("list_agents", "Read 3 agents"), tool("get_check_log", "Read 1 check log")])).toBe("Read 3 agents, 1 check log");
    expect(activityLine([tool("search_notes", "Searched notes for release"), tool("list_agents", "Read 2 agents"), tool("get_pull_request", "", true)])).toBe(
      "Searched notes for release, Read 2 agents, 1 failed",
    );
    expect(activityLine([tool("list_ports", "")])).toBe("list ports");
    // Proposals are cards of their own: two or more count, so the line never runs out of room.
    expect(activityLine([tool("list_agents", "Read 2 agents"), tool("start_agent", "Proposed: Start agent reviewer on fix-login"), tool("stop_agent", "Proposed: Stop agent Codex")])).toBe(
      "Read 2 agents, Proposed 2 actions",
    );
    expect(activityLine([tool("stop_agent", "Proposed: Stop agent Codex")])).toBe("Proposed: Stop agent Codex");
  });

  it("sorts run errors into the states the panel explains", () => {
    expect(classifyError('"claude" not found on PATH: install it and log in first').kind).toBe("cli-missing");
    expect(classifyError("Not logged in · Please run /login").kind).toBe("not-logged-in");
    expect(classifyError("the reply took longer than 5m0s and was stopped").kind).toBe("timeout");
    expect(classifyError("a reply is already running in this thread; stop it first").kind).toBe("busy");
    expect(classifyError("exit status 2").kind).toBe("failed");
  });

  it("keeps only http(s) and in-app links, and drops images", () => {
    const html = restrictLinks(
      '<p><a href="https://x.dev">web</a> <a href="#aven://worktree/wt_1?machine=m1">wt</a> <a href="javascript:alert(1)">js</a> <a href="/etc/passwd">rel</a> <img src="https://x.dev/t.png" alt="pic"></p>',
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect([...doc.querySelectorAll("a")].map((a) => [a.textContent, a.dataset.link])).toEqual([
      ["web", "web"],
      ["wt", "app"],
    ]);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("js");
    expect(doc.body.textContent).toContain("pic");
    expect(appLinksThrough("[a](aven://agent/agt_1) [b](https://x)")).toBe("[a](#aven://agent/agt_1) [b](https://x)");
    expect(parseAppLink("#aven://worktree/wt_1?machine=m1")).toEqual({ kind: "worktree", id: "wt_1", machine: "m1" });
    expect(parseAppLink("aven://shell/rm")).toBeNull();
  });

  it("turns open_in_app calls into in-app links", () => {
    expect(openInAppLink(tool("open_in_app", "", false, '{"target":"aven://pr/wt_9"}'))?.link).toEqual({ kind: "pr", id: "wt_9", machine: "" });
    expect(openInAppLink(tool("open_in_app", "", false, '{"target":{"kind":"agent","id":"agt_2","machine":"m1"},"label":"Open the reviewer"}'))).toEqual({
      link: { kind: "agent", id: "agt_2", machine: "m1" },
      label: "Open the reviewer",
    });
    expect(openInAppLink(tool("open_in_app", "", false, '{"target":"file:///etc"}'))).toBeNull();
    expect(openInAppLink(tool("list_agents", "Read 1 agent"))).toBeNull();
  });
});

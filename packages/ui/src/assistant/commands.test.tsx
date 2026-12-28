import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AssistantActionStatus } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { sidebar } from "../test/nav.js";

// run_command: the card with its output, the lines of commands that ran
// without one, and the "Run commands without asking" switch.

async function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByRole("button", { name: /^Ask Aven/ }));
  await screen.findByRole("complementary", { name: "Aven assistant" });
}
const panel = () => within(screen.getByRole("complementary", { name: "Aven assistant" }));

function thread(d: FakeDaemon, tools: NonNullable<Parameters<FakeDaemon["assistant"]["addThread"]>[1]>[number]["tools"] = []) {
  const th = d.assistant.addThread("Test it", [
    { role: "user", text: "Test it" },
    { role: "assistant", text: "Here.", tools },
  ]);
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
  return th;
}

describe("assistant commands", () => {
  it("shows the exact command, then its exit code and output", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const th = thread(d);
    d.assistant.addAction(th.id, 2, { tool: "run_command", title: "Run a command", machineName: "devbox", paramsJson: JSON.stringify({ command: "make test && echo ok", cwd: "~/src" }) });
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Exit code 2", exit_code: 2, output: "FAIL one\n", truncated: true }) });
    await start(d);
    const card = await panel().findByRole("region", { name: "Run a command" });
    expect(card.textContent).toContain("make test && echo ok");
    expect(card.textContent).toContain("on devbox");
    expect(card.textContent).toContain("~/src");
    fireEvent.click(within(card).getByRole("button", { name: "Run" }));
    expect((await within(card).findByRole("group", { name: "Output" })).textContent).toBe("FAIL one");
    const end = within(card).getByText("Exit code 2");
    expect(end.className).toContain("bad");
    expect(card.textContent).toContain("left out");
    expect(d.assistant.actions.values().next().value!.status).toBe(AssistantActionStatus.DONE);
  });

  it("lists commands that ran without a card, apart from the other tools", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    thread(d, [
      { name: "list_projects", summary: "Read 1 project" },
      { name: "run_command", summary: "Ran df -h", command: { command: "df -h", machineName: "laptop", cwd: "/home/dev", reason: "read_only", result: { output: "disk\n", exitCode: 0 } } },
      { name: "run_command", summary: "Ran make", command: { command: "make", machineName: "laptop", cwd: "/w", reason: "auto", result: { output: "", exitCode: 2 } } },
      { name: "run_command", summary: "Ran sleep 9", isError: true, command: { command: "sleep 9", machineName: "laptop", reason: "auto", error: "Stopped before it finished." } },
    ]);
    await start(d);
    const list = within(await panel().findByRole("list", { name: "Commands" }));
    expect(panel().getByRole("button", { name: "Read 1 project" })).toBeTruthy();
    const items = list.getAllByRole("listitem");
    expect(items.map((x) => x.textContent)).toEqual([
      "df -hexit 0Read-only on laptop in /home/devdisk",
      "makeexit 2Ran without asking on laptop in /wNo output",
      "sleep 9did not finishRan without asking on laptopStopped before it finished.",
    ]);
    fireEvent.click(list.getByRole("button", { name: /df -h/ }));
    expect(items[0]!.textContent).toBe("df -hexit 0");
  });

  it("switches from the header, marks the panel while on, and turns off in one click", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.assistant.settings.model = "opus";
    await start(d);
    const toggle = await panel().findByRole("button", { name: "Run commands without asking" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(panel().queryByText("Auto-run on")).toBeNull();
    expect(panel().getByText(/changes nothing without asking/)).toBeTruthy();
    fireEvent.click(toggle);
    await panel().findByText("Auto-run on");
    expect(d.assistant.settings).toMatchObject({ commandMode: "auto", model: "opus", webSearch: true });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(panel().queryByText(/changes nothing without asking/)).toBeNull();
    // It stays in sight in the history too.
    fireEvent.click(panel().getByRole("button", { name: "History" }));
    fireEvent.click(panel().getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(panel().queryByText("Auto-run on")).toBeNull());
    expect(d.assistant.settings.commandMode).toBe("ask");
  });

  it("follows the switch changed in another window, and hides it for an older daemon", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    await start(d);
    await panel().findByRole("button", { name: "Run commands without asking" });
    act(() => void d.assistant.setSettings("claude-code", "", { commandMode: "auto" }));
    await panel().findByText("Auto-run on");
    act(() => {
      d.assistant.settings.commandMode = "";
      d.assistant.setSettings("claude-code", "");
    });
    await waitFor(() => expect(panel().queryByRole("button", { name: "Run commands without asking" })).toBeNull());
  });
});

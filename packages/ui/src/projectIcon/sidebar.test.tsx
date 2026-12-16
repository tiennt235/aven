import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openPage, sidebar } from "../test/nav.js";
import { resetAvatars } from "./avatars.js";

afterEach(() => resetAvatars());

/** aven on GitHub (owner acme, with an avatar), my-tools on GitHub (no avatar), notes without a remote. */
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.avatars.set("acme", new Uint8Array([137, 80, 78, 71]));
  const aven = d.addProject({ path: "/src/aven", originUrl: "git@github.com:acme/aven.git" });
  d.addProject({ path: "/src/my-tools", originUrl: "https://github.com/someone-offline/my-tools.git" });
  d.addProject({ path: "/src/notes" });
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  return { d, aven };
}

const rowOf = (name: string) => within(sidebar()).getByText(name).closest("button")!;

describe("project icons", () => {
  it("shows the GitHub owner's avatar, else a monogram, left of each project name", async () => {
    const { d } = seeded();
    await within(sidebar()).findByText("notes");
    await waitFor(() => expect(rowOf("aven").querySelector("img.project-icon")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw=="));
    // An owner without an avatar (offline, unknown) falls back quietly.
    await waitFor(() => expect(d.callsOf("getGithubAvatar").map((c) => (c as { owner: string }).owner)).toContain("someone-offline"));
    expect(rowOf("my-tools").querySelector("svg.project-icon text")?.textContent).toBe("MT");
    expect(rowOf("notes").querySelector("svg.project-icon text")?.textContent).toBe("NO");
    // No remote: nothing asked.
    expect(d.callsOf("getGithubAvatar").map((c) => (c as { owner: string }).owner).sort()).toEqual(["acme", "someone-offline"]);
    // Decorative: the row's name is still the project name.
    expect(within(sidebar()).getByRole("button", { name: "aven" })).toBe(rowOf("aven"));
  });

  it("lists the projects as icons in the collapsed rail; one opens its main checkout", async () => {
    const { aven } = seeded();
    await within(sidebar()).findByText("notes");
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Collapse sidebar" }));
    const rail = within(sidebar()).getByRole("list", { name: "Projects on laptop" });
    const buttons = within(rail).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["aven", "my-tools", "notes"]);
    expect(buttons[2]!.querySelector("svg.project-icon")?.getAttribute("width")).toBe("20");
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("main"));
    expect(buttons[0]!.getAttribute("aria-current")).toBe("true");
    expect(aven.name).toBe("aven");
  });

  it("shows the icon in the Projects page table", async () => {
    seeded();
    await within(sidebar()).findByText("notes");
    openPage("Projects");
    const table = await within(main()).findByRole("table");
    await waitFor(() => expect(table.querySelectorAll(".project-icon")).toHaveLength(3));
  });
});

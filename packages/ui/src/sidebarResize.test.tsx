import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "./App.js";
import { loadNavPrefs } from "./nav.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

function start() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.addProject({ path: "/src/aven" });
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const shell = () => document.querySelector(".shell") as HTMLElement;
const width = () => shell().style.getPropertyValue("--sidebar-w");

describe("sidebar resize", () => {
  it("resizes from its right edge by keyboard between 200 and 400px, resets on double-click, and remembers the width", async () => {
    start();
    await within(sidebar()).findByText("main");
    const handle = within(sidebar()).getByRole("separator", { name: "Resize sidebar" });
    expect([handle.getAttribute("aria-valuenow"), handle.getAttribute("aria-valuemin"), handle.getAttribute("aria-valuemax")]).toEqual(["240", "200", "400"]);
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.tabIndex).toBe(0);
    expect(width()).toBe("240px");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(width()).toBe("250px");
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(handle.getAttribute("aria-valuenow")).toBe("280");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(width()).toBe("270px");
    expect(loadNavPrefs().sidebarWidth).toBe(270);
    fireEvent.keyDown(handle, { key: "End" });
    expect(width()).toBe("400px");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(width()).toBe("400px");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(width()).toBe("200px");
    fireEvent.doubleClick(handle);
    expect(width()).toBe("240px");
    expect(loadNavPrefs().sidebarWidth).toBe(240);
  });

  it("drags with the pointer, clamped", async () => {
    start();
    const handle = await within(sidebar()).findByRole("separator", { name: "Resize sidebar" });
    fireEvent.pointerDown(handle, { button: 0, clientX: 240, pointerId: 1 });
    expect(handle.classList.contains("dragging")).toBe(true);
    fireEvent.pointerMove(handle, { clientX: 300, pointerId: 1 });
    expect(width()).toBe("300px");
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 1 });
    expect(width()).toBe("400px");
    fireEvent.pointerUp(handle, { clientX: 900, pointerId: 1 });
    expect(handle.classList.contains("dragging")).toBe(false);
    expect(loadNavPrefs().sidebarWidth).toBe(400);
  });

  it("keeps a remembered width, clamped, and has no handle while collapsed to the rail", async () => {
    localStorage.setItem("aven.nav", JSON.stringify({ sidebarWidth: 999 }));
    start();
    await within(sidebar()).findByText("main");
    expect(width()).toBe("400px");
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Collapse sidebar" }));
    expect(shell().classList.contains("rail")).toBe(true);
    expect(screen.queryByRole("separator", { name: "Resize sidebar" })).toBeNull();
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Expand sidebar" }));
    expect(within(sidebar()).getByRole("separator", { name: "Resize sidebar" }).getAttribute("aria-valuenow")).toBe("400");
  });
});

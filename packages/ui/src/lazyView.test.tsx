import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { lazyView } from "./lazyView.js";

const View = ({ name }: { name: string }) => <p>view {name}</p>;

describe("lazyView", () => {
  it("says it is loading in its frame, then shows the view; the next one shows at once", async () => {
    let done = (_: typeof View) => {};
    let loads = 0;
    const Lazy = lazyView<{ name: string }>(
      "terminal",
      () => (loads++, new Promise<typeof View>((r) => (done = r))),
      (p, state) => <div data-testid={p.name}>{state}</div>,
    );
    render(<Lazy name="a" />);
    expect(screen.getByTestId("a").textContent).toBe("Loading terminal…");
    await act(async () => done(View));
    expect(screen.getByText("view a")).toBeTruthy();
    expect(screen.queryByTestId("a")).toBeNull();
    render(<Lazy name="b" />);
    expect(screen.getByText("view b")).toBeTruthy();
    expect(loads).toBe(1);
  });

  it("a failed fetch keeps the app up and Retry fetches again", async () => {
    let up = false;
    const Lazy = lazyView<{ name: string }>("terminal", async () => {
      if (!up) throw new TypeError("Failed to fetch dynamically imported module");
      return View;
    });
    await expect(Lazy.preload()).rejects.toThrow("Failed to fetch");
    render(<Lazy name="a" />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the terminal.");
    up = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("view a")).toBeTruthy();
  });
});

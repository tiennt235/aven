import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { overlapsOverlay, useOverlay } from "./overlay.js";

afterEach(cleanup);

function at(el: HTMLElement | null, r: { left: number; top: number; width: number; height: number }) {
  if (!el) return;
  el.getBoundingClientRect = () => ({ ...r, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top, toJSON: () => r }) as DOMRect;
}

/** A floating window holding a web view slot. */
function Floating() {
  const ref = useRef<HTMLDivElement>(null);
  useOverlay(ref);
  return (
    <div
      ref={(el) => {
        at(el, { left: 0, top: 0, width: 400, height: 300 });
        ref.current = el;
      }}
      data-testid="win"
    >
      <div data-testid="slot" />
    </div>
  );
}

describe("overlapsOverlay", () => {
  it("counts floating UI over a view, but not the floating UI that holds it", () => {
    const { getByTestId } = render(<Floating />);
    const b = { x: 10, y: 40, width: 200, height: 200 };
    expect(overlapsOverlay(b)).toBe(true);
    expect(overlapsOverlay(b, getByTestId("slot"))).toBe(false);
    expect(overlapsOverlay(b, document.body)).toBe(true);
  });
});

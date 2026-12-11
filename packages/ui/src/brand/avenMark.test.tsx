import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AvenMark } from "./AvenMark.js";
import { MARK_DARK, MARK_LIGHT } from "./markSvg.js";

describe("AvenMark", () => {
  it("gives each mark its own gradient and clip ids, and every reference stays inside its mark", () => {
    const { container } = render(
      <>
        <AvenMark />
        <AvenMark size={32} />
      </>,
    );
    const marks = [...container.querySelectorAll("svg.aven-mark")];
    expect(marks).toHaveLength(2);
    const idsOf = (m: Element) => [...m.querySelectorAll("[id]")].map((e) => e.id);
    const [a, b] = marks.map(idsOf);
    expect(a!.length).toBeGreaterThan(5);
    expect(a!.filter((id) => b!.includes(id))).toEqual([]);
    for (const m of marks) {
      const refs = [...m.innerHTML.matchAll(/(?:url\(#|href="#)([^)"]+)/g)].map((r) => r[1]);
      expect(refs.length).toBeGreaterThan(5);
      for (const r of refs) expect(idsOf(m)).toContain(r);
    }
  });

  it("is decorative unless labelled", () => {
    const { container } = render(
      <>
        <AvenMark />
        <AvenMark label="Aven" />
      </>,
    );
    const [plain, named] = [...container.querySelectorAll("svg")];
    expect(plain!.getAttribute("aria-hidden")).toBe("true");
    expect(named!.getAttribute("role")).toBe("img");
    expect(named!.getAttribute("aria-label")).toBe("Aven");
  });

  it("is generated from brand/aven-mark.svg (rerun pnpm --filter @aven/web icons after editing it)", () => {
    const master = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "brand", "aven-mark.svg"), "utf8");
    for (const stop of master.matchAll(/stop-color="(#[0-9a-f]{3,6})"/g)) expect(MARK_DARK).toContain(`stop-color="${stop[1]}"`);
    expect(MARK_LIGHT).not.toEqual(MARK_DARK);
    expect(MARK_LIGHT.replace(/stop-color="[^"]+"/g, "")).toEqual(MARK_DARK.replace(/stop-color="[^"]+"/g, ""));
  });
});

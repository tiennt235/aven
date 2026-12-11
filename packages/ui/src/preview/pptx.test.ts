import { describe, expect, it } from "vitest";
import { fixture } from "../test/fixtures.js";
import { pptxOutline } from "./pptx.js";

describe("pptx outline", () => {
  it("lists slides in show order with titles, text, notes and pictures", () => {
    const s = pptxOutline(fixture("roadmap.pptx"));
    expect(s.map((x) => x.title)).toEqual(["Aven roadmap", "Remote machines", "Questions"]);
    expect(s[0]).toMatchObject({ n: 1, text: ["Files open in place", "Images diff inline"], notes: ["Open with the release date."] });
    expect(s[0]!.images.map((i) => [i.name, i.mime])).toEqual([["ppt/media/image1.png", "image/png"]]);
    expect(s[1]!.notes).toEqual(["Mention the ssh setup."]);
    expect(s[2]).toMatchObject({ text: [], notes: [], images: [] });
  });

  it("refuses a zip that is not a presentation", () => {
    expect(() => pptxOutline(fixture("bundle.zip"))).toThrow(/not a PowerPoint/);
  });
});

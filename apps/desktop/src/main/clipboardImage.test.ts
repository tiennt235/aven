import { describe, expect, it } from "vitest";
import { clipboardHasImage, clipboardImagePng, type ImageClipboard } from "./clipboardImage";

function fake(items: Record<string, Blob | string>[]): ImageClipboard {
  return {
    has: async (t) => items.some((i) => t in i),
    read: async () =>
      items.map((i) => ({
        types: Object.keys(i),
        getType: async (t: string) => i[t],
      })),
  };
}

describe("clipboard image", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

  it("reads a screenshot as PNG bytes", async () => {
    const c = fake([{ "image/png": new Blob([png], { type: "image/png" }) }]);
    expect(await clipboardHasImage(c)).toBe(true);
    expect(await clipboardImagePng(c)).toEqual(png);
  });

  it("has no image when the clipboard holds text", async () => {
    const c = fake([{ "text/plain": "hello" }]);
    expect(await clipboardHasImage(c)).toBe(false);
    expect(await clipboardImagePng(c)).toBeNull();
  });

  it("gives null for an empty image and a clipboard that fails", async () => {
    expect(await clipboardImagePng(fake([{ "image/png": new Blob([]) }]))).toBeNull();
    expect(await clipboardImagePng({ has: async () => false, read: () => Promise.reject(new Error("no clipboard")) })).toBeNull();
  });
});

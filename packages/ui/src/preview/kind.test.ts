import { describe, expect, it } from "vitest";
import { fixture } from "../test/fixtures.js";
import { fileType, isProgram, previewOf, sizeLimit, sniff, typeByName, MAX_AV_BYTES, MAX_MEDIA_BYTES } from "./kind.js";
import { looksBinary, MAX_VIEW_BYTES } from "../files.js";

const text = (s: string) => new TextEncoder().encode(s);

describe("file types", () => {
  it("names images, media, PDF and office files by extension, in any case", () => {
    for (const n of ["a.png", "A.PNG", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.avif", "g.bmp", "h.ico"]) expect(typeByName(n)?.view, n).toBe("image");
    expect(typeByName("x.pdf")?.view).toBe("pdf");
    for (const n of ["a.mp3", "a.wav", "a.ogg", "a.m4a", "a.FLAC"]) expect(typeByName(n)?.view, n).toBe("audio");
    for (const n of ["a.mp4", "a.webm", "a.MOV"]) expect(typeByName(n)?.view, n).toBe("video");
    expect(typeByName("r.docx")?.view).toBe("docx");
    expect(typeByName("r.docm")).toMatchObject({ view: "docx", macros: true });
    for (const n of ["a.xlsx", "a.xls", "a.ods", "a.xlsb"]) expect(typeByName(n)?.view, n).toBe("sheet");
    expect(typeByName("a.xlsm")).toMatchObject({ view: "sheet", macros: true });
    expect(typeByName("d.pptx")?.view).toBe("slides");
    for (const n of ["a.doc", "a.ppt", "a.key", "a.pages", "a.numbers", "a.woff2", "a.zip", "a.exe", "a.icns"]) expect(typeByName(n)?.view, n).toBe("binary");
    // SVG and CSV are text with a preview; source files say nothing by name.
    expect(typeByName("logo.svg")).toMatchObject({ view: "text", mime: "image/svg+xml" });
    expect(previewOf("logo.SVG")).toBe("svg");
    expect(previewOf("data.tsv")).toBe("table");
    expect(previewOf("README.md")).toBe("markdown");
    expect(typeByName("main.ts")).toBeNull();
  });

  it("opens text files without a known extension as text, by their bytes", () => {
    for (const n of ["Makefile", "Dockerfile", ".env.example", "LICENSE", ".bashrc", "pnpm.lock", "notes"]) {
      expect(fileType(n, text("KEY=value\nline two\n")).view, n).toBe("text");
    }
    // Text that happens to start like a magic number stays text.
    expect(fileType("README", text("MZ is a prefix here\n")).view).toBe("text");
    expect(fileType("empty", new Uint8Array()).view).toBe("text");
  });

  it("names binaries without an extension by their magic numbers", () => {
    expect(fileType("icon", fixture("icon-512.png"))).toMatchObject({ view: "image", mime: "image/png" });
    expect(fileType("doc", fixture("guide.pdf")).view).toBe("pdf");
    expect(fileType("sound", fixture("tone.wav")).view).toBe("audio");
    expect(fileType("report", fixture("report.docx")).view).toBe("docx");
    expect(fileType("budget", fixture("budget.xlsx")).view).toBe("sheet");
    expect(fileType("deck", fixture("roadmap.pptx")).view).toBe("slides");
    expect(fileType("b", fixture("bundle.zip"))).toMatchObject({ view: "binary", label: "ZIP archive", group: "archive" });
    expect(fileType("avend", fixture("avend"))).toMatchObject({ view: "binary", label: "ELF program", group: "program" });
    expect(fileType("font", fixture("Inter.woff2"))).toMatchObject({ view: "binary", label: "WOFF2 font" });
    expect(fileType("icon", fixture("app.icns"))).toMatchObject({ view: "binary", label: "macOS icon" });
    expect(fileType("locked", fixture("locked.docx").subarray(0, 600)).label).toBe("Microsoft Office 97-2003 file");
    expect(fileType("blob", new Uint8Array([0, 1, 2, 3, 250]))).toMatchObject({ view: "binary", label: "Binary data" });
    expect(sniff(text("hello"))).toBeNull();
  });

  it("a text file's first 8 KB that end inside a character are still text", () => {
    // "thế" is 74 68 e1 ba bf: cut after e1, the head ends mid-character.
    const bytes = new TextEncoder().encode("# Notes\n" + "Dữ liệu được kiểm tra thế nào. ".repeat(600));
    let cut = 8192;
    while ((bytes[cut]! & 0xc0) !== 0x80) cut--;
    const head = bytes.subarray(0, cut);
    expect(fileType("NOTES", head).view).toBe("text");
    expect(looksBinary(head, true)).toBe(false);
    // Invalid UTF-8 inside the head is still binary.
    expect(looksBinary(new Uint8Array([0x61, 0xff, 0x62]), true)).toBe(true);
  });

  it("caps text at MAX_VIEW_BYTES, images, PDFs and office files at 50 MB, audio and video at 100 MB", () => {
    expect(sizeLimit(typeByName("a.png")!)).toBe(MAX_MEDIA_BYTES);
    expect(sizeLimit(typeByName("a.pdf")!)).toBe(MAX_MEDIA_BYTES);
    expect(sizeLimit(typeByName("a.xlsx")!)).toBe(MAX_MEDIA_BYTES);
    expect(sizeLimit(typeByName("a.mp4")!)).toBe(MAX_AV_BYTES);
    expect(sizeLimit(typeByName("a.svg")!)).toBe(MAX_VIEW_BYTES);
  });

  it("treats programs and scripts as things the desktop never opens", () => {
    expect(isProgram("/x/avend", fileType("avend", fixture("avend")))).toBe(true);
    expect(isProgram("/x/setup.EXE", typeByName("setup.exe")!)).toBe(true);
    expect(isProgram("/x/run.sh", { view: "text", mime: "", label: "Text" })).toBe(true);
    expect(isProgram("/x/report.pdf", typeByName("report.pdf")!)).toBe(false);
  });
});

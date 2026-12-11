import { describe, expect, it } from "vitest";
import { capNote, columnName, parseDelimited } from "./table.js";

describe("CSV and TSV", () => {
  it("parses quotes, doubled quotes, newlines in quotes, CRLF and a BOM", () => {
    expect(parseDelimited('﻿a,b,c\r\n1,"x, y","say ""hi"""\n2,"two\nlines",\n', ",")).toEqual([
      ["a", "b", "c"],
      ["1", "x, y", 'say "hi"'],
      ["2", "two\nlines", ""],
    ]);
    expect(parseDelimited("a\tb\n1\t2", "\t")).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseDelimited("", ",")).toEqual([]);
  });

  it("names columns like a spreadsheet and says what a capped table leaves out", () => {
    expect([0, 25, 26, 27, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AB", "ZZ", "AAA"]);
    expect(capNote(10, 5)).toBe("");
    expect(capNote(52310, 5)).toBe("Showing the first 1,000 of 52,310 rows.");
    expect(capNote(20, 140)).toBe("Showing 100 of 140 columns.");
  });
});

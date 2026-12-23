import { describe, expect, it } from "vitest";

import {
  pdfRenderRevisionMatches,
  pdfRenderRevisions,
  pdfRendererPrefix,
} from "./pdf-render-revision.ts";

const CANONICAL = "typst:12:34:56";
const REVISIONS = { clinic: "12", branch: "34", patient: "56" } as const;
const MALFORMED = [
  "typst:01:1:1",
  "typst:1:01:1",
  "typst:1:1:01",
  "typst:0:1:1",
  "typst:1:0:1",
  "typst:1:1:0",
  "typst:1:1:1a",
  "typst:1:1",
  "typst:1:1:1:1",
  ":1:1:1",
  "typst/1:1:1:1",
  "typst 1:1:1:1",
  "",
];
// Above Number.MAX_SAFE_INTEGER: the revisions must stay strings, or the comparison would drift.
const BEYOND_SAFE = "9007199254740993";
const SUFFIX = ":1:1:1";
// The column is varchar(256) and the API enforces the same ceiling, so the boundary itself is pinned.
const atLength = (length: number): string => "t".repeat(length - SUFFIX.length) + SUFFIX;

describe("pdfRenderRevisions", () => {
  it("answers the three guarded revisions of a canonical triple as strings", () => {
    expect(pdfRenderRevisions(CANONICAL)).toEqual({ clinic: "12", branch: "34", patient: "56" });
  });

  it("ignores the renderer prefix, which is deployment configuration", () => {
    expect(pdfRenderRevisions("typst-0.15.1:12:34:56")).toEqual(REVISIONS);
  });

  it("keeps a revision above Number.MAX_SAFE_INTEGER exact", () => {
    const revisions = { clinic: BEYOND_SAFE, branch: "1", patient: "1" };
    expect(pdfRenderRevisions(`typst:${BEYOND_SAFE}:1:1`)).toEqual(revisions);
    expect(pdfRenderRevisionMatches(`typst:${BEYOND_SAFE}:1:1`, revisions)).toBe(true);
    expect(
      pdfRenderRevisionMatches(`typst:${BEYOND_SAFE}:1:1`, {
        ...revisions,
        clinic: "9007199254740992",
      }),
    ).toBe(false);
  });

  it.each(MALFORMED)("refuses the malformed value %j", (value) => {
    expect(() => pdfRenderRevisions(value)).toThrow(TypeError);
  });

  it("accepts exactly the column length and refuses one character more", () => {
    expect(atLength(256)).toHaveLength(256);
    expect(pdfRenderRevisions(atLength(256))).toEqual({ clinic: "1", branch: "1", patient: "1" });
    expect(atLength(257)).toHaveLength(257);
    expect(() => pdfRenderRevisions(atLength(257))).toThrow(TypeError);
  });
});

describe("pdfRenderRevisionMatches", () => {
  it("answers true only on an exact triple", () => {
    expect(pdfRenderRevisionMatches(CANONICAL, REVISIONS)).toBe(true);
  });

  it("does not compare the renderer prefix", () => {
    expect(pdfRenderRevisionMatches("typst-0.15.1:12:34:56", REVISIONS)).toBe(true);
    expect(pdfRenderRevisionMatches("other_renderer:12:34:56", REVISIONS)).toBe(true);
  });

  it("answers false on each single-revision difference", () => {
    expect(pdfRenderRevisionMatches(CANONICAL, { ...REVISIONS, clinic: "13" })).toBe(false);
    expect(pdfRenderRevisionMatches(CANONICAL, { ...REVISIONS, branch: "35" })).toBe(false);
    expect(pdfRenderRevisionMatches(CANONICAL, { ...REVISIONS, patient: "57" })).toBe(false);
  });

  it.each(MALFORMED)("answers false on the malformed value %j", (value) => {
    expect(pdfRenderRevisionMatches(value, { clinic: "1", branch: "1", patient: "1" })).toBe(false);
  });

  it("answers true at exactly the column length and false one character more", () => {
    expect(
      pdfRenderRevisionMatches(atLength(256), { clinic: "1", branch: "1", patient: "1" }),
    ).toBe(true);
    expect(
      pdfRenderRevisionMatches(atLength(257), { clinic: "1", branch: "1", patient: "1" }),
    ).toBe(false);
  });
});

describe("pdfRendererPrefix", () => {
  it("returns the text before the first colon for canonical revisions", () => {
    expect(pdfRendererPrefix(CANONICAL)).toBe("typst");
    expect(pdfRendererPrefix("typst-0.15.1:12:34:56")).toBe("typst-0.15.1");
    expect(pdfRendererPrefix("r_1.2-a:1:1:1")).toBe("r_1.2-a");
  });

  it.each(MALFORMED)("refuses the malformed value %j", (value) => {
    expect(() => pdfRendererPrefix(value)).toThrow(TypeError);
  });

  it("accepts exactly the column length and refuses one character more", () => {
    expect(pdfRendererPrefix(atLength(256))).toBe("t".repeat(256 - SUFFIX.length));
    expect(() => pdfRendererPrefix(atLength(257))).toThrow(TypeError);
  });
});

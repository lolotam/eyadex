import { describe, expect, it } from "vitest";

import {
  PDF_ARTIFACT_TRANSITIONS,
  PDF_UPLOAD_TRANSITIONS,
  pdfArtifactTransitionAllowed,
  pdfReadyUntil,
  pdfUploadTransitionAllowed,
} from "./pdf-publication.ts";

describe("pdf upload transitions", () => {
  it("keeps the whole table, so an added edge cannot slip in untested", () => {
    expect(PDF_UPLOAD_TRANSITIONS).toEqual({
      allocated: ["uploaded", "unknown", "deleting"],
      unknown: ["deleting"],
      uploaded: ["published", "deleting"],
      published: ["deleting"],
      deleting: ["deleted"],
      deleted: [],
    });
  });

  it.each([
    ["allocated", "uploaded"],
    ["allocated", "unknown"],
    ["allocated", "deleting"],
    ["uploaded", "published"],
    ["uploaded", "deleting"],
    ["unknown", "deleting"],
    ["published", "deleting"],
    ["deleting", "deleted"],
  ] as const)("allows %s to %s", (from, to) => {
    expect(pdfUploadTransitionAllowed(from, to)).toBe(true);
  });

  it.each([
    ["allocated", "published"],
    ["unknown", "published"],
    ["unknown", "uploaded"],
    ["published", "uploaded"],
    ["published", "unknown"],
    ["published", "allocated"],
    ["deleting", "uploaded"],
    ["deleting", "published"],
    ["deleting", "allocated"],
    ["deleted", "deleting"],
    ["deleted", "published"],
  ] as const)("refuses %s to %s", (from, to) => {
    expect(pdfUploadTransitionAllowed(from, to)).toBe(false);
  });

  it("treats the same state as a no-op that changes nothing", () => {
    for (const state of [
      "allocated",
      "unknown",
      "uploaded",
      "published",
      "deleting",
      "deleted",
    ] as const) {
      expect(pdfUploadTransitionAllowed(state, state)).toBe(true);
    }
  });
});

describe("pdf artifact transitions", () => {
  it("keeps the whole table, so an added edge cannot slip in untested", () => {
    expect(PDF_ARTIFACT_TRANSITIONS).toEqual({
      ready: ["expired", "deleting"],
      expired: ["deleting"],
      deleting: ["deleted"],
      deleted: [],
    });
  });

  it.each([
    ["ready", "expired"],
    ["ready", "deleting"],
    ["expired", "deleting"],
    ["deleting", "deleted"],
  ] as const)("allows %s to %s", (from, to) => {
    expect(pdfArtifactTransitionAllowed(from, to)).toBe(true);
  });

  it.each([
    ["expired", "ready"],
    ["ready", "deleted"],
    ["deleting", "ready"],
    ["deleting", "expired"],
    ["deleted", "deleting"],
    ["deleted", "ready"],
  ] as const)("refuses %s to %s", (from, to) => {
    expect(pdfArtifactTransitionAllowed(from, to)).toBe(false);
  });

  it("treats the same state as a no-op that changes nothing", () => {
    for (const state of ["ready", "expired", "deleting", "deleted"] as const) {
      expect(pdfArtifactTransitionAllowed(state, state)).toBe(true);
    }
  });
});

describe("pdfReadyUntil", () => {
  it("mirrors the artifact expiry unchanged", () => {
    const expiresAt = new Date("2026-12-08T12:00:00.000Z");
    expect(pdfReadyUntil(expiresAt)).toBe(expiresAt);
  });

  it("refuses a missing expiry instead of mirroring an empty value", () => {
    expect(() => pdfReadyUntil(null)).toThrow(TypeError);
    expect(() => pdfReadyUntil(undefined as unknown as Date)).toThrow(TypeError);
    expect(() => pdfReadyUntil(new Date("not a date"))).toThrow(TypeError);
  });
});

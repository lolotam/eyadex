import { describe, expect, it } from "vitest";

import { PDF_UNPROVEN_RECHECK_MS } from "./pdf-cleanup-delays.ts";
import { pdfJobMarkerDueAt, type PdfMarkerUploadFacts } from "./pdf-cleanup-decision.ts";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const PAST = new Date("2026-12-23T11:00:00.000Z");
const SOON = new Date("2026-12-23T12:05:00.000Z");
const LATER = new Date("2026-12-23T12:30:00.000Z");
const LATEST = new Date("2026-12-23T13:00:00.000Z");
const TWO_HOURS = new Date("2026-12-23T14:00:00.000Z");
const RECHECK = new Date(NOW.getTime() + PDF_UNPROVEN_RECHECK_MS);

describe("pdfJobMarkerDueAt", () => {
  it("returns null when there are no uploads", () => {
    expect(pdfJobMarkerDueAt([], NOW)).toBeNull();
  });

  it("returns null when every upload is deleted", () => {
    const uploads: PdfMarkerUploadFacts[] = [
      { state: "deleted", cleanupDueAt: PAST, uploadDeadlineAt: PAST, inconsistent: false },
      { state: "deleted", cleanupDueAt: LATER, uploadDeadlineAt: LATEST, inconsistent: false },
    ];
    expect(pdfJobMarkerDueAt(uploads, NOW)).toBeNull();
  });

  it("picks the earliest due time among non-deleted uploads and ignores deleted rows", () => {
    const uploads: PdfMarkerUploadFacts[] = [
      { state: "deleted", cleanupDueAt: PAST, uploadDeadlineAt: PAST, inconsistent: false },
      { state: "unknown", cleanupDueAt: LATEST, uploadDeadlineAt: PAST, inconsistent: false },
      { state: "deleting", cleanupDueAt: SOON, uploadDeadlineAt: LATEST, inconsistent: false },
    ];
    expect(pdfJobMarkerDueAt(uploads, NOW)?.getTime()).toBe(SOON.getTime());
  });

  it("uses uploadDeadlineAt for an allocated row with no cleanupDueAt", () => {
    const uploads: PdfMarkerUploadFacts[] = [
      { state: "allocated", cleanupDueAt: null, uploadDeadlineAt: LATER, inconsistent: false },
    ];
    expect(pdfJobMarkerDueAt(uploads, NOW)?.getTime()).toBe(LATER.getTime());
  });

  it("uses cleanupDueAt for an allocated row when it is set", () => {
    const uploads: PdfMarkerUploadFacts[] = [
      { state: "allocated", cleanupDueAt: SOON, uploadDeadlineAt: LATEST, inconsistent: false },
    ];
    expect(pdfJobMarkerDueAt(uploads, NOW)?.getTime()).toBe(SOON.getTime());
  });

  it("uses now for any non-allocated, non-deleted row with no cleanupDueAt", () => {
    for (const state of ["unknown", "uploaded", "published", "deleting"] as const) {
      const uploads: PdfMarkerUploadFacts[] = [
        { state, cleanupDueAt: null, uploadDeadlineAt: LATEST, inconsistent: false },
      ];
      expect(pdfJobMarkerDueAt(uploads, NOW)).toBe(NOW);
    }
  });

  it("schedules inconsistent rows one recheck interval after now as a new Date", () => {
    const alone = pdfJobMarkerDueAt(
      [{ state: "allocated", cleanupDueAt: null, uploadDeadlineAt: PAST, inconsistent: true }],
      NOW,
    );
    expect(alone).not.toBe(NOW);
    expect(alone?.getTime()).toBe(RECHECK.getTime());

    const withDeleted = pdfJobMarkerDueAt(
      [
        { state: "deleted", cleanupDueAt: PAST, uploadDeadlineAt: PAST, inconsistent: false },
        { state: "uploaded", cleanupDueAt: null, uploadDeadlineAt: PAST, inconsistent: true },
      ],
      NOW,
    );
    expect(withDeleted?.getTime()).toBe(RECHECK.getTime());

    const withSoonerDeleting = pdfJobMarkerDueAt(
      [
        { state: "unknown", cleanupDueAt: null, uploadDeadlineAt: PAST, inconsistent: true },
        { state: "deleting", cleanupDueAt: LATER, uploadDeadlineAt: PAST, inconsistent: false },
      ],
      NOW,
    );
    expect(withSoonerDeleting?.getTime()).toBe(LATER.getTime());

    const withLaterDeleting = pdfJobMarkerDueAt(
      [
        { state: "unknown", cleanupDueAt: null, uploadDeadlineAt: PAST, inconsistent: true },
        { state: "deleting", cleanupDueAt: TWO_HOURS, uploadDeadlineAt: PAST, inconsistent: false },
      ],
      NOW,
    );
    expect(withLaterDeleting?.getTime()).toBe(RECHECK.getTime());
  });

  it("clamps an answer in the past to the exact now instance given", () => {
    const uploads: PdfMarkerUploadFacts[] = [
      { state: "unknown", cleanupDueAt: PAST, uploadDeadlineAt: LATER, inconsistent: false },
    ];
    expect(pdfJobMarkerDueAt(uploads, NOW)).toBe(NOW);
  });

  it("does not mutate the input array or objects", () => {
    const uploads = Object.freeze([
      Object.freeze({
        state: "allocated" as const,
        cleanupDueAt: null,
        uploadDeadlineAt: LATER,
        inconsistent: false,
      }),
      Object.freeze({
        state: "unknown" as const,
        cleanupDueAt: SOON,
        uploadDeadlineAt: PAST,
        inconsistent: false,
      }),
    ]);
    expect(pdfJobMarkerDueAt(uploads, NOW)?.getTime()).toBe(SOON.getTime());
  });
});

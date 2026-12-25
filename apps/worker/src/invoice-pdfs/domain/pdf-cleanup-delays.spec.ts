import { describe, expect, it } from "vitest";

import {
  PDF_DELETE_RECONCILE_MS,
  PDF_SWEEP_PAGE,
  PDF_UNPROVEN_RECHECK_MS,
  pdfCleanupDelays,
} from "./pdf-cleanup-delays.ts";

describe("pdf-cleanup-delays", () => {
  it("exports the contracted sweep page size and delay constants", () => {
    expect(PDF_SWEEP_PAGE).toBe(20);
    expect(PDF_DELETE_RECONCILE_MS).toBe(60_000);
    expect(PDF_UNPROVEN_RECHECK_MS).toBe(3_600_000);
  });

  it("defaults omitted delays and preserves valid positive safe integers", () => {
    expect(pdfCleanupDelays()).toEqual({
      recheckMs: PDF_UNPROVEN_RECHECK_MS,
      reconcileMs: PDF_DELETE_RECONCILE_MS,
    });
    expect(pdfCleanupDelays(5_000)).toEqual({
      recheckMs: 5_000,
      reconcileMs: PDF_DELETE_RECONCILE_MS,
    });
    expect(pdfCleanupDelays(undefined, 2_000)).toEqual({
      recheckMs: PDF_UNPROVEN_RECHECK_MS,
      reconcileMs: 2_000,
    });
    expect(pdfCleanupDelays(10_000, 1_500)).toEqual({
      recheckMs: 10_000,
      reconcileMs: 1_500,
    });
  });

  it("throws TypeError for invalid delay values", () => {
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const bad of invalid) {
      expect(() => pdfCleanupDelays(bad)).toThrow(TypeError);
      expect(() => pdfCleanupDelays(undefined, bad)).toThrow(TypeError);
    }
  });
});

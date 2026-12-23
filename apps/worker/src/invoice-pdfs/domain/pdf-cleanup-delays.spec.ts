import { describe, expect, it } from "vitest";

import {
  PDF_DELETE_RECONCILE_MS,
  PDF_SWEEP_PAGE,
  PDF_UNPROVEN_RECHECK_MS,
} from "./pdf-cleanup-delays.ts";

describe("pdf-cleanup-delays", () => {
  it("exports the contracted sweep page size and delay constants", () => {
    expect(PDF_SWEEP_PAGE).toBe(20);
    expect(PDF_DELETE_RECONCILE_MS).toBe(60_000);
    expect(PDF_UNPROVEN_RECHECK_MS).toBe(3_600_000);
  });
});

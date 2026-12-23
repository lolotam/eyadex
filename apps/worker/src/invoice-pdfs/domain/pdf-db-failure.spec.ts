import { describe, expect, it } from "vitest";

import { PdfCauseError, pdfDbFailure } from "./pdf-artifact.ts";
import { pdfClinicEligible } from "./pdf-clinic-eligibility.ts";
import { pdfTrustedRendererRevision } from "./pdf-render-revision.ts";

describe("pdfDbFailure", () => {
  it("returns PdfCauseError, TypeError and RangeError unchanged", () => {
    const cause = new PdfCauseError("pdf_lease_lost");
    const typeError = new TypeError("invalid");
    const rangeError = new RangeError("out of range");
    expect(pdfDbFailure(cause)).toBe(cause);
    expect(pdfDbFailure(typeError)).toBe(typeError);
    expect(pdfDbFailure(rangeError)).toBe(rangeError);
  });

  it("wraps any other thrown value as pdf_db_unavailable with the original as cause", () => {
    const raw = new Error("connection lost");
    const wrapped = pdfDbFailure(raw);
    expect(wrapped).toBeInstanceOf(PdfCauseError);
    expect((wrapped as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((wrapped as PdfCauseError).cause).toBe(raw);

    const nonError = "socket reset";
    const wrappedNonError = pdfDbFailure(nonError);
    expect(wrappedNonError).toBeInstanceOf(PdfCauseError);
    expect((wrappedNonError as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((wrappedNonError as PdfCauseError).cause).toBe(nonError);
  });
});

describe("pdfTrustedRendererRevision", () => {
  it("accepts canonical renderer prefixes from 1 to 250 characters", () => {
    expect(pdfTrustedRendererRevision("a")).toBe("a");
    expect(pdfTrustedRendererRevision("typst-0.15.1_r2")).toBe("typst-0.15.1_r2");
    const atMax = "r".repeat(250);
    expect(pdfTrustedRendererRevision(atMax)).toBe(atMax);
  });

  it.each([
    "",
    "r".repeat(251),
    "typst:1:1:1",
    "typst 1",
    "typst/1",
    "typst@1",
    " typst",
    "typst\n",
  ])("rejects invalid trusted renderer revision %j with TypeError", (value) => {
    expect(() => pdfTrustedRendererRevision(value)).toThrow(TypeError);
  });
});

describe("pdfClinicEligible", () => {
  it("returns true only for non-suspended clinics with active subscription and finance enabled", () => {
    expect(
      pdfClinicEligible({ status: "active", subscriptionActive: true, financeEnabled: true }),
    ).toBe(true);
    expect(
      pdfClinicEligible({ status: "trial", subscriptionActive: true, financeEnabled: true }),
    ).toBe(true);
  });

  it("returns false for null, suspended, expired subscription or disabled finance", () => {
    expect(pdfClinicEligible(null)).toBe(false);
    expect(
      pdfClinicEligible({ status: "suspended", subscriptionActive: true, financeEnabled: true }),
    ).toBe(false);
    expect(
      pdfClinicEligible({ status: "active", subscriptionActive: false, financeEnabled: true }),
    ).toBe(false);
    expect(
      pdfClinicEligible({ status: "active", subscriptionActive: true, financeEnabled: false }),
    ).toBe(false);
  });
});

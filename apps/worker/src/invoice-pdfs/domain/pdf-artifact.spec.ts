import { describe, expect, it } from "vitest";

import { PDF_FAILURE_CODES } from "./pdf-job-failure.ts";
import {
  PDF_ARTIFACT_MAX_PLAIN_BYTES,
  PDF_FAILURE_CAUSES,
  PDF_FAILURE_LOG_CODES,
  PdfCauseError,
  isPdfStorageKey,
  pdfArtifactByteLength,
  pdfFailureFromError,
  pdfFailureMapping,
  pdfStorageKey,
  type PdfFailureCause,
} from "./pdf-artifact.ts";

const CLINIC = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e7f";
const JOB = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f80";
const UPLOAD = "0192f3a3-8d4e-9f60-ab32-4c5d6e7f8091";

describe("pdfStorageKey", () => {
  it("builds the deterministic clinic prefix the database check expects", () => {
    expect(pdfStorageKey(CLINIC, JOB, UPLOAD)).toBe(
      `clinic/${CLINIC}/invoice-pdfs/${JOB}/${UPLOAD}`,
    );
  });

  it("accepts the canonical key and refuses a foreign prefix", () => {
    expect(isPdfStorageKey(pdfStorageKey(CLINIC, JOB, UPLOAD))).toBe(true);
    expect(isPdfStorageKey(`clinic/${CLINIC}/finance-exports/${JOB}/${UPLOAD}`)).toBe(false);
    expect(isPdfStorageKey(`export/${CLINIC}/invoice-pdfs/${JOB}/${UPLOAD}`)).toBe(false);
  });

  it("refuses a non-uuid segment and a path traversal", () => {
    expect(isPdfStorageKey(`clinic/not-a-uuid/invoice-pdfs/${JOB}/${UPLOAD}`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${CLINIC}/invoice-pdfs/not-a-uuid/${UPLOAD}`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${CLINIC}/invoice-pdfs/${JOB}/..%2F..%2Fpasswd`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${CLINIC}/invoice-pdfs/../../etc/passwd`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${CLINIC}/invoice-pdfs/${JOB}/${UPLOAD}/extra`)).toBe(false);
  });

  it("refuses a 36-character segment that is not a canonical uuid", () => {
    // `uuid::text` only ever yields lowercase 8-4-4-4-12, so a length-only shape would let
    // segments the database can never produce reach the store.
    expect(isPdfStorageKey(`clinic/${"-".repeat(36)}/invoice-pdfs/${JOB}/${UPLOAD}`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${"a".repeat(36)}/invoice-pdfs/${JOB}/${UPLOAD}`)).toBe(false);
    expect(isPdfStorageKey(`clinic/${CLINIC.toUpperCase()}/invoice-pdfs/${JOB}/${UPLOAD}`)).toBe(
      false,
    );
  });

  it("refuses to build a key from identifiers the policy rejects", () => {
    expect(() => pdfStorageKey("not-a-uuid", JOB, UPLOAD)).toThrow(TypeError);
    expect(() => pdfStorageKey(CLINIC, "not-a-uuid", UPLOAD)).toThrow(TypeError);
    expect(() => pdfStorageKey(CLINIC, JOB, "not-a-uuid")).toThrow(TypeError);
  });
});

describe("pdfArtifactByteLength", () => {
  it("accepts one byte and the five mebibyte ceiling", () => {
    expect(pdfArtifactByteLength(1)).toBe(1);
    expect(pdfArtifactByteLength(PDF_ARTIFACT_MAX_PLAIN_BYTES)).toBe(5_242_880);
    expect(PDF_ARTIFACT_MAX_PLAIN_BYTES).toBe(5_242_880);
  });

  it("refuses an empty artifact and one byte above the ceiling", () => {
    expect(() => pdfArtifactByteLength(0)).toThrow(RangeError);
    expect(() => pdfArtifactByteLength(5_242_881)).toThrow(RangeError);
    expect(() => pdfArtifactByteLength(-1)).toThrow(RangeError);
    expect(() => pdfArtifactByteLength(1.5)).toThrow(RangeError);
  });
});

describe("pdf failure mapping", () => {
  const CASES = [
    ["pdf_busy", "store_unavailable", null],
    ["pdf_store_unavailable", "store_unavailable", null],
    ["pdf_store_rejected", "store_unavailable", "pdf_store_rejected"],
    ["pdf_store_misconfigured", "store_unavailable", "pdf_store_misconfigured"],
    ["pdf_db_unavailable", "db_unavailable", null],
    ["pdf_lease_lost", "lease_expired", null],
    ["pdf_lease_aborted", "lease_expired", null],
    ["pdf_invalid_model", "invalid_model", null],
    ["pdf_size_limit", "size_limit", null],
    ["pdf_cancelled", "cancelled", null],
    ["pdf_render_failed", "store_unavailable", "pdf_render_failed"],
    ["pdf_renderer_unavailable", "store_unavailable", "pdf_renderer_unavailable"],
  ] as const;

  it.each(CASES)("maps %s to %s with log code %s", (cause, code, logCode) => {
    expect(pdfFailureMapping(cause)).toEqual({ code, logCode });
  });

  it("pins the table to the cause list, so a new cause cannot skip its mapping", () => {
    expect(CASES.map(([cause]) => cause)).toEqual(PDF_FAILURE_CAUSES);
  });

  it("pins the log-code list to the mapped codes plus the unmapped fallback", () => {
    const mapped = CASES.map(([, , logCode]) => logCode).filter((logCode) => logCode !== null);
    expect([...mapped, "pdf_failure_unmapped"].sort()).toEqual([...PDF_FAILURE_LOG_CODES].sort());
  });

  it("keeps every mapped code inside the public catalogue", () => {
    for (const cause of PDF_FAILURE_CAUSES) {
      expect(PDF_FAILURE_CODES).toContain(pdfFailureMapping(cause).code);
    }
  });

  it("refuses a cause outside the table instead of answering nothing", () => {
    expect(() => pdfFailureMapping("pdf_unknown" as unknown as PdfFailureCause)).toThrow(TypeError);
  });

  it("reads the stable cause off a classified error", () => {
    const error = new PdfCauseError("pdf_store_rejected");
    expect(error.pdfCause).toBe("pdf_store_rejected");
    expect(pdfFailureFromError(error)).toEqual({
      code: "store_unavailable",
      logCode: "pdf_store_rejected",
      original: error,
    });
  });

  it("keeps a lease or deadline abort transient and an explicit cancellation terminal", () => {
    expect(pdfFailureFromError(new PdfCauseError("pdf_lease_aborted")).code).toBe("lease_expired");
    expect(pdfFailureFromError(new PdfCauseError("pdf_lease_lost")).code).toBe("lease_expired");
    expect(pdfFailureFromError(new PdfCauseError("pdf_cancelled")).code).toBe("cancelled");
  });

  it("keeps the failure behind a classified error for the log", () => {
    const original = Object.assign(new Error("Forbidden"), {
      $metadata: { httpStatusCode: 403 },
    });
    const classified = new PdfCauseError("pdf_store_rejected", { cause: original });
    expect(classified.message).toBe("pdf_store_rejected");
    expect(pdfFailureFromError(classified)).toEqual({
      code: "store_unavailable",
      logCode: "pdf_store_rejected",
      original,
    });
  });

  it("classifies a configuration failure that never passed through the adapter", () => {
    const misconfigured = new Error("Invalid worker configuration: INVOICE_PDF_BLOB_S3_BUCKET");
    misconfigured.name = "ConfigurationError";
    expect(pdfFailureFromError(misconfigured)).toEqual({
      code: "store_unavailable",
      logCode: "pdf_store_misconfigured",
      original: misconfigured,
    });
  });

  it("maps an unmapped error, including a bare abort, and keeps the original", () => {
    const original = new DOMException("aborted", "AbortError");
    expect(pdfFailureFromError(original)).toEqual({
      code: "store_unavailable",
      logCode: "pdf_failure_unmapped",
      original,
    });
  });
});

import { describe, expect, it } from "vitest";

import { invoicePdfStatus } from "../domain/invoice-pdf-state.ts";
import type { PdfReadyEvidence, PdfStateFacts } from "../ports/invoice-pdf-state.ts";

const JOB = "0192aaaa-0000-7000-8000-000000000001";
const OLD_JOB = "0192aaaa-0000-7000-8000-000000000002";

const allValidEvidence = (): PdfReadyEvidence => ({
  artifactReady: true,
  uploadPublished: true,
  attemptMatches: true,
  fenceMatches: true,
  writerStopped: true,
  keyDeterministic: true,
  keyVersionPositive: true,
  byteLengthInRange: true,
  expiryMirrored: true,
  expiryFuture: true,
  jobQuiescent: true,
});

const EVIDENCE_KEYS = Object.keys(allValidEvidence()) as (keyof PdfReadyEvidence)[];

describe("invoicePdfStatus pure decision (P1)", () => {
  it.each(["queued", "running", "retry_wait"] as const)(
    "projects live %s with null evidence as pending",
    (status) => {
      const facts: PdfStateFacts = {
        live: { jobId: JOB, status },
        terminal: null,
        evidence: null,
      };
      expect(invoicePdfStatus(facts)).toEqual({ status: "pending" });
    },
  );

  it("prefers a live row over any historical terminal row", () => {
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "queued" },
        terminal: { jobId: OLD_JOB, status: "failed" },
        evidence: null,
      }),
    ).toEqual({ status: "pending" });

    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "ready" },
        terminal: { jobId: OLD_JOB, status: "cancelled" },
        evidence: allValidEvidence(),
      }),
    ).toEqual({ status: "ready" });
  });

  it("projects live ready with all eleven evidence flags true as ready", () => {
    expect(EVIDENCE_KEYS).toHaveLength(11);
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "ready" },
        terminal: null,
        evidence: allValidEvidence(),
      }),
    ).toEqual({ status: "ready" });
  });

  it.each(EVIDENCE_KEYS)("returns invalid_ready when evidence flag %s is false alone", (flag) => {
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "ready" },
        terminal: null,
        evidence: { ...allValidEvidence(), [flag]: false },
      }),
    ).toEqual({ status: "invalid_ready" });
  });

  it("returns invalid_ready when live ready has null evidence", () => {
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "ready" },
        terminal: null,
        evidence: null,
      }),
    ).toEqual({ status: "invalid_ready" });
  });

  it.each(["queued", "running", "retry_wait"] as const)(
    "returns invalid_ready when evidence is present for live %s",
    (status) => {
      expect(
        invoicePdfStatus({
          live: { jobId: JOB, status },
          terminal: null,
          evidence: allValidEvidence(),
        }),
      ).toEqual({ status: "invalid_ready" });
    },
  );

  it("returns invalid_ready when evidence is present with no live row", () => {
    expect(
      invoicePdfStatus({
        live: null,
        terminal: null,
        evidence: allValidEvidence(),
      }),
    ).toEqual({ status: "invalid_ready" });

    expect(
      invoicePdfStatus({
        live: null,
        terminal: { jobId: OLD_JOB, status: "failed" },
        evidence: allValidEvidence(),
      }),
    ).toEqual({ status: "invalid_ready" });
  });

  it.each([1, "true", null, undefined] as const)(
    "returns invalid_ready when an evidence flag is non-boolean (%s)",
    (badValue) => {
      const evidence = {
        ...allValidEvidence(),
        fenceMatches: badValue,
      } as unknown as PdfReadyEvidence;
      expect(
        invoicePdfStatus({
          live: { jobId: JOB, status: "ready" },
          terminal: null,
          evidence,
        }),
      ).toEqual({ status: "invalid_ready" });
    },
  );

  it("returns invalid_ready when an evidence flag is omitted", () => {
    const partial = { ...allValidEvidence() } as Record<string, unknown>;
    delete partial["writerStopped"];
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "ready" },
        terminal: null,
        evidence: partial as unknown as PdfReadyEvidence,
      }),
    ).toEqual({ status: "invalid_ready" });
  });

  it.each(["failed", "cancelled"] as const)(
    "projects terminal %s with no live row as itself",
    (status) => {
      expect(
        invoicePdfStatus({
          live: null,
          terminal: { jobId: OLD_JOB, status },
          evidence: null,
        }),
      ).toEqual({ status });
    },
  );

  it.each([null, "superseded", "expired", "ready"] as const)(
    "projects no live row and terminal %s as request_required",
    (terminalStatus) => {
      expect(
        invoicePdfStatus({
          live: null,
          terminal: terminalStatus === null ? null : { jobId: OLD_JOB, status: terminalStatus },
          evidence: null,
        }),
      ).toEqual({ status: "request_required" });
    },
  );

  it("returns invalid_ready for unexpected live or terminal statuses", () => {
    expect(
      invoicePdfStatus({
        live: { jobId: JOB, status: "mystery" as "queued" },
        terminal: null,
        evidence: null,
      }),
    ).toEqual({ status: "invalid_ready" });

    expect(
      invoicePdfStatus({
        live: null,
        terminal: { jobId: OLD_JOB, status: "mystery" as "failed" },
        evidence: null,
      }),
    ).toEqual({ status: "invalid_ready" });
  });
});

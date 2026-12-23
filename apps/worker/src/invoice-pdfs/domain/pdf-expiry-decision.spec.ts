import { describe, expect, it } from "vitest";

import { pdfExpiryDecision, type PdfExpiryFacts } from "./pdf-cleanup-decision.ts";

function facts(overrides: Partial<PdfExpiryFacts> = {}): PdfExpiryFacts {
  return {
    jobStatus: "ready",
    mirrorMatches: true,
    uploadState: "published",
    artifactState: "ready",
    due: true,
    ...overrides,
  };
}

describe("pdfExpiryDecision", () => {
  it("expires when the artifact is ready and due, the job is ready, the mirror matches and the upload is published", () => {
    expect(pdfExpiryDecision(facts())).toEqual({ kind: "expire" });
  });

  it("answers gone when the artifact is no longer ready, regardless of other anomalies", () => {
    for (const artifactState of ["expired", "deleting", "deleted"] as const) {
      expect(
        pdfExpiryDecision(
          facts({
            artifactState,
            due: false,
            jobStatus: "failed",
            mirrorMatches: false,
            uploadState: "allocated",
          }),
        ),
      ).toEqual({ kind: "gone" });
    }
  });

  it("answers gone when the artifact is ready but not due, even behind a non-ready job", () => {
    expect(
      pdfExpiryDecision(
        facts({
          due: false,
          jobStatus: "superseded",
          mirrorMatches: false,
          uploadState: "unknown",
        }),
      ),
    ).toEqual({ kind: "gone" });
  });

  it("orders anomalies: job_not_ready beats mirror_mismatch beats upload_not_published", () => {
    expect(
      pdfExpiryDecision(
        facts({
          jobStatus: "superseded",
          mirrorMatches: false,
          uploadState: "uploaded",
        }),
      ),
    ).toEqual({ kind: "anomaly", reason: "job_not_ready" });

    expect(
      pdfExpiryDecision(
        facts({
          jobStatus: "ready",
          mirrorMatches: false,
          uploadState: "uploaded",
        }),
      ),
    ).toEqual({ kind: "anomaly", reason: "mirror_mismatch" });

    expect(
      pdfExpiryDecision(
        facts({
          jobStatus: "ready",
          mirrorMatches: true,
          uploadState: "uploaded",
        }),
      ),
    ).toEqual({ kind: "anomaly", reason: "upload_not_published" });
  });
});

import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore, PdfUploadAdvance } from "./ports/pdf-cleanup-store.ts";
import { visitPdfJob, type PdfVisitCounts } from "./visit-pdf-job.ts";

const DELAYS = { recheckMs: 60_000, reconcileMs: 60_000 };

function zeroCounts(): PdfVisitCounts {
  return {
    jobsVisited: 0,
    anomalies: 0,
    deleted: 0,
    stillPresent: 0,
    storeFailed: 0,
    rechecked: 0,
    markersCleared: 0,
    markersMoved: 0,
  };
}

function makeDeps(clinicId: string, jobId: string, uploadId: string) {
  const key = pdfStorageKey(clinicId, jobId, uploadId);
  const cleanup: PdfCleanupStore = {
    dueJobs: vi.fn(async () => []),
    jobUploads: vi.fn(async () => [uploadId]),
    advanceUpload: vi.fn(async () => ({
      kind: "deleting" as const,
      jobId,
      storageKey: key,
      began: true,
    })),
    finishDeletion: vi.fn(async () => "applied" as const),
    rescheduleDeletion: vi.fn(async () => "applied" as const),
    settleJob: vi.fn(async () => ({
      kind: "settled" as const,
      marker: "cleared" as const,
      uploads: 1,
      deleted: 1,
    })),
  };
  const blobs: PdfBlobStore = {
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    exists: vi.fn(async () => false),
  };
  return { cleanup, blobs };
}

describe("visitPdfUpload abort check after advanceUpload", () => {
  it.each<{ label: string; answer: PdfUploadAdvance }>([
    { label: "left live", answer: { kind: "left", reason: "live" } },
    { label: "unproven", answer: { kind: "unproven" } },
  ])(
    "rejects without counting or calling settleJob when advanceUpload aborts and returns $label",
    async ({ answer }) => {
      const clinicId = randomUUID();
      const jobId = randomUUID();
      const uploadId = randomUUID();
      const reason = new PdfCauseError("pdf_lease_aborted");
      const controller = new AbortController();
      const deps = makeDeps(clinicId, jobId, uploadId);
      const counts = zeroCounts();
      vi.mocked(deps.cleanup.advanceUpload).mockImplementationOnce(async () => {
        controller.abort(reason);
        return answer;
      });

      await expect(
        visitPdfJob(deps, clinicId, jobId, DELAYS, counts, controller.signal),
      ).rejects.toBe(reason);
      expect(counts).toEqual({ ...zeroCounts(), jobsVisited: 1 });
      expect(deps.cleanup.settleJob).not.toHaveBeenCalled();
    },
  );
});

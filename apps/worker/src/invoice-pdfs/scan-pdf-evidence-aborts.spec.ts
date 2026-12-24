import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { createPdfEvidenceScan } from "./scan-pdf-evidence.ts";

function makeBase(clinicId: string, jobId: string, uploadId: string) {
  const key = pdfStorageKey(clinicId, jobId, uploadId);
  const scans: PdfScanStore = {
    deletingDue: vi.fn(async () => []),
    stampedUnknowns: vi.fn(async () => []),
    orphanUploads: vi.fn(async () => []),
    retiredPublications: vi.fn(async () => []),
    expiredAllocations: vi.fn(async () => []),
    dueUnknowns: vi.fn(async () => []),
    markerlessJobs: vi.fn(async () => []),
    restoreMarker: vi.fn(async () => "restored" as const),
  };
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
  return { scans, cleanup, blobs };
}

describe("createPdfEvidenceScan abort checks after listing and restore", () => {
  it("rejects after deletingDue aborts and returns empty without reading stampedUnknowns", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, randomUUID(), randomUUID());
    vi.mocked(base.scans.deletingDue).mockImplementationOnce(async () => {
      controller.abort(reason);
      return [];
    });

    await expect(createPdfEvidenceScan(base).scan(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.scans.stampedUnknowns).not.toHaveBeenCalled();
  });

  it("rejects after markerlessJobs aborts and returns empty without calling restoreMarker", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, randomUUID(), randomUUID());
    vi.mocked(base.scans.markerlessJobs).mockImplementationOnce(async () => {
      controller.abort(reason);
      return [];
    });

    await expect(createPdfEvidenceScan(base).scan(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.scans.restoreMarker).not.toHaveBeenCalled();
  });

  it("rejects after restoreMarker aborts and returns restored without calling jobUploads", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, jobId, randomUUID());
    vi.mocked(base.scans.markerlessJobs).mockImplementationOnce(async () => [jobId]);
    vi.mocked(base.scans.restoreMarker).mockImplementationOnce(async () => {
      controller.abort(reason);
      return "restored";
    });

    await expect(createPdfEvidenceScan(base).scan(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.cleanup.jobUploads).not.toHaveBeenCalled();
  });

  it("rejects after restoreMarker aborts and returns gone", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, jobId, randomUUID());
    vi.mocked(base.scans.markerlessJobs).mockImplementationOnce(async () => [jobId]);
    vi.mocked(base.scans.restoreMarker).mockImplementationOnce(async () => {
      controller.abort(reason);
      return "gone";
    });

    await expect(createPdfEvidenceScan(base).scan(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.cleanup.jobUploads).not.toHaveBeenCalled();
  });

  it("rejects before restoring the next markerless job when abort lands between visitPdfJob and the next iteration", async () => {
    const clinicId = randomUUID();
    const firstJobId = randomUUID();
    const secondJobId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, firstJobId, randomUUID());
    vi.mocked(base.scans.markerlessJobs).mockImplementationOnce(async () => [
      firstJobId,
      secondJobId,
    ]);
    vi.mocked(base.scans.restoreMarker).mockImplementation(async () => "restored");
    vi.mocked(base.cleanup.jobUploads).mockImplementation(async () => []);
    vi.mocked(base.cleanup.settleJob).mockImplementationOnce(async () => {
      // Abort after settleJob's post-call check and visitPdfJob's return boundary,
      // landing in the microtask gap before the next loop iteration calls restoreMarker.
      queueMicrotask(() => queueMicrotask(() => controller.abort(reason)));
      return { kind: "settled", marker: "cleared", uploads: 0, deleted: 0 };
    });

    await expect(createPdfEvidenceScan(base).scan(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.scans.restoreMarker).toHaveBeenCalledTimes(1);
    expect(base.scans.restoreMarker).toHaveBeenCalledWith(clinicId, firstJobId);
  });
});

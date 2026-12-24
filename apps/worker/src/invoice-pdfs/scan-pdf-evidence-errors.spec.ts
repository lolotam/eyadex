import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import { PDF_DELETE_RECONCILE_MS } from "./domain/pdf-cleanup-delays.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { createPdfEvidenceScan } from "./scan-pdf-evidence.ts";

function makeBase(clinicId: string, jobId: string, uploadId: string) {
  const key = pdfStorageKey(clinicId, jobId, uploadId);
  const scans: PdfScanStore = {
    deletingDue: vi.fn(async () => [uploadId]),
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
  return { key, scans, cleanup, blobs };
}

describe("createPdfEvidenceScan failures and aborts", () => {
  it.each(["delete", "exists"] as const)(
    "reschedules, counts storeFailed and stops immediately on PdfCauseError from %s in listing 1",
    async (op) => {
      const clinicId = randomUUID();
      const jobId = randomUUID();
      const u1 = randomUUID();
      const u2 = randomUUID();
      const base = makeBase(clinicId, jobId, u1);
      vi.mocked(base.scans.deletingDue).mockImplementationOnce(async () => [u1, u2]);
      vi.mocked(base.blobs[op]).mockImplementationOnce(async () => {
        throw new PdfCauseError("pdf_store_unavailable");
      });

      const report = await createPdfEvidenceScan(base).scan(clinicId, new AbortController().signal);
      expect(report).toMatchObject({ found: 2, storeFailed: 1, deleted: 0 });
      expect(base.cleanup.rescheduleDeletion).toHaveBeenCalledWith(
        clinicId,
        u1,
        PDF_DELETE_RECONCILE_MS,
      );
      expect(base.cleanup.advanceUpload).toHaveBeenCalledTimes(1);
      expect(base.scans.stampedUnknowns).not.toHaveBeenCalled();
      expect(base.scans.markerlessJobs).not.toHaveBeenCalled();
    },
  );

  it("stops without settling when a store failure happens inside a listing-7 job pass", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const u1 = randomUUID();
    const base = makeBase(clinicId, jobId, u1);
    vi.mocked(base.scans.deletingDue).mockImplementationOnce(async () => []);
    vi.mocked(base.scans.markerlessJobs).mockImplementationOnce(async () => [jobId, randomUUID()]);
    vi.mocked(base.blobs.delete).mockImplementationOnce(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });

    const report = await createPdfEvidenceScan(base).scan(clinicId, new AbortController().signal);
    expect(report).toMatchObject({ storeFailed: 1, jobsVisited: 1, markersRestored: 1 });
    expect(base.cleanup.settleJob).not.toHaveBeenCalled();
    expect(base.scans.restoreMarker).toHaveBeenCalledTimes(1);
  });

  it("resumes and finishes on a second scan after a lost DELETE response", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const u1 = randomUUID();
    const base = makeBase(clinicId, jobId, u1);
    const objects = new Set([base.key]);

    vi.mocked(base.blobs.delete).mockImplementation(async (key) => {
      const existed = objects.delete(key);
      if (existed) throw new PdfCauseError("pdf_store_unavailable");
    });
    vi.mocked(base.blobs.exists).mockImplementation(async (key) => objects.has(key));
    vi.mocked(base.cleanup.advanceUpload)
      .mockImplementationOnce(async () => ({
        kind: "deleting",
        jobId,
        storageKey: base.key,
        began: true,
      }))
      .mockImplementationOnce(async () => ({
        kind: "deleting",
        jobId,
        storageKey: base.key,
        began: false,
      }));

    const { scan } = createPdfEvidenceScan(base);
    expect(await scan(clinicId, new AbortController().signal)).toMatchObject({
      storeFailed: 1,
      deleted: 0,
    });
    expect(await scan(clinicId, new AbortController().signal)).toMatchObject({
      storeFailed: 0,
      deleted: 1,
    });
    expect(base.cleanup.finishDeletion).toHaveBeenCalledTimes(1);
  });

  it.each([new TypeError("bad type"), new RangeError("bad range")])(
    "rethrows %s from a store call without rescheduling",
    async (err) => {
      const clinicId = randomUUID();
      const base = makeBase(clinicId, randomUUID(), randomUUID());
      vi.mocked(base.blobs.delete).mockImplementationOnce(async () => {
        throw err;
      });
      await expect(
        createPdfEvidenceScan(base).scan(clinicId, new AbortController().signal),
      ).rejects.toBe(err);
      expect(base.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    },
  );

  it("rethrows PdfCauseError from a listing, advanceUpload and restoreMarker without further calls", async () => {
    const err = new PdfCauseError("pdf_db_unavailable");
    const c1 = randomUUID();
    const b1 = makeBase(c1, randomUUID(), randomUUID());
    vi.mocked(b1.scans.deletingDue).mockImplementationOnce(async () => {
      throw err;
    });
    await expect(createPdfEvidenceScan(b1).scan(c1, new AbortController().signal)).rejects.toBe(
      err,
    );
    expect(b1.scans.stampedUnknowns).not.toHaveBeenCalled();

    const c2 = randomUUID();
    const b2 = makeBase(c2, randomUUID(), randomUUID());
    vi.mocked(b2.cleanup.advanceUpload).mockImplementationOnce(async () => {
      throw err;
    });
    await expect(createPdfEvidenceScan(b2).scan(c2, new AbortController().signal)).rejects.toBe(
      err,
    );
    expect(b2.blobs.delete).not.toHaveBeenCalled();

    const c3 = randomUUID();
    const b3 = makeBase(c3, randomUUID(), randomUUID());
    vi.mocked(b3.scans.deletingDue).mockImplementationOnce(async () => []);
    vi.mocked(b3.scans.markerlessJobs).mockImplementationOnce(async () => [randomUUID()]);
    vi.mocked(b3.scans.restoreMarker).mockImplementationOnce(async () => {
      throw err;
    });
    await expect(createPdfEvidenceScan(b3).scan(c3, new AbortController().signal)).rejects.toBe(
      err,
    );
    expect(b3.cleanup.jobUploads).not.toHaveBeenCalled();

    const c4 = randomUUID();
    const b4 = makeBase(c4, randomUUID(), randomUUID());
    vi.mocked(b4.cleanup.finishDeletion).mockImplementationOnce(async () => {
      throw err;
    });
    await expect(createPdfEvidenceScan(b4).scan(c4, new AbortController().signal)).rejects.toBe(
      err,
    );
    expect(b4.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(b4.scans.stampedUnknowns).not.toHaveBeenCalled();

    const c5 = randomUUID();
    const b5 = makeBase(c5, randomUUID(), randomUUID());
    vi.mocked(b5.scans.deletingDue).mockImplementationOnce(async () => []);
    vi.mocked(b5.scans.markerlessJobs).mockImplementationOnce(async () => [
      randomUUID(),
      randomUUID(),
    ]);
    vi.mocked(b5.cleanup.settleJob).mockImplementationOnce(async () => {
      throw err;
    });
    await expect(createPdfEvidenceScan(b5).scan(c5, new AbortController().signal)).rejects.toBe(
      err,
    );
    expect(b5.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(b5.scans.restoreMarker).toHaveBeenCalledTimes(1);
  });

  it("rejects with signal.reason before first read, between listing and row, between rows, inside delete, and on abort+throw", async () => {
    const reason = new PdfCauseError("pdf_lease_aborted");

    const c0 = new AbortController();
    c0.abort(reason);
    const b0 = makeBase(randomUUID(), randomUUID(), randomUUID());
    await expect(createPdfEvidenceScan(b0).scan(randomUUID(), c0.signal)).rejects.toBe(reason);
    expect(b0.scans.deletingDue).not.toHaveBeenCalled();

    const c1 = new AbortController();
    const b1 = makeBase(randomUUID(), randomUUID(), randomUUID());
    vi.mocked(b1.scans.deletingDue).mockImplementationOnce(async () => {
      c1.abort(reason);
      return [randomUUID()];
    });
    await expect(createPdfEvidenceScan(b1).scan(randomUUID(), c1.signal)).rejects.toBe(reason);
    expect(b1.cleanup.advanceUpload).not.toHaveBeenCalled();

    const c2 = new AbortController();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const b2 = makeBase(randomUUID(), randomUUID(), u1);
    vi.mocked(b2.scans.deletingDue).mockImplementationOnce(async () => [u1, u2]);
    vi.mocked(b2.cleanup.advanceUpload).mockImplementationOnce(async () => {
      c2.abort(reason);
      return { kind: "left", reason: "final" };
    });
    await expect(createPdfEvidenceScan(b2).scan(randomUUID(), c2.signal)).rejects.toBe(reason);
    expect(b2.cleanup.advanceUpload).toHaveBeenCalledTimes(1);

    const c3 = new AbortController();
    const clinic3 = randomUUID();
    const b3 = makeBase(clinic3, randomUUID(), randomUUID());
    vi.mocked(b3.blobs.delete).mockImplementationOnce(async () => {
      c3.abort(reason);
    });
    await expect(createPdfEvidenceScan(b3).scan(clinic3, c3.signal)).rejects.toBe(reason);
    expect(b3.blobs.exists).not.toHaveBeenCalled();
    expect(b3.cleanup.rescheduleDeletion).not.toHaveBeenCalled();

    const c4 = new AbortController();
    const clinic4 = randomUUID();
    const b4 = makeBase(clinic4, randomUUID(), randomUUID());
    vi.mocked(b4.blobs.delete).mockImplementationOnce(async () => {
      c4.abort(reason);
      throw new PdfCauseError("pdf_store_unavailable");
    });
    await expect(createPdfEvidenceScan(b4).scan(clinic4, c4.signal)).rejects.toBe(reason);
    expect(b4.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
  });
});

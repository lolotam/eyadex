import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import { PDF_DELETE_RECONCILE_MS } from "./domain/pdf-cleanup-delays.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfExpiryStore } from "./ports/pdf-expiry-store.ts";
import { createPdfEvidenceSweep } from "./sweep-pdf-evidence.ts";

function makeBase(clinicId: string, jobIds: readonly string[], uploadId: string) {
  const key = pdfStorageKey(clinicId, jobIds[0]!, uploadId);
  const expiry: PdfExpiryStore = {
    dueArtifacts: vi.fn(async () => []),
    expire: vi.fn(async () => ({ kind: "expire" as const })),
  };
  const cleanup: PdfCleanupStore = {
    dueJobs: vi.fn(async () => jobIds),
    jobUploads: vi.fn(async () => [uploadId]),
    advanceUpload: vi.fn(async () => ({
      kind: "deleting" as const,
      jobId: jobIds[0]!,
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
  return { key, expiry, cleanup, blobs };
}

describe("createPdfEvidenceSweep failures and aborts", () => {
  it.each(["delete", "exists"] as const)(
    "reschedules, counts storeFailed and stops the sweep immediately on PdfCauseError from %s",
    async (failingOp) => {
      const clinicId = randomUUID();
      const j1 = randomUUID();
      const j2 = randomUUID();
      const u1 = randomUUID();
      const base = makeBase(clinicId, [j1, j2], u1);
      vi.mocked(base.blobs[failingOp]).mockRejectedValueOnce(
        new PdfCauseError("pdf_store_unavailable"),
      );

      const { sweep } = createPdfEvidenceSweep(base);
      const report = await sweep(clinicId, new AbortController().signal);

      expect(report.storeFailed).toBe(1);
      expect(report.jobsVisited).toBe(1);
      expect(report.deleted).toBe(0);
      expect(base.cleanup.rescheduleDeletion).toHaveBeenCalledWith(
        clinicId,
        u1,
        PDF_DELETE_RECONCILE_MS,
      );
      expect(base.cleanup.finishDeletion).not.toHaveBeenCalled();
      expect(base.cleanup.settleJob).not.toHaveBeenCalled();
      expect(base.cleanup.jobUploads).toHaveBeenCalledTimes(1);
      expect(base.cleanup.jobUploads).toHaveBeenCalledWith(clinicId, j1);
    },
  );

  it("resumes and finishes on a second sweep after a lost DELETE response", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const base = makeBase(clinicId, [jobId], uploadId);
    const objects = new Set([base.key]);

    vi.mocked(base.blobs.delete).mockImplementation(async (key) => {
      const existed = objects.delete(key);
      if (existed) throw new PdfCauseError("pdf_store_unavailable");
    });
    vi.mocked(base.blobs.exists).mockImplementation(async (key) => objects.has(key));
    vi.mocked(base.cleanup.advanceUpload)
      .mockResolvedValueOnce({ kind: "deleting", jobId, storageKey: base.key, began: true })
      .mockResolvedValueOnce({ kind: "deleting", jobId, storageKey: base.key, began: false });

    const { sweep } = createPdfEvidenceSweep(base);
    const first = await sweep(clinicId, new AbortController().signal);
    expect(first.storeFailed).toBe(1);
    expect(first.deleted).toBe(0);
    expect(objects.has(base.key)).toBe(false);

    const second = await sweep(clinicId, new AbortController().signal);
    expect(second.storeFailed).toBe(0);
    expect(second.deleted).toBe(1);
    expect(second.markersCleared).toBe(1);
    expect(base.cleanup.finishDeletion).toHaveBeenCalledTimes(1);
  });

  it.each([new TypeError("bad type"), new RangeError("bad range")])(
    "rethrows %s from a store call without rescheduling",
    async (err) => {
      const clinicId = randomUUID();
      const jobId = randomUUID();
      const uploadId = randomUUID();
      const base = makeBase(clinicId, [jobId], uploadId);
      vi.mocked(base.blobs.delete).mockRejectedValueOnce(err);

      const { sweep } = createPdfEvidenceSweep(base);
      await expect(sweep(clinicId, new AbortController().signal)).rejects.toBe(err);
      expect(base.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
      expect(base.cleanup.finishDeletion).not.toHaveBeenCalled();
      expect(base.cleanup.settleJob).not.toHaveBeenCalled();
    },
  );

  it("rejects with signal.reason before its first read and calls nothing further", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    controller.abort(reason);
    const c1 = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
    const base = makeBase(clinicId, [randomUUID()], randomUUID());
    vi.mocked(base.expiry.dueArtifacts).mockResolvedValueOnce([c1]);

    const { sweep } = createPdfEvidenceSweep(base);
    await expect(sweep(clinicId, controller.signal)).rejects.toBe(reason);
    expect(base.expiry.dueArtifacts).not.toHaveBeenCalled();
    expect(base.expiry.expire).not.toHaveBeenCalled();
    expect(base.cleanup.dueJobs).not.toHaveBeenCalled();
  });

  it("rejects with signal.reason between two uploads of a job without settling", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const reason = new Error("stopped between uploads");
    const controller = new AbortController();
    const base = makeBase(clinicId, [jobId], u1);
    vi.mocked(base.cleanup.jobUploads).mockResolvedValueOnce([u1, u2]);
    vi.mocked(base.cleanup.advanceUpload).mockImplementationOnce(async () => {
      controller.abort(reason);
      return { kind: "left", reason: "final" };
    });

    const { sweep } = createPdfEvidenceSweep(base);
    await expect(sweep(clinicId, controller.signal)).rejects.toBe(reason);
    expect(base.cleanup.advanceUpload).toHaveBeenCalledTimes(1);
    expect(base.cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("rejects with signal.reason when aborted inside a store call and never reschedules", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, [jobId], uploadId);
    vi.mocked(base.blobs.delete).mockImplementationOnce(async () => {
      controller.abort(reason);
    });

    const { sweep } = createPdfEvidenceSweep(base);
    await expect(sweep(clinicId, controller.signal)).rejects.toBe(reason);
    expect(base.blobs.exists).not.toHaveBeenCalled();
    expect(base.cleanup.finishDeletion).not.toHaveBeenCalled();
    expect(base.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(base.cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("rejects with signal.reason when delete aborts and then throws pdf_store_unavailable", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, [jobId], uploadId);
    vi.mocked(base.blobs.delete).mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new PdfCauseError("pdf_store_unavailable");
    });

    const { sweep } = createPdfEvidenceSweep(base);
    await expect(sweep(clinicId, controller.signal)).rejects.toBe(reason);
    expect(base.blobs.exists).not.toHaveBeenCalled();
    expect(base.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(base.cleanup.finishDeletion).not.toHaveBeenCalled();
    expect(base.cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("rejects when dueArtifacts aborts and returns empty without calling expire", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, [randomUUID()], randomUUID());
    vi.mocked(base.expiry.dueArtifacts).mockImplementationOnce(async () => {
      controller.abort(reason);
      return [];
    });

    await expect(createPdfEvidenceSweep(base).sweep(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.expiry.expire).not.toHaveBeenCalled();
    expect(base.cleanup.dueJobs).not.toHaveBeenCalled();
  });

  it("rejects when expire aborts and returns expire without calling dueJobs", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const candidate = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
    const base = makeBase(clinicId, [randomUUID()], randomUUID());
    vi.mocked(base.expiry.dueArtifacts).mockImplementationOnce(async () => [candidate]);
    vi.mocked(base.expiry.expire).mockImplementationOnce(async () => {
      controller.abort(reason);
      return { kind: "expire" };
    });

    await expect(createPdfEvidenceSweep(base).sweep(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.cleanup.dueJobs).not.toHaveBeenCalled();
  });

  it("rejects when dueJobs aborts and returns empty without calling jobUploads", async () => {
    const clinicId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const base = makeBase(clinicId, [randomUUID()], randomUUID());
    vi.mocked(base.cleanup.dueJobs).mockImplementationOnce(async () => {
      controller.abort(reason);
      return [];
    });

    await expect(createPdfEvidenceSweep(base).sweep(clinicId, controller.signal)).rejects.toBe(
      reason,
    );
    expect(base.cleanup.jobUploads).not.toHaveBeenCalled();
  });
});

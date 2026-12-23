import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import {
  reconcilePdfUpload,
  visitPdfJob,
  visitPdfUpload,
  type PdfVisitCounts,
} from "./visit-pdf-job.ts";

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
  return { key, cleanup, blobs };
}

describe("visitPdfJob and visitPdfUpload abort checks and signal forwarding", () => {
  it("visitPdfJob rejects immediately on an already aborted signal without counting or calling jobUploads", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    controller.abort(reason);
    const deps = makeDeps(clinicId, jobId, uploadId);
    const counts = zeroCounts();

    await expect(
      visitPdfJob(deps, clinicId, jobId, DELAYS, counts, controller.signal),
    ).rejects.toBe(reason);
    expect(counts.jobsVisited).toBe(0);
    expect(deps.cleanup.jobUploads).not.toHaveBeenCalled();
  });

  it.each([
    { label: "mismatched", mismatch: true },
    { label: "matching", mismatch: false },
  ])(
    "reconcilePdfUpload rejects immediately on an already aborted signal with a $label storageKey without counting or calling stores",
    async ({ mismatch }) => {
      const clinicId = randomUUID();
      const jobId = randomUUID();
      const uploadId = randomUUID();
      const reason = new PdfCauseError("pdf_lease_aborted");
      const controller = new AbortController();
      controller.abort(reason);
      const deps = makeDeps(clinicId, jobId, uploadId);
      const storageKey = mismatch ? pdfStorageKey(clinicId, randomUUID(), uploadId) : deps.key;
      const counts = zeroCounts();

      await expect(
        reconcilePdfUpload(
          deps,
          clinicId,
          uploadId,
          { kind: "deleting", jobId, storageKey, began: true },
          DELAYS.reconcileMs,
          counts,
          controller.signal,
        ),
      ).rejects.toBe(reason);
      expect(counts).toEqual(zeroCounts());
      expect(deps.blobs.delete).not.toHaveBeenCalled();
      expect(deps.blobs.exists).not.toHaveBeenCalled();
      expect(deps.cleanup.finishDeletion).not.toHaveBeenCalled();
      expect(deps.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    },
  );

  it("visitPdfUpload rejects immediately on an already aborted signal without calling advanceUpload", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    controller.abort(reason);
    const deps = makeDeps(clinicId, jobId, uploadId);

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.cleanup.advanceUpload).not.toHaveBeenCalled();
  });

  it("visitPdfUpload rejects when advanceUpload aborts and returns deleting without calling blobs", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.cleanup.advanceUpload).mockImplementationOnce(async () => {
      controller.abort(reason);
      return { kind: "deleting", jobId, storageKey: deps.key, began: true };
    });

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.blobs.delete).not.toHaveBeenCalled();
    expect(deps.blobs.exists).not.toHaveBeenCalled();
  });

  it("visitPdfUpload passes the exact visit signal to both blobs.delete and blobs.exists", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const signal = new AbortController().signal;
    const deps = makeDeps(clinicId, jobId, uploadId);

    await visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), signal);
    expect(deps.blobs.delete).toHaveBeenCalledWith(deps.key, signal);
    expect(deps.blobs.exists).toHaveBeenCalledWith(deps.key, signal);
  });

  it("rejects when blobs.exists aborts and returns false without calling finishDeletion", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.blobs.exists).mockImplementationOnce(async () => {
      controller.abort(reason);
      return false;
    });

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.cleanup.finishDeletion).not.toHaveBeenCalled();
  });

  it("rejects when blobs.exists aborts and returns true without calling rescheduleDeletion", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.blobs.exists).mockImplementationOnce(async () => {
      controller.abort(reason);
      return true;
    });

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
  });

  it("rejects when rescheduleDeletion aborts in the store-failure branch after delete throws", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.blobs.delete).mockImplementationOnce(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });
    vi.mocked(deps.cleanup.rescheduleDeletion).mockImplementationOnce(async () => {
      controller.abort(reason);
      return "applied";
    });

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
  });

  it("rejects when rescheduleDeletion aborts in the still-present branch after exists returns true", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.blobs.exists).mockImplementationOnce(async () => true);
    vi.mocked(deps.cleanup.rescheduleDeletion).mockImplementationOnce(async () => {
      controller.abort(reason);
      return "applied";
    });

    await expect(
      visitPdfUpload(deps, clinicId, uploadId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
  });

  it("rejects when finishDeletion aborts and returns applied without calling settleJob", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.cleanup.finishDeletion).mockImplementationOnce(async () => {
      controller.abort(reason);
      return "applied";
    });

    await expect(
      visitPdfJob(deps, clinicId, jobId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("rejects when jobUploads aborts and returns empty without calling settleJob", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.cleanup.jobUploads).mockImplementationOnce(async () => {
      controller.abort(reason);
      return [];
    });

    await expect(
      visitPdfJob(deps, clinicId, jobId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
    expect(deps.cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("rejects when settleJob aborts and returns settled cleared", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const reason = new PdfCauseError("pdf_lease_aborted");
    const controller = new AbortController();
    const deps = makeDeps(clinicId, jobId, uploadId);
    vi.mocked(deps.cleanup.jobUploads).mockImplementationOnce(async () => []);
    vi.mocked(deps.cleanup.settleJob).mockImplementationOnce(async () => {
      controller.abort(reason);
      return { kind: "settled", marker: "cleared", uploads: 0, deleted: 0 };
    });

    await expect(
      visitPdfJob(deps, clinicId, jobId, DELAYS, zeroCounts(), controller.signal),
    ).rejects.toBe(reason);
  });
});

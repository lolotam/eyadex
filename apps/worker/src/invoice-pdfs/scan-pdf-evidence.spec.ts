import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { pdfStorageKey } from "./domain/pdf-artifact.ts";
import {
  PDF_DELETE_RECONCILE_MS,
  PDF_SWEEP_PAGE,
  PDF_UNPROVEN_RECHECK_MS,
} from "./domain/pdf-cleanup-delays.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { createPdfEvidenceScan } from "./scan-pdf-evidence.ts";

const REPORT_KEYS = [
  "anomalies",
  "deleted",
  "found",
  "jobsVisited",
  "markersCleared",
  "markersMoved",
  "markersRestored",
  "rechecked",
  "stillPresent",
  "storeFailed",
] as const;

function zeroReport() {
  return {
    found: 0,
    jobsVisited: 0,
    anomalies: 0,
    deleted: 0,
    stillPresent: 0,
    storeFailed: 0,
    rechecked: 0,
    markersCleared: 0,
    markersMoved: 0,
    markersRestored: 0,
  };
}

function makeDeps(calls: string[] = []) {
  const scans: PdfScanStore = {
    deletingDue: vi.fn(async () => {
      calls.push("deletingDue");
      return [];
    }),
    stampedUnknowns: vi.fn(async () => {
      calls.push("stampedUnknowns");
      return [];
    }),
    orphanUploads: vi.fn(async () => {
      calls.push("orphanUploads");
      return [];
    }),
    retiredPublications: vi.fn(async () => {
      calls.push("retiredPublications");
      return [];
    }),
    expiredAllocations: vi.fn(async () => {
      calls.push("expiredAllocations");
      return [];
    }),
    dueUnknowns: vi.fn(async () => {
      calls.push("dueUnknowns");
      return [];
    }),
    markerlessJobs: vi.fn(async () => {
      calls.push("markerlessJobs");
      return [];
    }),
    restoreMarker: vi.fn(async (_clinicId: string, jobId: string) => {
      calls.push(`restore:${jobId}`);
      return "restored" as const;
    }),
  };
  const cleanup: PdfCleanupStore = {
    dueJobs: vi.fn(async () => []),
    jobUploads: vi.fn(async (_clinicId: string, jobId: string) => {
      calls.push(`jobUploads:${jobId}`);
      return [];
    }),
    advanceUpload: vi.fn(async (_clinicId: string, uploadId: string) => {
      calls.push(`advance:${uploadId}`);
      return { kind: "left" as const, reason: "final" as const };
    }),
    finishDeletion: vi.fn(async (_clinicId: string, uploadId: string) => {
      calls.push(`finish:${uploadId}`);
      return "applied" as const;
    }),
    rescheduleDeletion: vi.fn(async (_clinicId: string, uploadId: string) => {
      calls.push(`reschedule:${uploadId}`);
      return "applied" as const;
    }),
    settleJob: vi.fn(async (_clinicId: string, jobId: string) => {
      calls.push(`settle:${jobId}`);
      return { kind: "settled" as const, marker: "unchanged" as const, uploads: 0, deleted: 0 };
    }),
  };
  const blobs: PdfBlobStore = {
    put: vi.fn(async () => undefined),
    delete: vi.fn(async (key: string) => {
      calls.push(`blob.delete:${key}`);
    }),
    exists: vi.fn(async (key: string) => {
      calls.push(`blob.exists:${key}`);
      return false;
    }),
  };
  return { scans, cleanup, blobs };
}

describe("createPdfEvidenceScan", () => {
  it("returns an all-zero report with exact ten numeric keys and calls each listing once with PDF_SWEEP_PAGE", async () => {
    const clinicId = randomUUID();
    const deps = makeDeps();
    const report = await createPdfEvidenceScan(deps).scan(clinicId, new AbortController().signal);

    expect(report).toEqual(zeroReport());
    expect(Object.keys(report).sort()).toEqual([...REPORT_KEYS]);
    for (const key of REPORT_KEYS) expect(typeof report[key]).toBe("number");
    for (const method of [
      "deletingDue",
      "stampedUnknowns",
      "orphanUploads",
      "retiredPublications",
      "expiredAllocations",
      "dueUnknowns",
      "markerlessJobs",
    ] as const) {
      expect(deps.scans[method]).toHaveBeenCalledTimes(1);
      expect(deps.scans[method]).toHaveBeenCalledWith(clinicId, PDF_SWEEP_PAGE);
    }
    expect(deps.cleanup.advanceUpload).not.toHaveBeenCalled();
    expect(deps.cleanup.settleJob).not.toHaveBeenCalled();
    expect(deps.scans.restoreMarker).not.toHaveBeenCalled();
    expect(deps.cleanup.jobUploads).not.toHaveBeenCalled();
    expect(deps.cleanup.finishDeletion).not.toHaveBeenCalled();
    expect(deps.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(deps.blobs.delete).not.toHaveBeenCalled();
    expect(deps.blobs.exists).not.toHaveBeenCalled();
  });

  it("validates delays and passes defaults to advanceUpload and custom reconcileMs to rescheduleDeletion", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const key = pdfStorageKey(clinicId, jobId, uploadId);
    const deps = makeDeps();
    for (const bad of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => createPdfEvidenceScan({ ...deps, recheckMs: bad })).toThrow(TypeError);
      expect(() => createPdfEvidenceScan({ ...deps, reconcileMs: bad })).toThrow(TypeError);
    }

    vi.mocked(deps.scans.deletingDue).mockImplementationOnce(async () => [uploadId]);
    vi.mocked(deps.cleanup.advanceUpload).mockImplementationOnce(async () => ({
      kind: "deleting",
      jobId,
      storageKey: key,
      began: false,
    }));
    vi.mocked(deps.blobs.exists).mockImplementationOnce(async () => true);

    const report = await createPdfEvidenceScan(deps).scan(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), found: 1, stillPresent: 1 });
    expect(deps.cleanup.advanceUpload).toHaveBeenCalledWith(clinicId, uploadId, {
      recheckMs: PDF_UNPROVEN_RECHECK_MS,
      reconcileMs: PDF_DELETE_RECONCILE_MS,
    });
    expect(deps.cleanup.rescheduleDeletion).toHaveBeenCalledWith(
      clinicId,
      uploadId,
      PDF_DELETE_RECONCILE_MS,
    );
  });

  it("counts markersCleared when a restored markerless job settles with cleared", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const deps = makeDeps();
    vi.mocked(deps.scans.markerlessJobs).mockImplementationOnce(async () => [jobId]);
    vi.mocked(deps.cleanup.settleJob).mockImplementationOnce(async () => ({
      kind: "settled",
      marker: "cleared",
      uploads: 0,
      deleted: 0,
    }));

    const report = await createPdfEvidenceScan(deps).scan(clinicId, new AbortController().signal);
    expect(report).toEqual({
      ...zeroReport(),
      jobsVisited: 1,
      markersRestored: 1,
      markersCleared: 1,
    });
  });

  it("counts mismatched keys as anomalies and ignores non-anomaly leave reasons and gone finishDeletion", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uBadKey = randomUUID();
    const uMissing = randomUUID();
    const uWaiting = randomUUID();
    const uGone = randomUUID();
    const deps = makeDeps();

    vi.mocked(deps.scans.deletingDue).mockImplementationOnce(async () => [
      uBadKey,
      uMissing,
      uWaiting,
      uGone,
    ]);
    vi.mocked(deps.cleanup.advanceUpload)
      .mockImplementationOnce(async () => ({
        kind: "deleting",
        jobId,
        storageKey: pdfStorageKey(clinicId, randomUUID(), uBadKey),
        began: true,
      }))
      .mockImplementationOnce(async () => ({ kind: "left", reason: "missing" }))
      .mockImplementationOnce(async () => ({ kind: "left", reason: "waiting" }))
      .mockImplementationOnce(async () => ({
        kind: "deleting",
        jobId,
        storageKey: pdfStorageKey(clinicId, jobId, uGone),
        began: false,
      }));
    vi.mocked(deps.cleanup.finishDeletion).mockImplementationOnce(async () => "gone");

    const report = await createPdfEvidenceScan(deps).scan(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), found: 4, anomalies: 2 });
    expect(deps.blobs.delete).toHaveBeenCalledTimes(1);
    expect(deps.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
  });
});

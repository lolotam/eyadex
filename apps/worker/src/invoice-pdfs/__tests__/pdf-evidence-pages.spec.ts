import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError, pdfStorageKey } from "../domain/pdf-artifact.ts";
import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import {
  PDF_SCAN_CATEGORIES as POLICY_SCAN_CATEGORIES,
  PDF_SWEEP_CATEGORIES as POLICY_SWEEP_CATEGORIES,
} from "../pdf-schedule-policy.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "../ports/pdf-cleanup-store.ts";
import type { PdfExpiryCandidate, PdfExpiryStore } from "../ports/pdf-expiry-store.ts";
import type { PdfScanStore } from "../ports/pdf-scan-store.ts";
import {
  createPdfEvidenceScan,
  PDF_SCAN_CATEGORIES,
  type PdfScanCategory,
} from "../scan-pdf-evidence.ts";
import {
  createPdfEvidenceSweep,
  PDF_SWEEP_CATEGORIES,
  type PdfSweepCategory,
} from "../sweep-pdf-evidence.ts";

const clinicId = randomUUID();

function fakeBlobs(overrides: Partial<PdfBlobStore> = {}): PdfBlobStore {
  return {
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    exists: vi.fn(async () => false),
    ...overrides,
  };
}

function fakeCleanup(overrides: Partial<PdfCleanupStore> = {}): PdfCleanupStore {
  return {
    dueJobs: vi.fn(async () => []),
    jobUploads: vi.fn(async () => []),
    advanceUpload: vi.fn(async () => ({ kind: "left" as const, reason: "waiting" as const })),
    finishDeletion: vi.fn(async () => "applied" as const),
    rescheduleDeletion: vi.fn(async () => "applied" as const),
    settleJob: vi.fn(async () => ({
      kind: "settled" as const,
      marker: "cleared" as const,
      uploads: 0,
      deleted: 0,
    })),
    ...overrides,
  };
}

function fakeExpiry(overrides: Partial<PdfExpiryStore> = {}): PdfExpiryStore {
  return {
    dueArtifacts: vi.fn(async () => []),
    expire: vi.fn(async () => ({ kind: "expire" as const })),
    ...overrides,
  };
}

function fakeScans(overrides: Partial<PdfScanStore> = {}): PdfScanStore {
  return {
    deletingDue: vi.fn(async () => []),
    stampedUnknowns: vi.fn(async () => []),
    orphanUploads: vi.fn(async () => []),
    retiredPublications: vi.fn(async () => []),
    expiredAllocations: vi.fn(async () => []),
    dueUnknowns: vi.fn(async () => []),
    markerlessJobs: vi.fn(async () => []),
    restoreMarker: vi.fn(async () => "restored" as const),
    ...overrides,
  };
}

function makeCandidate(): PdfExpiryCandidate {
  return { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
}

describe("pdf-evidence-pages", () => {
  it("re-exports canonical sweep and scan categories from pdf-schedule-policy", () => {
    expect(PDF_SWEEP_CATEGORIES).toBe(POLICY_SWEEP_CATEGORIES);
    expect(PDF_SCAN_CATEGORIES).toBe(POLICY_SCAN_CATEGORIES);
  });

  it("sweepPage handles expiry and jobs categories with exact listed and more", async () => {
    const expiry = fakeExpiry({
      dueArtifacts: vi.fn(async () => Array.from({ length: PDF_SWEEP_PAGE - 1 }, makeCandidate)),
    });
    const sweep = createPdfEvidenceSweep({ expiry, cleanup: fakeCleanup(), blobs: fakeBlobs() });
    const signal = new AbortController().signal;

    const expiryPage = await sweep.sweepPage(clinicId, "expiry", signal);
    expect(expiryPage.listed).toBe(19);
    expect(expiryPage.more).toBe(false);
    expect(expiryPage.report.expired).toBe(19);

    const jobIds = Array.from({ length: PDF_SWEEP_PAGE }, () => randomUUID());
    const cleanup = fakeCleanup({ dueJobs: vi.fn(async () => jobIds) });
    const jobsSweep = createPdfEvidenceSweep({ expiry, cleanup, blobs: fakeBlobs() });
    const jobsPage = await jobsSweep.sweepPage(clinicId, "jobs", signal);
    expect(jobsPage.listed).toBe(20);
    expect(jobsPage.more).toBe(true);
    expect(jobsPage.report.jobsVisited).toBe(20);
    expect(jobsPage.report.markersCleared).toBe(20);
  });

  it("scanPage covers all 6 upload categories with found === listed and more boundary", async () => {
    const uploadCategories: readonly Exclude<PdfScanCategory, "markerlessJobs">[] = [
      "deletingDue",
      "stampedUnknowns",
      "orphanUploads",
      "retiredPublications",
      "expiredAllocations",
      "dueUnknowns",
    ];
    for (const category of uploadCategories) {
      const ids = Array.from({ length: PDF_SWEEP_PAGE }, () => randomUUID());
      const scans = fakeScans({ [category]: vi.fn(async () => ids) });
      const scan = createPdfEvidenceScan({ scans, cleanup: fakeCleanup(), blobs: fakeBlobs() });
      const page = await scan.scanPage(clinicId, category, new AbortController().signal);
      expect(page.listed).toBe(20);
      expect(page.report.found).toBe(20);
      expect(page.more).toBe(true);
    }
  });

  it("scanPage markerlessJobs restores first, skips gone, keeps found 0, counts listed accurately", async () => {
    const [goneJob, restoredJob] = [randomUUID(), randomUUID()];
    const cleanup = fakeCleanup();
    const scans = fakeScans({
      markerlessJobs: vi.fn(async () => [goneJob, restoredJob]),
      restoreMarker: vi.fn(async (_c, id) => (id === goneJob ? "gone" : "restored")),
    });
    const scan = createPdfEvidenceScan({ scans, cleanup, blobs: fakeBlobs() });
    const page = await scan.scanPage(clinicId, "markerlessJobs", new AbortController().signal);

    expect(page.listed).toBe(2);
    expect(page.more).toBe(false);
    expect(page.report.found).toBe(0);
    expect(page.report.markersRestored).toBe(1);
    expect(page.report.jobsVisited).toBe(1);
    expect(cleanup.jobUploads).toHaveBeenCalledTimes(1);
    expect(cleanup.jobUploads).toHaveBeenCalledWith(clinicId, restoredJob);
    expect(cleanup.settleJob).toHaveBeenCalledWith(clinicId, restoredJob);
  });

  it("rejects invalid category with TypeError before abort check or any store read", async () => {
    const expiry = fakeExpiry();
    const cleanup = fakeCleanup();
    const scans = fakeScans();
    const aborted = AbortSignal.abort(new Error("already_aborted"));

    const sweep = createPdfEvidenceSweep({ expiry, cleanup, blobs: fakeBlobs() });
    await expect(
      sweep.sweepPage(clinicId, "bogus" as PdfSweepCategory, aborted),
    ).rejects.toThrowError(new TypeError("invalid_pdf_category"));
    expect(expiry.dueArtifacts).not.toHaveBeenCalled();
    expect(cleanup.dueJobs).not.toHaveBeenCalled();

    const scan = createPdfEvidenceScan({ scans, cleanup, blobs: fakeBlobs() });
    await expect(scan.scanPage(clinicId, "bogus" as PdfScanCategory, aborted)).rejects.toThrowError(
      new TypeError("invalid_pdf_category"),
    );
    expect(scans.deletingDue).not.toHaveBeenCalled();
    expect(scans.markerlessJobs).not.toHaveBeenCalled();
  });

  it("preserves listed count when halting early on PdfCauseError from blob store", async () => {
    const [u1, u2] = [randomUUID(), randomUUID()];
    const jobId = randomUUID();
    const cleanup = fakeCleanup({
      advanceUpload: vi.fn(async (_c, uploadId) => ({
        kind: "deleting" as const,
        jobId,
        storageKey: pdfStorageKey(clinicId, jobId, uploadId),
        began: true,
      })),
    });
    const blobs = fakeBlobs({
      delete: vi.fn(async () => {
        throw new PdfCauseError("pdf_store_unavailable");
      }),
    });
    const scans = fakeScans({ deletingDue: vi.fn(async () => [u1, u2]) });
    const scan = createPdfEvidenceScan({ scans, cleanup, blobs });

    const page = await scan.scanPage(clinicId, "deletingDue", new AbortController().signal);
    expect(page.listed).toBe(2);
    expect(page.report.found).toBe(2);
    expect(page.report.storeFailed).toBe(1);
    expect(cleanup.advanceUpload).toHaveBeenCalledTimes(1);
    expect(cleanup.rescheduleDeletion).toHaveBeenCalledWith(clinicId, u1, 60_000);

    const [j1, j2] = [randomUUID(), randomUUID()];
    const jobsCleanup = fakeCleanup({
      dueJobs: vi.fn(async () => [j1, j2]),
      jobUploads: vi.fn(async () => [u1]),
      advanceUpload: vi.fn(async () => ({
        kind: "deleting" as const,
        jobId: j1,
        storageKey: pdfStorageKey(clinicId, j1, u1),
        began: true,
      })),
    });
    const sweep = createPdfEvidenceSweep({ expiry: fakeExpiry(), cleanup: jobsCleanup, blobs });
    const jobsPage = await sweep.sweepPage(clinicId, "jobs", new AbortController().signal);
    expect(jobsPage.listed).toBe(2);
    expect(jobsPage.report.storeFailed).toBe(1);
    expect(jobsCleanup.jobUploads).toHaveBeenCalledTimes(1);
  });

  it("rethrows non-PdfCauseError (DB, TypeError, RangeError) instead of counting storeFailed", async () => {
    const uploadId = randomUUID();
    const jobId = randomUUID();
    const cleanup = fakeCleanup({
      advanceUpload: vi.fn(async () => ({
        kind: "deleting" as const,
        jobId,
        storageKey: pdfStorageKey(clinicId, jobId, uploadId),
        began: true,
      })),
    });
    for (const err of [
      new TypeError("bad_input"),
      new RangeError("bad_range"),
      new Error("db_down"),
    ]) {
      const blobs = fakeBlobs({
        exists: vi.fn(async () => {
          throw err;
        }),
      });
      const scans = fakeScans({ deletingDue: vi.fn(async () => [uploadId]) });
      const scan = createPdfEvidenceScan({ scans, cleanup, blobs });
      await expect(
        scan.scanPage(clinicId, "deletingDue", new AbortController().signal),
      ).rejects.toBe(err);
    }
  });

  it("keeps full sweep() and scan() order and early-stop backwards compatibility", async () => {
    const order: string[] = [];
    const jobId = randomUUID();
    const cleanup = fakeCleanup({
      dueJobs: vi.fn(async () => {
        order.push("jobs");
        return [jobId];
      }),
      advanceUpload: vi.fn(async () => ({
        kind: "deleting" as const,
        jobId,
        storageKey: pdfStorageKey(clinicId, jobId, randomUUID()),
        began: true,
      })),
    });
    const expiry = fakeExpiry({
      dueArtifacts: vi.fn(async () => {
        order.push("expiry");
        return [];
      }),
    });
    const sweep = createPdfEvidenceSweep({ expiry, cleanup, blobs: fakeBlobs() });
    const sweepReport = await sweep.sweep(clinicId, new AbortController().signal);
    expect(order).toEqual(["expiry", "jobs"]);
    expect(sweepReport.jobsVisited).toBe(1);

    const scanOrder: string[] = [];
    const [u1, u2] = [randomUUID(), randomUUID()];
    const scanCleanup = fakeCleanup({
      advanceUpload: vi.fn(async (_c, id) => ({
        kind: "deleting" as const,
        jobId,
        storageKey: pdfStorageKey(clinicId, jobId, id),
        began: true,
      })),
    });
    const scanBlobs = fakeBlobs({
      delete: vi.fn(async () => {
        throw new PdfCauseError("pdf_store_unavailable");
      }),
    });
    const scans = fakeScans({
      deletingDue: vi.fn(async () => {
        scanOrder.push("deletingDue");
        return [u1];
      }),
      stampedUnknowns: vi.fn(async () => {
        scanOrder.push("stampedUnknowns");
        return [u2];
      }),
    });
    const scan = createPdfEvidenceScan({ scans, cleanup: scanCleanup, blobs: scanBlobs });
    const scanReport = await scan.scan(clinicId, new AbortController().signal);
    expect(scanOrder).toEqual(["deletingDue"]);
    expect(scanReport.storeFailed).toBe(1);
    expect(scanReport.found).toBe(1);
  });
});

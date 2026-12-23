import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { pdfStorageKey } from "./domain/pdf-artifact.ts";
import {
  PDF_DELETE_RECONCILE_MS,
  PDF_SWEEP_PAGE,
  PDF_UNPROVEN_RECHECK_MS,
} from "./domain/pdf-cleanup-delays.ts";
import type { PdfExpiryCandidate, PdfExpiryStore } from "./ports/pdf-expiry-store.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type {
  PdfCleanupDelays,
  PdfCleanupStore,
  PdfJobSettle,
  PdfUploadAdvance,
} from "./ports/pdf-cleanup-store.ts";
import { createPdfEvidenceSweep } from "./sweep-pdf-evidence.ts";

const REPORT_KEYS = [
  "anomalies",
  "deleted",
  "expired",
  "jobsVisited",
  "markersCleared",
  "markersMoved",
  "rechecked",
  "stillPresent",
  "storeFailed",
] as const;

function zeroReport() {
  return {
    expired: 0,
    anomalies: 0,
    jobsVisited: 0,
    deleted: 0,
    stillPresent: 0,
    storeFailed: 0,
    rechecked: 0,
    markersCleared: 0,
    markersMoved: 0,
  };
}

function makeDeps() {
  const calls: string[] = [];
  const expiry: PdfExpiryStore = {
    dueArtifacts: vi.fn(
      async (_clinicId: string, _limit: number): Promise<readonly PdfExpiryCandidate[]> => {
        calls.push("dueArtifacts");
        return [];
      },
    ),
    expire: vi.fn(async (_clinicId: string, candidate: PdfExpiryCandidate) => {
      calls.push(`expire:${candidate.artifactId}`);
      return { kind: "expire" as const };
    }),
  };
  const cleanup: PdfCleanupStore = {
    dueJobs: vi.fn(async (_clinicId: string, _limit: number): Promise<readonly string[]> => {
      calls.push("dueJobs");
      return [];
    }),
    jobUploads: vi.fn(async (_clinicId: string, jobId: string): Promise<readonly string[]> => {
      calls.push(`jobUploads:${jobId}`);
      return [];
    }),
    advanceUpload: vi.fn(
      async (
        _clinicId: string,
        uploadId: string,
        _delays: PdfCleanupDelays,
      ): Promise<PdfUploadAdvance> => {
        calls.push(`advance:${uploadId}`);
        return { kind: "left", reason: "final" };
      },
    ),
    finishDeletion: vi.fn(async (_clinicId: string, uploadId: string) => {
      calls.push(`finish:${uploadId}`);
      return "applied" as const;
    }),
    rescheduleDeletion: vi.fn(async (_clinicId: string, uploadId: string, _reconcileMs: number) => {
      calls.push(`reschedule:${uploadId}`);
      return "applied" as const;
    }),
    settleJob: vi.fn(async (_clinicId: string, jobId: string): Promise<PdfJobSettle> => {
      calls.push(`settle:${jobId}`);
      return { kind: "settled", marker: "unchanged", uploads: 0, deleted: 0 };
    }),
  };
  const blobs: PdfBlobStore = {
    put: vi.fn(async () => undefined),
    delete: vi.fn(async (key: string, _signal: AbortSignal) => {
      calls.push(`blob.delete:${key}`);
    }),
    exists: vi.fn(async (key: string, _signal: AbortSignal) => {
      calls.push(`blob.exists:${key}`);
      return false;
    }),
  };
  return { calls, expiry, cleanup, blobs };
}

describe("createPdfEvidenceSweep", () => {
  it("returns an all-zero report with exactly the nine numeric keys when nothing is due", async () => {
    const deps = makeDeps();
    const { sweep } = createPdfEvidenceSweep(deps);
    const report = await sweep(randomUUID(), new AbortController().signal);
    expect(report).toEqual(zeroReport());
    expect(Object.keys(report).sort()).toEqual([...REPORT_KEYS]);
    for (const key of REPORT_KEYS) {
      expect(typeof report[key]).toBe("number");
    }
    expect(deps.expiry.dueArtifacts).toHaveBeenCalledWith(expect.any(String), PDF_SWEEP_PAGE);
    expect(deps.cleanup.dueJobs).toHaveBeenCalledWith(expect.any(String), PDF_SWEEP_PAGE);
  });

  it("validates optional delays as positive safe integers and defaults them", async () => {
    const deps = makeDeps();
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const bad of invalid) {
      expect(() => createPdfEvidenceSweep({ ...deps, recheckMs: bad })).toThrow(TypeError);
      expect(() => createPdfEvidenceSweep({ ...deps, reconcileMs: bad })).toThrow(TypeError);
    }

    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([jobId]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce([uploadId]);
    vi.mocked(deps.cleanup.advanceUpload).mockResolvedValueOnce({ kind: "unproven" });

    const { sweep } = createPdfEvidenceSweep(deps);
    await sweep(clinicId, new AbortController().signal);
    expect(deps.cleanup.advanceUpload).toHaveBeenCalledWith(clinicId, uploadId, {
      recheckMs: PDF_UNPROVEN_RECHECK_MS,
      reconcileMs: PDF_DELETE_RECONCILE_MS,
    });
  });

  it("runs expiry before jobs, processes each job's uploads in order and settles before the next job", async () => {
    const deps = makeDeps();
    const clinicId = randomUUID();
    const c1 = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
    const c2 = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
    const j1 = randomUUID();
    const j2 = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const key1 = pdfStorageKey(clinicId, j1, u1);
    const signal = new AbortController().signal;

    vi.mocked(deps.expiry.dueArtifacts).mockResolvedValueOnce([c1, c2]);
    vi.mocked(deps.expiry.expire)
      .mockResolvedValueOnce({ kind: "expire" })
      .mockResolvedValueOnce({ kind: "gone" });
    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([j1, j2]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce([u1, u2]).mockResolvedValueOnce([]);
    vi.mocked(deps.cleanup.advanceUpload)
      .mockResolvedValueOnce({ kind: "deleting", jobId: j1, storageKey: key1, began: true })
      .mockResolvedValueOnce({ kind: "unproven" });
    vi.mocked(deps.cleanup.settleJob)
      .mockResolvedValueOnce({ kind: "settled", marker: "moved", uploads: 2, deleted: 1 })
      .mockResolvedValueOnce({ kind: "settled", marker: "cleared", uploads: 0, deleted: 0 });

    const { sweep } = createPdfEvidenceSweep(deps);
    const report = await sweep(clinicId, signal);

    expect(deps.calls).toEqual([
      "dueArtifacts",
      `expire:${c1.artifactId}`,
      `expire:${c2.artifactId}`,
      "dueJobs",
      `jobUploads:${j1}`,
      `advance:${u1}`,
      `blob.delete:${key1}`,
      `blob.exists:${key1}`,
      `finish:${u1}`,
      `advance:${u2}`,
      `settle:${j1}`,
      `jobUploads:${j2}`,
      `settle:${j2}`,
    ]);
    expect(deps.blobs.delete).toHaveBeenCalledWith(key1, signal);
    expect(deps.blobs.exists).toHaveBeenCalledWith(key1, signal);
    expect(report).toEqual({
      ...zeroReport(),
      expired: 1,
      jobsVisited: 2,
      deleted: 1,
      rechecked: 1,
      markersMoved: 1,
      markersCleared: 1,
    });
  });

  it("counts inconsistent and missing leaves as anomalies, and ignores other leave reasons", async () => {
    const deps = makeDeps();
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const reasons = [
      "final",
      "waiting",
      "live",
      "live_artifact",
      "inconsistent",
      "missing",
    ] as const;
    const uploads = reasons.map(() => randomUUID());

    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([jobId]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce(uploads);
    reasons.forEach((reason) => {
      vi.mocked(deps.cleanup.advanceUpload).mockResolvedValueOnce({ kind: "left", reason });
    });

    const { sweep } = createPdfEvidenceSweep(deps);
    const report = await sweep(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), jobsVisited: 1, anomalies: 2 });
  });

  it("does not count gone from expire or finishDeletion, and counts expiry anomalies", async () => {
    const deps = makeDeps();
    const clinicId = randomUUID();
    const j1 = randomUUID();
    const u1 = randomUUID();
    const key1 = pdfStorageKey(clinicId, j1, u1);
    const c1 = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };
    const c2 = { jobId: randomUUID(), uploadId: randomUUID(), artifactId: randomUUID() };

    vi.mocked(deps.expiry.dueArtifacts).mockResolvedValueOnce([c1, c2]);
    vi.mocked(deps.expiry.expire)
      .mockResolvedValueOnce({ kind: "anomaly", reason: "mirror_mismatch" })
      .mockResolvedValueOnce({ kind: "gone" });
    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([j1]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce([u1]);
    vi.mocked(deps.cleanup.advanceUpload).mockResolvedValueOnce({
      kind: "deleting",
      jobId: j1,
      storageKey: key1,
      began: true,
    });
    vi.mocked(deps.cleanup.finishDeletion).mockResolvedValueOnce("gone");
    vi.mocked(deps.cleanup.settleJob).mockResolvedValueOnce({ kind: "gone" });

    const { sweep } = createPdfEvidenceSweep(deps);
    const report = await sweep(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), anomalies: 1, jobsVisited: 1 });
  });

  it("counts a mismatched storage key as an anomaly without calling blobs or rescheduling", async () => {
    const deps = makeDeps();
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const wrongKey = pdfStorageKey(clinicId, randomUUID(), uploadId);

    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([jobId]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce([uploadId]);
    vi.mocked(deps.cleanup.advanceUpload).mockResolvedValueOnce({
      kind: "deleting",
      jobId,
      storageKey: wrongKey,
      began: true,
    });

    const { sweep } = createPdfEvidenceSweep(deps);
    const report = await sweep(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), jobsVisited: 1, anomalies: 1 });
    expect(deps.blobs.delete).not.toHaveBeenCalled();
    expect(deps.blobs.exists).not.toHaveBeenCalled();
    expect(deps.cleanup.rescheduleDeletion).not.toHaveBeenCalled();
    expect(deps.cleanup.finishDeletion).not.toHaveBeenCalled();
  });

  it("reschedules and counts stillPresent when exists returns true after delete", async () => {
    const deps = makeDeps();
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const key = pdfStorageKey(clinicId, jobId, uploadId);

    vi.mocked(deps.cleanup.dueJobs).mockResolvedValueOnce([jobId]);
    vi.mocked(deps.cleanup.jobUploads).mockResolvedValueOnce([uploadId]);
    vi.mocked(deps.cleanup.advanceUpload).mockResolvedValueOnce({
      kind: "deleting",
      jobId,
      storageKey: key,
      began: true,
    });
    vi.mocked(deps.blobs.exists).mockResolvedValueOnce(true);

    const { sweep } = createPdfEvidenceSweep({ ...deps, reconcileMs: 12_345 });
    const report = await sweep(clinicId, new AbortController().signal);
    expect(report).toEqual({ ...zeroReport(), jobsVisited: 1, stillPresent: 1 });
    expect(deps.cleanup.rescheduleDeletion).toHaveBeenCalledWith(clinicId, uploadId, 12_345);
    expect(deps.cleanup.finishDeletion).not.toHaveBeenCalled();
  });
});

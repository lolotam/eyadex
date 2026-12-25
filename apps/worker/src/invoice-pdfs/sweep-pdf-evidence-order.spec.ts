import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfExpiryCandidate, PdfExpiryStore } from "./ports/pdf-expiry-store.ts";
import { createPdfEvidenceSweep } from "./sweep-pdf-evidence.ts";

describe("createPdfEvidenceSweep ordering", () => {
  it("runs expiry before jobs, processes each job's uploads in order and settles before the next job", async () => {
    const calls: string[] = [];
    const clinicId = randomUUID();
    const c1: PdfExpiryCandidate = {
      jobId: randomUUID(),
      uploadId: randomUUID(),
      artifactId: randomUUID(),
    };
    const c2: PdfExpiryCandidate = {
      jobId: randomUUID(),
      uploadId: randomUUID(),
      artifactId: randomUUID(),
    };
    const j1 = randomUUID();
    const j2 = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const key1 = pdfStorageKey(clinicId, j1, u1);
    const signal = new AbortController().signal;

    const expiry: PdfExpiryStore = {
      dueArtifacts: vi.fn(async () => {
        calls.push("dueArtifacts");
        return [c1, c2];
      }),
      expire: vi
        .fn<PdfExpiryStore["expire"]>()
        .mockImplementationOnce(async (_clinicId, candidate) => {
          calls.push(`expire:${candidate.artifactId}`);
          return { kind: "expire" };
        })
        .mockImplementationOnce(async (_clinicId, candidate) => {
          calls.push(`expire:${candidate.artifactId}`);
          return { kind: "gone" };
        }),
    };
    const cleanup: PdfCleanupStore = {
      dueJobs: vi.fn(async () => {
        calls.push("dueJobs");
        return [j1, j2];
      }),
      jobUploads: vi
        .fn<PdfCleanupStore["jobUploads"]>()
        .mockImplementationOnce(async (_clinicId, jobId) => {
          calls.push(`jobUploads:${jobId}`);
          return [u1, u2];
        })
        .mockImplementationOnce(async (_clinicId, jobId) => {
          calls.push(`jobUploads:${jobId}`);
          return [];
        }),
      advanceUpload: vi
        .fn<PdfCleanupStore["advanceUpload"]>()
        .mockImplementationOnce(async (_clinicId, uploadId) => {
          calls.push(`advance:${uploadId}`);
          return { kind: "deleting", jobId: j1, storageKey: key1, began: true };
        })
        .mockImplementationOnce(async (_clinicId, uploadId) => {
          calls.push(`advance:${uploadId}`);
          return { kind: "unproven" };
        }),
      finishDeletion: vi.fn(async (_clinicId, uploadId) => {
        calls.push(`finish:${uploadId}`);
        return "applied" as const;
      }),
      rescheduleDeletion: vi.fn(async () => "applied" as const),
      settleJob: vi
        .fn<PdfCleanupStore["settleJob"]>()
        .mockImplementationOnce(async (_clinicId, jobId) => {
          calls.push(`settle:${jobId}`);
          return { kind: "settled", marker: "moved", uploads: 2, deleted: 1 };
        })
        .mockImplementationOnce(async (_clinicId, jobId) => {
          calls.push(`settle:${jobId}`);
          return { kind: "settled", marker: "cleared", uploads: 0, deleted: 0 };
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

    const { sweep } = createPdfEvidenceSweep({ expiry, cleanup, blobs });
    const report = await sweep(clinicId, signal);

    expect(calls).toEqual([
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
    expect(blobs.delete).toHaveBeenCalledWith(key1, signal);
    expect(blobs.exists).toHaveBeenCalledWith(key1, signal);
    expect(report).toEqual({
      expired: 1,
      anomalies: 0,
      jobsVisited: 2,
      deleted: 1,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 1,
      markersCleared: 1,
      markersMoved: 1,
    });
  });
});

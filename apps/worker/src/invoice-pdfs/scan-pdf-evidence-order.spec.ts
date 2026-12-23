import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { createPdfEvidenceScan } from "./scan-pdf-evidence.ts";

describe("createPdfEvidenceScan ordering", () => {
  it("runs listings 1-6 in order before listing 7, sums found, and settles only inside listing 7", async () => {
    const calls: string[] = [];
    const clinicId = randomUUID();
    const j1 = randomUUID();
    const j2 = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const u3 = randomUUID();
    const u4 = randomUUID();
    const key1 = pdfStorageKey(clinicId, j1, u1);
    const key3 = pdfStorageKey(clinicId, j2, u3);
    const signal = new AbortController().signal;

    const scans: PdfScanStore = {
      deletingDue: vi.fn(async () => {
        calls.push("deletingDue");
        return [u1];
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
        return [u2];
      }),
      dueUnknowns: vi.fn(async () => {
        calls.push("dueUnknowns");
        return [];
      }),
      markerlessJobs: vi.fn(async () => {
        calls.push("markerlessJobs");
        return [j1, j2];
      }),
      restoreMarker: vi
        .fn<PdfScanStore["restoreMarker"]>()
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`restore:${id}`);
          return "gone";
        })
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`restore:${id}`);
          return "restored";
        }),
    };
    const cleanup: PdfCleanupStore = {
      dueJobs: vi.fn(async () => []),
      jobUploads: vi.fn(async (_c, id) => {
        calls.push(`jobUploads:${id}`);
        return [u3, u4];
      }),
      advanceUpload: vi
        .fn<PdfCleanupStore["advanceUpload"]>()
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`advance:${id}`);
          return { kind: "deleting", jobId: j1, storageKey: key1, began: false };
        })
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`advance:${id}`);
          return { kind: "unproven" };
        })
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`advance:${id}`);
          return { kind: "deleting", jobId: j2, storageKey: key3, began: true };
        })
        .mockImplementationOnce(async (_c, id) => {
          calls.push(`advance:${id}`);
          return { kind: "left", reason: "inconsistent" };
        }),
      finishDeletion: vi.fn(async (_c, id) => {
        calls.push(`finish:${id}`);
        return "applied" as const;
      }),
      rescheduleDeletion: vi.fn(async () => "applied" as const),
      settleJob: vi.fn(async (_c, id) => {
        calls.push(`settle:${id}`);
        return { kind: "settled" as const, marker: "moved" as const, uploads: 2, deleted: 1 };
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

    const report = await createPdfEvidenceScan({ cleanup, scans, blobs }).scan(clinicId, signal);
    expect(calls).toEqual([
      "deletingDue",
      `advance:${u1}`,
      `blob.delete:${key1}`,
      `blob.exists:${key1}`,
      `finish:${u1}`,
      "stampedUnknowns",
      "orphanUploads",
      "retiredPublications",
      "expiredAllocations",
      `advance:${u2}`,
      "dueUnknowns",
      "markerlessJobs",
      `restore:${j1}`,
      `restore:${j2}`,
      `jobUploads:${j2}`,
      `advance:${u3}`,
      `blob.delete:${key3}`,
      `blob.exists:${key3}`,
      `finish:${u3}`,
      `advance:${u4}`,
      `settle:${j2}`,
    ]);
    expect(blobs.delete).toHaveBeenCalledWith(key1, signal);
    expect(blobs.exists).toHaveBeenCalledWith(key1, signal);
    expect(report).toEqual({
      found: 2,
      jobsVisited: 1,
      anomalies: 1,
      deleted: 2,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 1,
      markersCleared: 0,
      markersMoved: 1,
      markersRestored: 1,
    });
  });
});

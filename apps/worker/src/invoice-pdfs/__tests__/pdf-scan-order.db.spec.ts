import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { createPdfEvidenceScan } from "../scan-pdf-evidence.ts";
import { seedReadyBundles } from "./pdf-bundle-batch-fixtures.ts";
import { makeFakeBlobs, readFullUpload } from "./pdf-cleanup-fixtures.ts";
import { cancelSyntheticActiveJobs, ownerJson, q, seedWorld, urls } from "./pdf-job-fixtures.ts";
import {
  seedNonTerminalJob,
  seedUploadAndArtifact,
  seedUploadWithExactId,
} from "./pdf-scan-fixtures.ts";

let app: Database;
let scans: PgPdfScanStore;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  scans = new PgPdfScanStore(app);
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfScanStore ordering, paging, isolation and starvation (A9)", () => {
  it("orders by cleanup_due_at ascending, nulls last, and breaks ties by ascending id", async () => {
    const world = seedWorld();
    const jobId = seedNonTerminalJob(world.clinicId, world.invoiceId, "retry_wait");
    const earliest = "2026-01-01 00:00:00.000000+00";
    const tied = "2026-01-02 00:00:00.123456+00";
    const tiedIdsAsc = Array.from({ length: 8 }, () => randomUUID()).sort();
    const tiedIdsDesc = [...tiedIdsAsc].reverse();

    // Insert eight tied rows in strictly descending id order so physical order cannot match id order.
    for (const [index, id] of tiedIdsDesc.entries()) {
      seedUploadWithExactId(world.clinicId, jobId, id, {
        attempt: index + 1,
        state: "unknown",
        writerStopped: false,
        cleanupDueAt: tied,
      });
    }
    const nullDue = seedUploadWithExactId(world.clinicId, jobId, randomUUID(), {
      attempt: tiedIdsDesc.length + 1,
      state: "unknown",
      writerStopped: false,
      cleanupDueAt: null,
    });
    const firstDue = seedUploadWithExactId(world.clinicId, jobId, randomUUID(), {
      attempt: tiedIdsDesc.length + 2,
      state: "unknown",
      writerStopped: false,
      cleanupDueAt: earliest,
    });

    const tiedDueStamps = tiedIdsDesc.map(
      (id) => readFullUpload(world.clinicId, id).cleanup_due_at,
    );
    expect(new Set(tiedDueStamps).size).toBe(1);
    const physicalIds = ownerJson<{ id: string }[]>(
      `SELECT id::text FROM invoice_pdf_upload_attempts
        WHERE clinic_id=${q(world.clinicId)} AND job_id=${q(jobId)}
          AND cleanup_due_at=${q(tied)}::timestamptz
        ORDER BY ctid`,
    ).map((row) => row.id);
    expect(
      physicalIds,
      "fixture seeded tied upload rows in ascending id order, so this test cannot distinguish the u.id tie-break from physical order",
    ).not.toEqual(tiedIdsAsc);
    expect(await scans.dueUnknowns(world.clinicId, PDF_SWEEP_PAGE)).toEqual([
      firstDue,
      ...tiedIdsAsc,
      nullDue,
    ]);
  });

  it("caps each listing at 20 rows and surfaces the remaining rows after one scan", async () => {
    const world = seedWorld();
    const jobId = seedNonTerminalJob(world.clinicId, world.invoiceId, "retry_wait");
    const created: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      created.push(
        seedUploadAndArtifact(world.clinicId, jobId, {
          attempt: i + 1,
          state: "unknown",
          writerStopped: false,
          cleanupDueInSeconds: -300 + i,
        }),
      );
    }

    const firstPage = await scans.dueUnknowns(world.clinicId, PDF_SWEEP_PAGE);
    expect(firstPage).toHaveLength(20);
    expect(firstPage).toEqual(created.slice(0, 20));

    const blobs = makeFakeBlobs();
    const report = await createPdfEvidenceScan({ cleanup, scans, blobs }).scan(
      world.clinicId,
      new AbortController().signal,
    );
    expect(report).toMatchObject({ found: 20, rechecked: 20 });

    const secondPage = await scans.dueUnknowns(world.clinicId, PDF_SWEEP_PAGE);
    expect(secondPage).toHaveLength(5);
    expect(secondPage).toEqual(created.slice(20));
  });

  it("keeps an orphan uploaded row visible behind 25 live ready jobs and deletes it in one scan", async () => {
    const world = seedWorld();
    seedReadyBundles(
      world,
      Array.from({ length: 25 }, (_, i) => ({ expiresInSeconds: 3600 + i * 10 })),
    );
    const retryJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "retry_wait");
    const orphanId = seedUploadAndArtifact(world.clinicId, retryJob, {
      attempt: 1,
      state: "uploaded",
      writerStopped: true,
    });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${retryJob}/${orphanId}`;
    const blobs = makeFakeBlobs([key]);

    expect(await scans.orphanUploads(world.clinicId, PDF_SWEEP_PAGE)).toEqual([orphanId]);
    const report = await createPdfEvidenceScan({ cleanup, scans, blobs }).scan(
      world.clinicId,
      new AbortController().signal,
    );
    expect(report).toMatchObject({ found: 1, deleted: 1 });
    expect(blobs.objects.has(key)).toBe(false);
    expect(readFullUpload(world.clinicId, orphanId).state).toBe("deleted");
  });

  it("never lists another clinic's upload rows", async () => {
    const world = seedWorld();
    const foreignJob = seedNonTerminalJob(world.otherClinicId, world.otherInvoiceId, "retry_wait");
    seedUploadAndArtifact(world.otherClinicId, foreignJob, {
      attempt: 1,
      state: "uploaded",
      writerStopped: true,
    });
    expect(await scans.orphanUploads(world.clinicId, PDF_SWEEP_PAGE)).toEqual([]);
  });
});

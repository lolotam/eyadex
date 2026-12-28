import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { createPdfEvidenceSweep } from "../sweep-pdf-evidence.ts";
import {
  makeFakeBlobs,
  readFullArtifact,
  readFullUpload,
  seedCleanupArtifact,
  seedCleanupUpload,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  owner,
  q,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";
import { wrapWithStartError } from "./pdf-publish-fixtures.ts";

let app: Database;
let expiry: PgPdfExpiryStore;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  expiry = new PgPdfExpiryStore(app);
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("deletion protocol end to end (A9)", () => {
  it("deletes object, verifies absence and marks both upload and artifact deleted together", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "published",
      writerStopped: true,
    });
    const { artifactId } = seedCleanupArtifact(world.clinicId, jobId, uploadId, { state: "ready" });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
    const blobs = makeFakeBlobs([key]);

    const { sweep } = createPdfEvidenceSweep({ expiry, cleanup, blobs });
    const report = await sweep(world.clinicId, new AbortController().signal);

    expect(report.deleted).toBe(1);
    expect(report.markersCleared).toBe(1);
    expect(blobs.deletes).toEqual([key]);
    expect(blobs.existsCalls).toEqual([key]);
    expect(blobs.objects.has(key)).toBe(false);

    const upload = readFullUpload(world.clinicId, uploadId);
    const artifact = readFullArtifact(world.clinicId, artifactId);
    expect(upload.state).toBe("deleted");
    expect(upload.deleted_at).not.toBeNull();
    expect(artifact.state).toBe("deleted");
    expect(artifact.deleted_at).not.toBeNull();
  });

  it("finishes an existing deleting upload and deleting artifact together", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "published",
      writerStopped: true,
    });
    const { artifactId } = seedCleanupArtifact(world.clinicId, jobId, uploadId, {
      state: "deleting",
    });
    owner(
      `UPDATE invoice_pdf_upload_attempts
       SET state='deleting', cleanup_due_at=clock_timestamp()-interval '5 seconds',
         writer_stopped_at=COALESCE(writer_stopped_at, clock_timestamp())
       WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)}`,
    );

    expect(await cleanup.finishDeletion(world.clinicId, uploadId)).toBe("applied");
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleted");
    expect(readFullArtifact(world.clinicId, artifactId).state).toBe("deleted");
    expect(await cleanup.finishDeletion(world.clinicId, uploadId)).toBe("gone");
  });

  it("handles direct rescheduleDeletion and finishDeletion refusals without writing", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const deleting = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      state: "deleting",
      writerStopped: true,
      cleanupDueInSeconds: -5,
    });
    const unknown = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      state: "unknown",
      writerStopped: true,
      cleanupDueInSeconds: -5,
    });
    const deleted = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 3,
      state: "deleted",
      writerStopped: true,
    });
    const uploaded = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 4,
      state: "uploaded",
      writerStopped: true,
    });

    expect(await cleanup.rescheduleDeletion(world.clinicId, deleting, 90_000)).toBe("applied");
    const afterDeleting = readFullUpload(world.clinicId, deleting);
    expect(secondsFromDbNow(afterDeleting.cleanup_due_at!)).toBeGreaterThan(80);
    expect(secondsFromDbNow(afterDeleting.cleanup_due_at!)).toBeLessThan(100);

    const beforeUnknown = readFullUpload(world.clinicId, unknown);
    expect(await cleanup.rescheduleDeletion(world.clinicId, unknown, 90_000)).toBe("gone");
    expect(readFullUpload(world.clinicId, unknown)).toEqual(beforeUnknown);

    const beforeDeleted = readFullUpload(world.clinicId, deleted);
    expect(await cleanup.rescheduleDeletion(world.clinicId, deleted, 90_000)).toBe("gone");
    expect(readFullUpload(world.clinicId, deleted)).toEqual(beforeDeleted);

    const beforeUploaded = readFullUpload(world.clinicId, uploaded);
    expect(await cleanup.finishDeletion(world.clinicId, uploaded)).toBe("gone");
    expect(readFullUpload(world.clinicId, uploaded)).toEqual(beforeUploaded);
  });

  it("keeps the row deleting with reconciliation time ahead when object is still present after delete", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "uploaded",
      writerStopped: true,
    });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
    const blobs = makeFakeBlobs([key]);
    blobs.onDelete = () => {
      // Simulate delete returning ok while the object remains visible.
    };

    const { sweep } = createPdfEvidenceSweep({ expiry, cleanup, blobs, reconcileMs: 30_000 });
    const report = await sweep(world.clinicId, new AbortController().signal);

    expect(report.stillPresent).toBe(1);
    expect(report.deleted).toBe(0);
    const upload = readFullUpload(world.clinicId, uploadId);
    expect(upload.state).toBe("deleting");
    expect(secondsFromDbNow(upload.cleanup_due_at!)).toBeGreaterThan(20);
    expect(secondsFromDbNow(upload.cleanup_due_at!)).toBeLessThan(40);
  });

  it("keeps the row deleting with reconciliation time ahead when the blob store fails", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: true,
    });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
    const blobs = makeFakeBlobs([key]);
    blobs.onDelete = () => {
      throw new PdfCauseError("pdf_store_unavailable");
    };

    const { sweep } = createPdfEvidenceSweep({ expiry, cleanup, blobs, reconcileMs: 30_000 });
    const report = await sweep(world.clinicId, new AbortController().signal);

    expect(report.storeFailed).toBe(1);
    expect(report.deleted).toBe(0);
    const upload = readFullUpload(world.clinicId, uploadId);
    expect(upload.state).toBe("deleting");
    expect(secondsFromDbNow(upload.cleanup_due_at!)).toBeGreaterThan(20);
    expect(secondsFromDbNow(upload.cleanup_due_at!)).toBeLessThan(40);
  });

  it("recovers cleanly when the worker loses its database connection before finishDeletion", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "uploaded",
      writerStopped: true,
    });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
    const blobs = makeFakeBlobs([key]);

    // First sweep: fail finishDeletion before opening its transaction.
    const failingFinish = wrapWithStartError(app, new Error("connection lost"));
    const partialCleanup: PgPdfCleanupStore = new Proxy(cleanup, {
      get(target, prop, receiver) {
        if (prop === "finishDeletion") {
          return (clinicId: string, id: string) =>
            new PgPdfCleanupStore(failingFinish.db).finishDeletion(clinicId, id);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const firstSweep = createPdfEvidenceSweep({ expiry, cleanup: partialCleanup, blobs });
    await expect(firstSweep.sweep(world.clinicId, new AbortController().signal)).rejects.toThrow(
      PdfCauseError,
    );
    expect(blobs.objects.has(key)).toBe(false);
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleting");

    // Make the deleting row due again and run a second sweep with healthy DB.
    owner(
      `UPDATE invoice_pdf_upload_attempts SET cleanup_due_at=clock_timestamp()-interval '1 second'
       WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)}`,
    );
    const secondSweep = createPdfEvidenceSweep({ expiry, cleanup, blobs });
    const report = await secondSweep.sweep(world.clinicId, new AbortController().signal);
    expect(report.deleted).toBe(1);
    expect(report.markersCleared).toBe(1);
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleted");
  });
});

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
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

let app: Database;
let cleanup: PgPdfCleanupStore;
const DELAYS = { recheckMs: 120_000, reconcileMs: 45_000 };

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfCleanupStore.advanceUpload (A9)", () => {
  it("returns empty jobUploads for no upload or missing job, and orders uploads by attempt", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "cancelled");
    expect(await cleanup.jobUploads(world.clinicId, jobId)).toEqual([]);
    expect(await cleanup.jobUploads(world.clinicId, randomUUID())).toEqual([]);

    const second = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      state: "uploaded",
      writerStopped: true,
    });
    const first = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      state: "unknown",
      writerStopped: true,
    });
    expect(await cleanup.jobUploads(world.clinicId, jobId)).toEqual([first, second]);
  });

  it("begins deletion for a stamped unknown row and schedules reconciliation", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: true,
      cleanupDueInSeconds: -5,
    });

    const result = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(result).toEqual({
      kind: "deleting",
      jobId,
      storageKey: `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`,
      began: true,
    });
    const row = readFullUpload(world.clinicId, uploadId);
    expect(row.state).toBe("deleting");
    expect(row.writer_stopped_at).not.toBeNull();
    expect(secondsFromDbNow(row.cleanup_due_at!)).toBeGreaterThan(35);
    expect(secondsFromDbNow(row.cleanup_due_at!)).toBeLessThan(55);
  });

  it("marks an unstamped unknown row unproven and schedules recheck without changing state", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    const result = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(result).toEqual({ kind: "unproven" });
    const row = readFullUpload(world.clinicId, uploadId);
    expect(row.state).toBe("unknown");
    expect(row.writer_stopped_at).toBeNull();
    expect(secondsFromDbNow(row.cleanup_due_at!)).toBeGreaterThan(110);
    expect(secondsFromDbNow(row.cleanup_due_at!)).toBeLessThan(130);
    expect({
      ...row,
      cleanup_due_at: before.cleanup_due_at,
      updated_at: before.updated_at,
    }).toEqual(before);
  });

  it("handles allocated rows by upload deadline without touching waiting rows", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const expired = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -5,
    });
    const future = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: 60,
    });
    const beforeExpired = readFullUpload(world.clinicId, expired);
    const beforeFuture = readFullUpload(world.clinicId, future);

    expect(await cleanup.advanceUpload(world.clinicId, expired, DELAYS)).toEqual({
      kind: "unproven",
    });
    const afterExpired = readFullUpload(world.clinicId, expired);
    expect(afterExpired.state).toBe("allocated");
    expect(afterExpired.writer_stopped_at).toBeNull();
    expect(secondsFromDbNow(afterExpired.cleanup_due_at!)).toBeGreaterThan(110);
    expect({
      ...afterExpired,
      cleanup_due_at: beforeExpired.cleanup_due_at,
      updated_at: beforeExpired.updated_at,
    }).toEqual(beforeExpired);
    expect(await cleanup.advanceUpload(world.clinicId, expired, DELAYS)).toEqual({
      kind: "left",
      reason: "waiting",
    });
    expect(readFullUpload(world.clinicId, expired)).toEqual(afterExpired);

    expect(await cleanup.advanceUpload(world.clinicId, future, DELAYS)).toEqual({
      kind: "left",
      reason: "waiting",
    });
    expect(readFullUpload(world.clinicId, future).updated_at).toBe(beforeFuture.updated_at);
  });

  it("begins deletion for a non-live stamped uploaded row", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "uploaded",
      writerStopped: true,
    });

    const result = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(result).toEqual({
      kind: "deleting",
      jobId,
      storageKey: `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`,
      began: true,
    });
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleting");
  });

  it("retires a ready artifact through expired to deleting when advancing a terminal job's published upload", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "published",
      writerStopped: true,
    });
    const { artifactId } = seedCleanupArtifact(world.clinicId, jobId, uploadId, { state: "ready" });

    const result = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(result).toEqual({
      kind: "deleting",
      jobId,
      storageKey: `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`,
      began: true,
    });
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleting");
    expect(readFullArtifact(world.clinicId, artifactId).state).toBe("deleting");
  });

  it("begins deletion for a published upload behind an expired artifact", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "expired");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "published",
      writerStopped: true,
    });
    const { artifactId } = seedCleanupArtifact(world.clinicId, jobId, uploadId, {
      state: "expired",
    });

    const result = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(result).toEqual({
      kind: "deleting",
      jobId,
      storageKey: `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`,
      began: true,
    });
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleting");
    expect(readFullArtifact(world.clinicId, artifactId).state).toBe("deleting");
  });

  it("waits on a future deleting row and resumes a due deleting row without writing", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const waiting = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      state: "deleting",
      writerStopped: true,
      cleanupDueInSeconds: 120,
    });
    const due = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      state: "deleting",
      writerStopped: true,
      cleanupDueInSeconds: -5,
    });
    const beforeWaiting = readFullUpload(world.clinicId, waiting);
    const beforeDue = readFullUpload(world.clinicId, due);

    expect(await cleanup.advanceUpload(world.clinicId, waiting, DELAYS)).toEqual({
      kind: "left",
      reason: "waiting",
    });
    expect(readFullUpload(world.clinicId, waiting).updated_at).toBe(beforeWaiting.updated_at);

    expect(await cleanup.advanceUpload(world.clinicId, due, DELAYS)).toEqual({
      kind: "deleting",
      jobId,
      storageKey: `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${due}`,
      began: false,
    });
    expect(readFullUpload(world.clinicId, due).updated_at).toBe(beforeDue.updated_at);
  });

  it("answers missing for another clinic's upload under this clinic's context", async () => {
    const world = seedWorld();
    const foreignJob = seedTerminalJob(world.otherClinicId, world.otherInvoiceId, "failed");
    const foreignUpload = seedCleanupUpload(world.otherClinicId, foreignJob, {
      state: "unknown",
      writerStopped: true,
    });
    const before = readFullUpload(world.otherClinicId, foreignUpload);

    expect(await cleanup.advanceUpload(world.clinicId, foreignUpload, DELAYS)).toEqual({
      kind: "left",
      reason: "missing",
    });
    expect(readFullUpload(world.otherClinicId, foreignUpload).updated_at).toBe(before.updated_at);
  });

  it("database still refuses moving an unstamped upload directly to deleting", () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: false,
    });

    expect(() =>
      owner(
        `UPDATE invoice_pdf_upload_attempts SET state='deleting'
         WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)}`,
      ),
    ).toThrow();
    expect(readFullUpload(world.clinicId, uploadId).state).toBe("unknown");
  });
});

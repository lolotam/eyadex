import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
  readFullArtifact,
  readFullJob,
  readFullUpload,
  seedCleanupUpload,
  seedReadyBundle,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  insertJob,
  owner,
  q,
  retryWaitJob,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";

let app: Database;
let cleanup: PgPdfCleanupStore;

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

describe("PgPdfCleanupStore dueJobs and settleJob (A9)", () => {
  it("lists only due terminal jobs, oldest first, capped at 20, excluding retry_wait (null marker) and ready (past marker)", async () => {
    const world = seedWorld();
    const retryId = insertJob(world);
    retryWaitJob(world.clinicId, retryId, { inSeconds: -60 });
    const readyBundle = seedReadyBundle(world, { jobStatus: "ready", cleanupDueInSeconds: -1000 });

    const created: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      created.push(
        seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
          cleanupDueInSeconds: -500 + i,
        }),
      );
    }
    seedTerminalJob(world.clinicId, world.invoiceId, "failed", { cleanupDueInSeconds: 600 });

    const page = await cleanup.dueJobs(world.clinicId, PDF_SWEEP_PAGE);
    expect(page).toHaveLength(20);
    expect(page).toEqual(created.slice(0, 20));
    expect(page).not.toContain(retryId);
    expect(page).not.toContain(readyBundle.jobId);
  });

  it("clears the marker of a terminal job with no upload and leaves updated_at unchanged on repeat", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "cancelled", {
      cleanupDueInSeconds: -10,
    });
    const before = readFullJob(world.clinicId, jobId);

    const first = await cleanup.settleJob(world.clinicId, jobId);
    expect(first).toEqual({ kind: "settled", marker: "cleared", uploads: 0, deleted: 0 });
    const afterFirst = readFullJob(world.clinicId, jobId);
    expect(afterFirst.cleanup_due_at).toBeNull();
    expect(afterFirst.updated_at).not.toBe(before.updated_at);

    const second = await cleanup.settleJob(world.clinicId, jobId);
    expect(second).toEqual({ kind: "gone" });
    expect(readFullJob(world.clinicId, jobId).updated_at).toBe(afterFirst.updated_at);
  });

  it("clears the marker when every upload is deleted", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -10,
    });
    seedCleanupUpload(world.clinicId, jobId, { attempt: 1, state: "deleted", writerStopped: true });
    seedCleanupUpload(world.clinicId, jobId, { attempt: 2, state: "deleted", writerStopped: true });

    expect(await cleanup.settleJob(world.clinicId, jobId)).toEqual({
      kind: "settled",
      marker: "cleared",
      uploads: 2,
      deleted: 2,
    });
    expect(readFullJob(world.clinicId, jobId).cleanup_due_at).toBeNull();
  });

  it("moves the marker to the earliest cleanup_due_at of unproven rows, or upload deadline for allocated", async () => {
    const world = seedWorld();
    const unknownJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -10,
    });
    seedCleanupUpload(world.clinicId, unknownJob, {
      attempt: 1,
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: 1800,
    });
    seedCleanupUpload(world.clinicId, unknownJob, {
      attempt: 2,
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: 3600,
    });

    const settledUnknown = await cleanup.settleJob(world.clinicId, unknownJob);
    expect(settledUnknown).toEqual({
      kind: "settled",
      marker: "moved",
      uploads: 2,
      deleted: 0,
    });
    const unknownDue = readFullJob(world.clinicId, unknownJob).cleanup_due_at!;
    expect(secondsFromDbNow(unknownDue)).toBeGreaterThan(1780);
    expect(secondsFromDbNow(unknownDue)).toBeLessThan(1820);

    const allocJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -10,
    });
    seedCleanupUpload(world.clinicId, allocJob, {
      attempt: 1,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: 90,
      cleanupDueInSeconds: null,
    });
    expect(await cleanup.settleJob(world.clinicId, allocJob)).toEqual({
      kind: "settled",
      marker: "moved",
      uploads: 1,
      deleted: 0,
    });
    const allocDue = readFullJob(world.clinicId, allocJob).cleanup_due_at!;
    expect(secondsFromDbNow(allocDue)).toBeGreaterThan(80);
    expect(secondsFromDbNow(allocDue)).toBeLessThan(100);
  });

  it("clamps a past due time to the database clock", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -100,
    });
    seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -50,
    });

    const result = await cleanup.settleJob(world.clinicId, jobId);
    expect(result).toEqual({ kind: "settled", marker: "moved", uploads: 1, deleted: 0 });
    expect(
      Math.abs(secondsFromDbNow(readFullJob(world.clinicId, jobId).cleanup_due_at!)),
    ).toBeLessThan(10);
  });

  it("returns gone for missing, non-terminal (including ready with a past marker), or future-marked jobs", async () => {
    const world = seedWorld();
    const futureJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: 300,
    });
    const queuedJob = insertJob(world);
    const readyBundle = seedReadyBundle(world, { jobStatus: "ready", cleanupDueInSeconds: -1000 });
    const beforeReady = readFullJob(world.clinicId, readyBundle.jobId);

    expect(await cleanup.settleJob(world.clinicId, randomUUID())).toEqual({ kind: "gone" });
    expect(await cleanup.settleJob(world.clinicId, futureJob)).toEqual({ kind: "gone" });
    expect(await cleanup.settleJob(world.clinicId, queuedJob)).toEqual({ kind: "gone" });
    expect(await cleanup.settleJob(world.clinicId, readyBundle.jobId)).toEqual({ kind: "gone" });
    expect(readFullJob(world.clinicId, readyBundle.jobId)).toEqual(beforeReady);
  });

  it("isolates every cleanup store operation from another clinic's due terminal job", async () => {
    const world = seedWorld();
    const foreign = seedReadyBundle(world, {
      otherClinic: true,
      jobStatus: "superseded",
      cleanupDueInSeconds: -60,
    });
    const beforeJob = readFullJob(world.otherClinicId, foreign.jobId);
    const beforeUpload = readFullUpload(world.otherClinicId, foreign.uploadId);
    const beforeArtifact = readFullArtifact(world.otherClinicId, foreign.artifactId);
    const delays = { recheckMs: 120_000, reconcileMs: 45_000 };

    expect(await cleanup.dueJobs(world.clinicId, PDF_SWEEP_PAGE)).not.toContain(foreign.jobId);
    expect(await cleanup.jobUploads(world.clinicId, foreign.jobId)).toEqual([]);
    expect(await cleanup.settleJob(world.clinicId, foreign.jobId)).toEqual({ kind: "gone" });
    expect(await cleanup.advanceUpload(world.clinicId, foreign.uploadId, delays)).toEqual({
      kind: "left",
      reason: "missing",
    });
    expect(await cleanup.finishDeletion(world.clinicId, foreign.uploadId)).toBe("gone");
    expect(await cleanup.rescheduleDeletion(world.clinicId, foreign.uploadId, 60_000)).toBe("gone");

    expect(readFullJob(world.otherClinicId, foreign.jobId)).toEqual(beforeJob);
    expect(readFullUpload(world.otherClinicId, foreign.uploadId)).toEqual(beforeUpload);
    expect(readFullArtifact(world.otherClinicId, foreign.artifactId)).toEqual(beforeArtifact);
  });

  it("orders dueJobs by ascending id when cleanup_due_at timestamps tie to the microsecond", async () => {
    const world = seedWorld();
    const fixedDue = "2026-01-01 00:00:00.123456+00";
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort();

    for (const [index, id] of [largerId!, smallerId!].entries()) {
      owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,
          status,attempt,retry_count,fence,clinic_slot,created_at,updated_at)
        VALUES (${q(world.clinicId)},${q(id)},${q(world.invoiceId)},${500 + index},'typst:1:1:1',
          'queued',0,0,0,${index + 1},clock_timestamp(),clock_timestamp());
        ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
        UPDATE invoice_pdf_jobs SET status='failed',attempt=1,fence=1,lease_token=NULL,
          lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,ready_until=NULL,
          cleanup_due_at=${q(fixedDue)}::timestamptz,error_code='store_unavailable'
        WHERE clinic_id=${q(world.clinicId)} AND id=${q(id)};
        ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
    }

    const firstRow = readFullJob(world.clinicId, largerId!);
    const secondRow = readFullJob(world.clinicId, smallerId!);
    expect(firstRow.cleanup_due_at).toBe(secondRow.cleanup_due_at);
    expect(await cleanup.dueJobs(world.clinicId, PDF_SWEEP_PAGE)).toEqual([smallerId, largerId]);
  });
});
